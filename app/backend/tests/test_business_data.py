# SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
# SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

from __future__ import annotations

import json
import os

import pytest

from flightarchive.business_data import BusinessDataError, parse_business_data, read_business_data
from flightarchive.domain.store import DomainStore
from flightarchive.server import create_app


def _document() -> dict:
    return {
        "schemaVersion": 1,
        "airlines": [],
        "airports": [],
        "aircraftTypes": [],
        "flights": [],
        "settings": {},
    }


def test_invalid_loaded_entries_create_backup_without_replacing_original(tmp_path):
    root, data = tmp_path / "resources", tmp_path / "data"
    root.mkdir()
    data.mkdir()
    path = data / "flightarchive" / "v1" / "business-data.json"
    path.parent.mkdir(parents=True)
    document = _document()
    document["aircraftTypes"] = [{"icao": "A", "iata": "320", "displayName": "Invalid type"}]
    original = json.dumps(document).encode("utf-8")
    path.write_bytes(original)

    application = create_app(resource_root=root, data_root=data)

    assert application.state.flightarchive_workspace.domain.aircraft_types == {}
    assert path.read_bytes() == original
    backups = list(path.parent.glob("business-data.corrupt-*.json"))
    assert len(backups) == 1
    assert backups[0].read_bytes() == original


def test_business_data_reader_rejects_symlink_leaf(tmp_path):
    target = tmp_path / "actual.json"
    target.write_text(json.dumps(_document()), encoding="utf-8")
    path = tmp_path / "business-data.json"
    os.symlink(target, path)

    with pytest.raises(BusinessDataError, match="symlink"):
        read_business_data(path)


def test_business_data_reader_rejects_dangling_symlink_leaf(tmp_path):
    path = tmp_path / "business-data.json"
    os.symlink(tmp_path / "missing.json", path)

    with pytest.raises(BusinessDataError, match="symlink"):
        read_business_data(path)


@pytest.mark.parametrize(
    "mutation,match",
    [
        (lambda document: document.pop("flights"), "flights is required"),
        (lambda document: document.update(settings=[]), "settings must be an object"),
        (lambda document: document.update(schemaVersion=2), "schemaVersion"),
    ],
)
def test_current_business_data_document_shape_errors_are_fatal(mutation, match):
    document = _document()
    mutation(document)
    with pytest.raises(BusinessDataError, match=match):
        parse_business_data(document)


def test_current_domain_load_skips_invalid_entities_but_keeps_valid_neighbors():
    store = DomainStore()
    issues = store.load_dict({
        "airlines": [
            {"code": "?", "nameEn": "Invalid"},
            {"code": "ZZ", "nameEn": "Valid Air"},
        ],
        "airports": [], "aircraftTypes": [], "flights": [], "settings": {},
    })
    assert list(store.airlines) == ["ZZ"]
    assert any("skipped airline" in issue for issue in issues)


@pytest.mark.parametrize("collection,entity", [
    ("airlines", {"code": "ZZ", "nameEn": "Zulu", "futureField": "kept by parser"}),
    ("airports", {"code": "ZZZ", "nameEn": "Zulu", "futureField": "kept by parser"}),
    ("flights", {"flightNumber": "1", "airlineCode": "ZZ", "departureAirport": "AAA", "arrivalAirport": "BBB", "departureDate": "2026-01-01", "futureField": "kept by parser"}),
])
def test_current_parser_accepts_unknown_ordinary_entity_fields_which_domain_models_ignore(collection, entity):
    document = _document()
    document["topLevelFuture"] = True
    document[collection] = [entity]
    parsed = parse_business_data(document)
    assert "topLevelFuture" not in parsed
    assert parsed[collection][0]["futureField"] == "kept by parser"

    store = DomainStore()
    assert store.load_dict(parsed) == []
    assert "futureField" not in store.to_dict()[collection][0]


def test_current_parser_rejects_unknown_aircraft_layout_and_resource_path_fields():
    aircraft = _document()
    aircraft["aircraftTypes"] = [{"icao": "A320", "displayName": "A320", "futureField": True}]
    with pytest.raises(BusinessDataError, match="unsupported fields"):
        parse_business_data(aircraft)

    resource = _document()
    resource["airlines"] = [{"code": "ZZ", "nameEn": "Zulu", "horizontalLogoResourcePath": "inbox/logo.png"}]
    with pytest.raises(BusinessDataError, match="stable RFG object"):
        parse_business_data(resource)

    layout = _document()
    layout["flights"] = [{
        "flightNumber": "1", "airlineCode": "ZZ", "departureAirport": "AAA", "arrivalAirport": "BBB",
        "departureDate": "2026-01-01", "paperBoardingPassFrontResourcePath": "objects/pass.png",
        "paperBoardingPassLayouts": {"paperBoardingPassFront": {
            "schemaVersion": 1, "algorithm": "canny", "templateId": "default.svg",
            "crop": {"centerX": 1, "centerY": 1, "width": 1, "height": 1, "rotationDegrees": 0, "futureField": True},
            "placement": {"scale": 1, "rotationDegrees": 0, "offsetX": 0, "offsetY": 0},
        }},
    }]
    with pytest.raises(BusinessDataError, match="crop has unknown fields"):
        parse_business_data(layout)
