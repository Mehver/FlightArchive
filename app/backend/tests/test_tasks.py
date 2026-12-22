# SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
# SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

"""Contracts for the process-local fingerprint queue and durable task log."""
from __future__ import annotations

import asyncio
import copy
import json
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from flightarchive.server import create_app
from flightarchive.tasks import BackgroundTask, BackgroundTaskRegistry, TaskItem


class _Lifecycle:
    def __init__(self, gate: asyncio.Event | None = None):
        self.gate, self.calls = gate, []

    async def capture_automatic_fingerprint(self, path, algorithms):
        if self.gate is not None:
            await self.gate.wait()
        self.calls.append(path)
        return {"path": path, "algorithms": algorithms}

    async def automatic_fingerprints(self, job):
        return {"results": [{"status": "succeeded", "persisted": True}]}


def _lines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def _snapshot(*, task_id="valid", state="succeeded", record_type="status", seq=1):
    day = "2026-09-24"
    item_state = {"queued": "queued", "running": "running", "succeeded": "succeeded", "failed": "failed"}[state]
    completed = int(state in {"succeeded", "failed"})
    failed = int(state == "failed")
    record = {
        "schemaVersion": 1, "taskId": task_id, "kind": "fingerprints", "recordType": record_type,
        "seq": seq, "occurredAt": f"{day}T12:00:03+00:00", "logDay": day,
        "state": state, "createdAt": f"{day}T12:00:00+00:00",
        "startedAt": None if state == "queued" else f"{day}T12:00:01+00:00",
        "finishedAt": f"{day}T12:00:02+00:00" if state in {"succeeded", "failed"} else None,
        "progress": {"total": 1, "completed": completed, "succeeded": completed - failed, "failed": failed},
        "items": [{"virtualPath": "a", "algorithm": "md5", "state": item_state, "code": None, "message": None}],
    }
    if record_type == "result":
        record.update(outcome=state, summary=dict(record["progress"]))
    return record


def test_task_id_is_timestamp_based_and_unique(tmp_path):
    async def exercise():
        now = datetime(2026, 9, 24, 12, 34, 56, 123456, tzinfo=timezone.utc)
        queue = BackgroundTaskRegistry(tmp_path, clock=lambda: now)
        first = queue.enqueue_fingerprints(_Lifecycle(), {"a.png": ("sha256",)})
        second = queue.enqueue_fingerprints(_Lifecycle(), {"b.png": ("sha256",)})
        await queue._worker
        assert first["id"] != second["id"]
        for task in (first, second):
            assert re.fullmatch(r"task-\d{8}T\d{12}Z-[0-9a-f]{8}", task["id"])
            assert task["id"].startswith("task-20260924T123456123456Z-")

    asyncio.run(exercise())


def test_log_contains_ordered_full_status_snapshots_and_result(tmp_path):
    async def exercise():
        now = datetime(2026, 9, 24, 23, 59, 59, tzinfo=timezone.utc)
        queue = BackgroundTaskRegistry(tmp_path, clock=lambda: now)
        task = queue.enqueue_fingerprints(_Lifecycle(), {"a.png": ("md5", "sha256")})
        await queue._worker

        records = _lines(tmp_path / "2026-09-24.jsonl")
        assert [record["recordType"] for record in records] == ["status"] * 5 + ["result"]
        assert [record["state"] for record in records] == ["queued", "running", "running", "running", "succeeded", "succeeded"]
        assert [record["seq"] for record in records] == list(range(1, 7))
        assert records[-1]["outcome"] == "succeeded"
        assert records[-1]["summary"] == {"total": 2, "completed": 2, "succeeded": 2, "failed": 0}
        for record in records:
            assert record["schemaVersion"] == 1
            assert record["taskId"] == task["id"]
            assert record["kind"] == "fingerprints"
            assert record["logDay"] == "2026-09-24"
            assert set(record["progress"]) == {"total", "completed", "succeeded", "failed"}
            assert len(record["items"]) == 2

    asyncio.run(exercise())


def test_live_registry_task_is_not_repaired_and_queue_remains_fifo(tmp_path):
    async def exercise():
        gate = asyncio.Event()
        lifecycle = _Lifecycle(gate)
        queue = BackgroundTaskRegistry(tmp_path)
        first = queue.enqueue_fingerprints(lifecycle, {"first.png": ("sha256",)})
        second = queue.enqueue_fingerprints(lifecycle, {"second.png": ("sha256",)})
        await asyncio.sleep(0.02)
        page = await queue.history()
        live = next(task for task in page["days"][0]["tasks"] if task["id"] == first["id"])
        assert live["state"] == "running"
        assert not any(row["recordType"] == "result" for row in _lines(next(tmp_path.glob("*.jsonl"))))
        gate.set()
        await queue._worker
        assert lifecycle.calls == ["first.png", "second.png"]

    asyncio.run(exercise())


def test_cross_midnight_updates_stay_in_creation_day(tmp_path):
    async def exercise():
        calls = 0
        def clock():
            nonlocal calls
            calls += 1
            return datetime(2026, 9, 24, 23, 59, 59, tzinfo=timezone.utc) if calls == 1 else datetime(2026, 9, 25, 0, 0, calls, tzinfo=timezone.utc)
        queue = BackgroundTaskRegistry(tmp_path, clock=clock)
        queue.enqueue_fingerprints(_Lifecycle(), {"a.png": ("sha256",)})
        await queue._worker
        assert (tmp_path / "2026-09-24.jsonl").exists()
        assert not (tmp_path / "2026-09-25.jsonl").exists()
        assert all(row["logDay"] == "2026-09-24" for row in _lines(tmp_path / "2026-09-24.jsonl"))

    asyncio.run(exercise())


def test_history_pages_over_existing_days_and_ignores_partial_line(tmp_path):
    async def exercise():
        for day in ("2026-09-20", "2026-09-22", "2026-09-23", "2026-09-24"):
            record = {
                "schemaVersion": 1, "taskId": f"task-{day}", "kind": "fingerprints",
                "recordType": "status", "seq": 1, "occurredAt": f"{day}T12:00:00+00:00",
                "logDay": day, "state": "succeeded", "createdAt": f"{day}T12:00:00+00:00",
                "startedAt": f"{day}T12:00:00+00:00", "finishedAt": f"{day}T12:00:00+00:00",
                "progress": {"total": 1, "completed": 1, "succeeded": 1, "failed": 0},
                "items": [{"virtualPath": "a", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}],
            }
            (tmp_path / f"{day}.jsonl").write_text(json.dumps(record) + "\n", encoding="utf-8")
        with (tmp_path / "2026-09-24.jsonl").open("a", encoding="utf-8") as stream:
            stream.write('{"taskId":"partial"')

        queue = BackgroundTaskRegistry(tmp_path)
        page = await queue.history()
        assert [day["date"] for day in page["days"]] == ["2026-09-24", "2026-09-23", "2026-09-22"]
        assert page["hasMore"] is True and page["nextCursor"] == "2026-09-22"
        assert page["days"][0]["tasks"][0]["id"] == "task-2026-09-24"
        older = await queue.history(before="2026-09-22", limit_days=3)
        assert [day["date"] for day in older["days"]] == ["2026-09-20"]
        assert older["hasMore"] is False and older["nextCursor"] is None

    asyncio.run(exercise())


def test_read_repairs_orphaned_running_and_queued_once(tmp_path):
    async def exercise():
        for index, state in enumerate(("running", "queued"), 1):
            task_id = f"task-orphan-{index}"
            record = {
                "schemaVersion": 1, "taskId": task_id, "kind": "fingerprints", "recordType": "status",
                "seq": 1, "occurredAt": "2026-09-24T12:00:00+00:00", "logDay": "2026-09-24",
                "state": state, "createdAt": "2026-09-24T12:00:00+00:00",
                "startedAt": "2026-09-24T12:00:00+00:00" if state == "running" else None,
                "finishedAt": None, "progress": {"total": 1, "completed": 0, "succeeded": 0, "failed": 0},
                "items": [{"virtualPath": "a", "algorithm": "md5", "state": state, "code": None, "message": None}],
            }
            with (tmp_path / "2026-09-24.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(record) + "\n")

        queue = BackgroundTaskRegistry(tmp_path)
        first = await queue.history()
        assert {task["state"] for task in first["days"][0]["tasks"]} == {"failed"}
        records_after_first = _lines(tmp_path / "2026-09-24.jsonl")
        for task_id in ("task-orphan-1", "task-orphan-2"):
            task_records = [row for row in records_after_first if row["taskId"] == task_id]
            assert [row["recordType"] for row in task_records] == ["status", "status", "result"]
            repaired_status, result = task_records[-2:]
            assert queue._validate_record(repaired_status, "2026-09-24") is None
            assert queue._validate_record(result, "2026-09-24") is None
            assert repaired_status["state"] == "failed"
            assert repaired_status["startedAt"] is not None
            assert repaired_status["finishedAt"] is not None
            assert repaired_status["createdAt"] <= repaired_status["startedAt"] <= repaired_status["finishedAt"]
            assert repaired_status["progress"] == {"total": 1, "completed": 1, "succeeded": 0, "failed": 1}
            assert repaired_status["items"][0]["code"] == "task_interrupted"
            assert result["outcome"] == "failed"
            assert result["summary"] == {"total": 1, "completed": 1, "succeeded": 0, "failed": 1}
        await queue.history()
        assert len(_lines(tmp_path / "2026-09-24.jsonl")) == len(records_after_first)

    asyncio.run(exercise())


def test_history_currently_deduplicates_by_task_id_and_projects_task_record_shape(tmp_path):
    async def exercise():
        day = "2026-09-24"
        base = {
            "schemaVersion": 1, "taskId": "same-id", "kind": "fingerprints",
            "recordType": "status", "occurredAt": f"{day}T12:00:00+00:00", "logDay": day,
            "createdAt": f"{day}T12:00:00+00:00", "startedAt": f"{day}T12:00:01+00:00",
            "finishedAt": f"{day}T12:00:02+00:00",
            "items": [{"virtualPath": "a", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}],
        }
        first = {**base, "seq": 1, "state": "succeeded", "progress": {"total": 1, "completed": 1, "succeeded": 1, "failed": 0}}
        latest = {
            **base, "seq": 2, "recordType": "result", "state": "succeeded",
            "finishedAt": f"{day}T12:00:02+00:00",
            "progress": {"total": 1, "completed": 1, "succeeded": 1, "failed": 0},
            "items": [{"virtualPath": "a", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}],
            "outcome": "succeeded", "summary": {"total": 1, "completed": 1, "succeeded": 1, "failed": 0},
        }
        (tmp_path / f"{day}.jsonl").write_text(
            json.dumps(first) + "\n" + json.dumps(latest) + "\n", encoding="utf-8",
        )

        page = await BackgroundTaskRegistry(tmp_path).history(limit_days=1)
        assert page == {
            "days": [{"date": day, "tasks": [{
                "id": "same-id", "kind": "fingerprints", "state": "succeeded",
                "createdAt": f"{day}T12:00:00+00:00", "startedAt": f"{day}T12:00:01+00:00",
                "finishedAt": f"{day}T12:00:02+00:00", "total": 1, "completed": 1,
                "succeeded": 1, "failed": 0, "items": latest["items"],
            }]}],
            "nextCursor": None, "hasMore": False,
        }

    asyncio.run(exercise())


def test_tasks_api_validates_cursor_and_limit_days(tmp_path):
    resource_root, data_root = tmp_path / "resources", tmp_path / "data"
    resource_root.mkdir(); data_root.mkdir()
    with TestClient(create_app(resource_root=resource_root, data_root=data_root)) as client:
        assert client.get("/api/tasks?before=2026-09-24&limitDays=1").json() == {
            "days": [], "nextCursor": None, "hasMore": False,
        }
        for query in ("limitDays=0", "limitDays=31", "limitDays=true", "before=09-24-2026"):
            # The current global request-validation handler maps these FastAPI
            # query errors to the application's 400 validation envelope.
            response = client.get(f"/api/tasks?{query}")
            assert response.status_code == 400
            assert response.json()["error"]["code"] == "bad-request"


def test_queued_log_failure_keeps_api_available_fails_task_and_worker_continues(tmp_path, monkeypatch):
    resource_root, data_root = tmp_path / "resources", tmp_path / "data"
    resource_root.mkdir()
    data_root.mkdir()
    application = create_app(resource_root=resource_root, data_root=data_root)
    queue = application.state.background_tasks
    lifecycle = _Lifecycle()
    original_append_sync = queue._append_sync
    append_calls = 0

    def fail_first_append(day, record):
        nonlocal append_calls
        append_calls += 1
        if append_calls == 1:
            raise OSError("injected queued-log failure")
        original_append_sync(day, record)

    monkeypatch.setattr(queue, "_append_sync", fail_first_append)
    with TestClient(application) as client:
        def enqueue_both():
            return (
                queue.enqueue_fingerprints(lifecycle, {"first.png": ("sha256",)}),
                queue.enqueue_fingerprints(lifecycle, {"second.png": ("sha256",)}),
            )

        first, second = client.portal.call(enqueue_both)
        assert first is not None and second is not None
        deadline = time.monotonic() + 2
        tasks = {}
        while time.monotonic() < deadline:
            response = client.get("/api/tasks")
            assert response.status_code == 200
            tasks = {
                task["id"]: task
                for day in response.json()["days"]
                for task in day["tasks"]
            }
            if tasks.get(first["id"], {}).get("state") == "failed" and tasks.get(second["id"], {}).get("state") == "succeeded":
                break
            time.sleep(0.01)

        assert tasks[first["id"]]["state"] == "failed"
        assert tasks[second["id"]]["state"] == "succeeded"
        records = _lines(next((data_root / "flightarchive" / "log" / "tasks").glob("*.jsonl")))
        assert any(row["taskId"] == first["id"] and row["recordType"] == "result" for row in records)
        assert lifecycle.calls == ["second.png"]
        assert queue._active_ids == set()
        assert queue._queued_logs == {}


def test_history_skips_malformed_seq_items_and_created_at(tmp_path):
    async def exercise():
        day = "2026-09-24"
        base = {
            "schemaVersion": 1, "kind": "fingerprints", "recordType": "status",
            "occurredAt": f"{day}T12:00:00+00:00", "logDay": day, "state": "succeeded",
            "createdAt": f"{day}T12:00:00+00:00", "startedAt": f"{day}T12:00:00+00:00",
            "finishedAt": f"{day}T12:00:00+00:00",
            "progress": {"total": 0, "completed": 0, "succeeded": 0, "failed": 0}, "items": [],
        }
        malformed = [
            {**base, "taskId": "bad-seq", "seq": None},
            {**base, "taskId": "bad-items", "seq": 1, "items": {"not": "a list"}},
            {**base, "taskId": "bad-created", "seq": 1, "createdAt": None},
        ]
        valid = {**base, "taskId": "valid", "seq": 1}
        (tmp_path / f"{day}.jsonl").write_text(
            "".join(json.dumps(record) + "\n" for record in [*malformed, valid]), encoding="utf-8"
        )

        page = await BackgroundTaskRegistry(tmp_path).history()
        assert [task["id"] for task in page["days"][0]["tasks"]] == ["valid"]

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "mutate",
    [
        lambda row: row.pop("kind"),
        lambda row: row.update(schemaVersion=True),
        lambda row: row.update(taskId=""),
        lambda row: row.update(kind="other"),
        lambda row: row.update(recordType="event"),
        lambda row: row.update(seq=True),
        lambda row: row.update(seq="1"),
        lambda row: row.update(seq=-1),
        lambda row: row.update(state="unknown"),
        lambda row: row.update(occurredAt="2026-09-24T12:00:00"),
        lambda row: row.update(createdAt="not-a-time"),
        lambda row: row.update(logDay="2026-09-25"),
        lambda row: row.update(extra="nope"),
        lambda row: row.update(startedAt=None),
        lambda row: row.update(startedAt="2026-09-24T12:00:03+00:00"),
        lambda row: row["progress"].update(total=True),
        lambda row: row["progress"].update(total=2),
        lambda row: row["progress"].update(completed="1"),
        lambda row: row["progress"].update(completed=0),
        lambda row: row["progress"].update(succeeded=0, failed=1),
        lambda row: row["items"][0].update(state="unknown"),
        lambda row: row["items"][0].update(virtualPath=""),
        lambda row: row["items"][0].update(extra="nope"),
        lambda row: row["items"][0].update(code=3),
        lambda row: row["items"][0].update(message=""),
    ],
)
def test_history_warns_and_skips_each_invalid_snapshot_without_hiding_valid(tmp_path, caplog, mutate):
    bad = copy.deepcopy(_snapshot(task_id="bad"))
    mutate(bad)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(bad) + "\n" + json.dumps(_snapshot()) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert [task["id"] for task in page["days"][0]["tasks"]] == ["valid"]
    assert "skipping malformed task record" in caplog.text


def test_history_warns_for_bad_json_utf8_and_non_object_but_keeps_valid(tmp_path, caplog):
    path = tmp_path / "2026-09-24.jsonl"
    path.write_bytes(b'{bad json}\n\xff\n[]\n' + json.dumps(_snapshot()).encode() + b"\n")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert [task["id"] for task in page["days"][0]["tasks"]] == ["valid"]
    assert caplog.text.count("skipping malformed task record") == 3


@pytest.mark.parametrize(
    "field,value",
    [
        ("summary", {"nested": float("nan")}),
        ("summary", {"nested": [float("inf")]}),
    ],
)
def test_invalid_result_metadata_is_warned_and_does_not_leak_or_hide_valid(tmp_path, caplog, field, value):
    bad_status = _snapshot(task_id="bad-result")
    bad = _snapshot(task_id="bad-result", record_type="result")
    bad["seq"] = 2
    bad[field] = value
    valid_status = _snapshot(task_id="valid-result")
    valid = _snapshot(task_id="valid-result", record_type="result", seq=2)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(
        "".join(json.dumps(row) + "\n" for row in [bad_status, bad, valid_status, valid]),
        encoding="utf-8",
    )

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    task = page["days"][0]["tasks"][0]
    assert task["id"] == "valid-result"
    assert set(task) == {"id", "kind", "state", "createdAt", "startedAt", "finishedAt", "total", "completed", "succeeded", "failed", "items"}
    assert "skipping malformed task record" in caplog.text


def test_runtime_result_metadata_must_be_finite_json():
    record = _snapshot(record_type="result")
    record["summary"] = {"value": object()}
    assert BackgroundTaskRegistry._validate_record(record, "2026-09-24") is not None


def test_result_accepts_arbitrary_finite_metadata_without_leaking_it_to_dto(tmp_path):
    status = _snapshot()
    result = _snapshot(record_type="result", seq=2)
    result["outcome"] = {"classification": ["custom", {"score": 0.75}]}
    result["summary"] = {"nested": [None, True, 7, {"note": "independent metadata"}]}
    (tmp_path / "2026-09-24.jsonl").write_text(
        json.dumps(status) + "\n" + json.dumps(result) + "\n", encoding="utf-8",
    )

    page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    task = page["days"][0]["tasks"][0]
    assert task["id"] == "valid"
    assert set(task) == {
        "id", "kind", "state", "createdAt", "startedAt", "finishedAt",
        "total", "completed", "succeeded", "failed", "items",
    }


def test_result_cannot_change_terminal_status_or_dto(tmp_path, caplog):
    status = _snapshot(task_id="terminal", seq=2)
    invalid = _snapshot(task_id="terminal", state="running", record_type="result", seq=3)
    invalid["occurredAt"] = "2026-09-24T12:00:04+00:00"
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(status) + "\n" + json.dumps(invalid) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    task = page["days"][0]["tasks"][0]
    assert task["state"] == "succeeded"
    assert task["completed"] == task["succeeded"] == 1
    assert "result state does not match latest status" in caplog.text


@pytest.mark.parametrize("changed", ["progress", "items", "timestamps"])
def test_result_must_match_latest_terminal_status_snapshot(tmp_path, caplog, changed):
    status = _snapshot(task_id="stable-result", seq=2)
    result = _snapshot(task_id="stable-result", record_type="result", seq=3)
    result["occurredAt"] = "2026-09-24T12:00:04+00:00"
    if changed == "progress":
        second = {"virtualPath": "b", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}
        status.update(state="failed", progress={"total": 2, "completed": 2, "succeeded": 1, "failed": 1})
        status["items"][0]["state"] = "failed"
        status["items"].append(second)
        result = copy.deepcopy(status)
        result.update(recordType="result", seq=3, occurredAt="2026-09-24T12:00:04+00:00", outcome="anything", summary={})
        result["progress"] = {"total": 2, "completed": 2, "succeeded": 0, "failed": 2}
        result["items"][1]["state"] = "failed"
    elif changed == "items":
        result["items"][0]["message"] = "different"
    else:
        result["finishedAt"] = "2026-09-24T12:00:01+00:00"
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(status) + "\n" + json.dumps(result) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert page["days"][0]["tasks"][0]["state"] == status["state"]
    assert "result snapshot does not match latest status" in caplog.text


def test_result_without_status_is_warned_and_skipped(tmp_path, caplog):
    result = _snapshot(task_id="orphan-result", record_type="result", seq=3)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(result) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert page["days"][0]["tasks"] == []
    assert "result has no accepted status" in caplog.text


def test_history_rejects_occurred_at_before_created_or_previous_record(tmp_path, caplog):
    before_created = _snapshot(task_id="before-created")
    before_created["occurredAt"] = "2026-09-24T11:59:59+00:00"
    first = _snapshot(task_id="ordered-time", state="running", seq=1)
    first["occurredAt"] = "2026-09-24T12:00:04+00:00"
    later_seq_earlier_time = _snapshot(task_id="ordered-time", seq=2)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(
        "".join(json.dumps(row) + "\n" for row in [before_created, first, later_seq_earlier_time]),
        encoding="utf-8",
    )

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert [task["id"] for task in page["days"][0]["tasks"]] == ["ordered-time"]
    assert "occurredAt precedes createdAt" in caplog.text
    assert "occurredAt became earlier" in caplog.text


def test_history_uses_highest_accepted_seq_and_does_not_repair_from_stale_running(tmp_path, caplog):
    terminal = _snapshot(task_id="ordered", seq=2)
    stale = _snapshot(task_id="ordered", state="running", seq=1)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(terminal) + "\n" + json.dumps(stale) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert page["days"][0]["tasks"][0]["state"] == "succeeded"
    rows = _lines(path)
    assert [row["recordType"] for row in rows] == ["status", "status", "result"]
    assert rows[-1]["seq"] == 3
    assert "non-increasing seq" in caplog.text


@pytest.mark.parametrize(
    "mutate, expected_reason",
    [
        (lambda previous, row: row.update(seq=previous["seq"]), "non-increasing seq"),
        (lambda previous, row: row.update(seq=previous["seq"] - 1), "non-increasing seq"),
        (lambda previous, row: row.update(state="failed", progress={"total": 1, "completed": 1, "succeeded": 0, "failed": 1}, items=[{**row["items"][0], "state": "failed"}]), "terminal task state changed"),
        (lambda previous, row: row.update(createdAt="2026-09-24T11:59:59+00:00"), "createdAt changed"),
        (lambda previous, row: row.update(progress={"total": 2, "completed": 2, "succeeded": 2, "failed": 0}, items=[*row["items"], {"virtualPath": "b", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}]), "item key set changed"),
    ],
)
def test_history_skips_invalid_changes_after_terminal(tmp_path, caplog, mutate, expected_reason):
    first = _snapshot(task_id="stable", seq=4)
    invalid = copy.deepcopy(first)
    invalid["seq"] = 5
    mutate(first, invalid)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(first) + "\n" + json.dumps(invalid) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert page["days"][0]["tasks"][0]["state"] == "succeeded"
    assert expected_reason in caplog.text


def test_history_skips_task_item_and_progress_regressions_but_keeps_later_valid_record(tmp_path, caplog):
    running = _snapshot(task_id="mixed", state="running", seq=2)
    queued = _snapshot(task_id="mixed", state="queued", seq=3)
    item_terminal = copy.deepcopy(running)
    item_terminal.update(seq=4, progress={"total": 1, "completed": 1, "succeeded": 1, "failed": 0})
    item_terminal["items"][0]["state"] = "succeeded"
    item_rollback = copy.deepcopy(running)
    item_rollback["seq"] = 5
    item_changed = copy.deepcopy(item_terminal)
    item_changed.update(seq=6, progress={"total": 1, "completed": 1, "succeeded": 0, "failed": 1})
    item_changed["items"][0]["state"] = "failed"
    terminal = _snapshot(task_id="mixed", seq=7)
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(
        "".join(json.dumps(row) + "\n" for row in [running, queued, item_terminal, item_rollback, item_changed, terminal]),
        encoding="utf-8",
    )

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    assert page["days"][0]["tasks"][0]["state"] == "succeeded"
    assert "task state regressed" in caplog.text
    assert "progress decreased" in caplog.text
    assert "item state regressed" in caplog.text
    assert "terminal item state changed" in caplog.text


@pytest.mark.parametrize(
    "field,value,reason",
    [
        ("startedAt", "2026-09-24T12:00:00+00:00", "startedAt became earlier"),
        ("finishedAt", "2026-09-24T12:00:01+00:00", "finishedAt became earlier"),
    ],
)
def test_history_rejects_timestamps_that_move_earlier(tmp_path, caplog, field, value, reason):
    first = _snapshot(task_id="time-stable", seq=3)
    invalid = copy.deepcopy(first)
    invalid.update(seq=4, **{field: value})
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text(json.dumps(first) + "\n" + json.dumps(invalid) + "\n", encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        page = asyncio.run(BackgroundTaskRegistry(tmp_path).history())

    task = page["days"][0]["tasks"][0]
    assert task["startedAt"] == first["startedAt"]
    assert task["finishedAt"] == first["finishedAt"]
    assert reason in caplog.text


def test_queued_and_running_time_and_item_shapes_are_strict(tmp_path, caplog):
    invalid = []
    queued_with_start = _snapshot(task_id="queued-start", state="queued")
    queued_with_start["startedAt"] = queued_with_start["createdAt"]
    invalid.append(queued_with_start)
    queued_terminal_item = _snapshot(task_id="queued-terminal", state="queued")
    queued_terminal_item["items"][0]["state"] = "succeeded"
    invalid.append(queued_terminal_item)
    running_finished = _snapshot(task_id="running-finished", state="running")
    running_finished["finishedAt"] = running_finished["startedAt"]
    invalid.append(running_finished)
    running_queued_item = _snapshot(task_id="running-queued", state="running")
    running_queued_item["items"][0]["state"] = "queued"
    invalid.append(running_queued_item)
    valid = _snapshot(task_id="valid-running", state="running")
    path = tmp_path / "2026-09-24.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in [*invalid, valid]), encoding="utf-8")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"):
        queue = BackgroundTaskRegistry(tmp_path)
        records = queue._read_day("2026-09-24")

    assert [row["taskId"] for row in records] == ["valid-running"]
    assert caplog.text.count("skipping malformed task record") == 4


def test_api_mixed_bad_lines_returns_only_valid_dto(tmp_path, caplog):
    resource_root, data_root = tmp_path / "resources", tmp_path / "data"
    resource_root.mkdir(); data_root.mkdir()
    application = create_app(resource_root=resource_root, data_root=data_root)
    queue = application.state.background_tasks
    path = queue._log_directory / "2026-09-24.jsonl"
    path.write_bytes(b'{bad\n' + json.dumps(_snapshot()).encode() + b"\n")

    with caplog.at_level("WARNING", logger="flightarchive.tasks"), TestClient(application) as client:
        response = client.get("/api/tasks")

    assert response.status_code == 200
    tasks = response.json()["days"][0]["tasks"]
    assert [task["id"] for task in tasks] == ["valid"]
    assert "skipping malformed task record" in caplog.text


def test_history_repairs_terminal_status_missing_result_once(tmp_path):
    async def exercise():
        day = "2026-09-24"
        status = {
            "schemaVersion": 1, "taskId": "task-terminal", "kind": "fingerprints",
            "recordType": "status", "seq": 7, "occurredAt": f"{day}T12:00:00+00:00",
            "logDay": day, "state": "succeeded", "createdAt": f"{day}T12:00:00+00:00",
            "startedAt": f"{day}T12:00:00+00:00", "finishedAt": f"{day}T12:01:00+00:00",
            "progress": {"total": 1, "completed": 1, "succeeded": 1, "failed": 0},
            "items": [{"virtualPath": "a", "algorithm": "md5", "state": "succeeded", "code": None, "message": None}],
        }
        path = tmp_path / f"{day}.jsonl"
        path.write_text(json.dumps(status) + "\n", encoding="utf-8")
        queue = BackgroundTaskRegistry(tmp_path)

        first = await queue.history()
        assert first["days"][0]["tasks"][0]["state"] == "succeeded"
        after_first = _lines(path)
        assert [record["recordType"] for record in after_first] == ["status", "result"]
        assert after_first[-1]["seq"] == 8
        assert after_first[-1]["outcome"] == "succeeded"

        await queue.history()
        assert _lines(path) == after_first

    asyncio.run(exercise())


@pytest.mark.parametrize("value", [[], {}, None, True, -1, 1.5])
@pytest.mark.parametrize("field", [
    "schemaVersion", "taskId", "kind", "recordType", "seq", "occurredAt", "logDay",
    "state", "createdAt", "startedAt", "finishedAt", "progress", "items",
    "item.virtualPath", "item.algorithm", "item.state", "item.code", "item.message",
    "progress.total", "progress.completed", "progress.succeeded", "progress.failed",
])
def test_jsonl_untrusted_field_types_are_isolated(tmp_path, caplog, field, value):
    bad = _snapshot(task_id="bad")
    if field.startswith("item."):
        bad["items"][0][field.split(".")[1]] = value
    elif field.startswith("progress."):
        bad["progress"][field.split(".")[1]] = value
    else:
        bad[field] = value
    valid_null_detail = field in {"item.code", "item.message"} and value is None
    resource, data = tmp_path / "resources", tmp_path / "data"
    resource.mkdir(); data.mkdir()
    application = create_app(resource_root=resource, data_root=data)
    path = application.state.background_tasks._log_directory / "2026-09-24.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in [
        _snapshot(task_id="neighbor-before"), bad, _snapshot(task_id="neighbor-after"),
    ]), encoding="utf-8")
    with caplog.at_level("WARNING", logger="flightarchive.tasks"), TestClient(application) as client:
        response = client.get("/api/tasks")
    assert response.status_code == 200
    expected = {"neighbor-before", "neighbor-after"}
    if valid_null_detail:
        expected.add("bad")
    assert {task["id"] for task in response.json()["days"][0]["tasks"]} == expected
    assert ("skipping malformed task record" in caplog.text) is not valid_null_detail


def test_interrupted_after_last_item_preserves_success_and_repairs_once(tmp_path):
    async def exercise():
        status = _snapshot(state="running")
        status["items"][0]["state"] = "succeeded"
        status["progress"].update(completed=1, succeeded=1)
        path = tmp_path / "2026-09-24.jsonl"
        path.write_text(json.dumps(status) + "\n", encoding="utf-8")
        queue = BackgroundTaskRegistry(tmp_path)
        page = await queue.history()
        task = page["days"][0]["tasks"][0]
        assert task["state"] == "failed"
        assert (task["total"], task["completed"], task["succeeded"], task["failed"]) == (1, 1, 1, 0)
        assert task["items"] == status["items"]
        rows = _lines(path)
        assert [row["recordType"] for row in rows] == ["status", "status", "result"]
        assert all(queue._validate_record(row, "2026-09-24") is None for row in rows)
        assert await queue.history() == page
        assert _lines(path) == rows
    asyncio.run(exercise())


@pytest.mark.parametrize("advance_first", [False, True])
def test_normal_writes_clamp_backward_wall_clock(tmp_path, caplog, advance_first):
    async def exercise():
        calls = 0
        def clock():
            nonlocal calls
            calls += 1
            offset = 10 if advance_first and calls == 2 else -calls
            return datetime(2026, 9, 24, 12, tzinfo=timezone.utc) + timedelta(seconds=offset)
        queue = BackgroundTaskRegistry(tmp_path, clock=clock)
        lifecycle = _Lifecycle()
        queue.enqueue_fingerprints(lifecycle, {"a": ("md5",)})
        await queue._worker
        rows = _lines(next(tmp_path.glob("*.jsonl")))
        assert [row["state"] for row in rows] == ["queued", "running", "running", "succeeded", "succeeded"]
        assert [row["occurredAt"] for row in rows] == sorted(row["occurredAt"] for row in rows)
        for row in rows:
            for field in ("createdAt", "startedAt", "finishedAt", "occurredAt"):
                if row[field] is not None:
                    assert re.fullmatch(r".*\.\d{6}\+00:00", row[field])
        assert (await queue.history())["days"][0]["tasks"][0]["state"] == "succeeded"
        assert lifecycle.calls == ["a"]
        assert "skipping" not in caplog.text
    asyncio.run(exercise())


@pytest.mark.parametrize("failure_point", ["item", "terminal", "result"])
@pytest.mark.parametrize("backward_clock", [False, True])
def test_log_io_failure_does_not_reclassify_success_or_replay(tmp_path, monkeypatch, failure_point, backward_clock):
    async def exercise():
        calls = 0
        def clock():
            nonlocal calls
            calls += 1
            return datetime(2026, 9, 24, 12, tzinfo=timezone.utc) - timedelta(seconds=calls if backward_clock else 0)
        queue = BackgroundTaskRegistry(tmp_path, clock=clock)
        original = queue._append_sync
        injected = False
        def append(day, record):
            nonlocal injected
            matches = {
                "item": record["state"] == "running" and record["progress"]["succeeded"] == 1,
                "terminal": record["recordType"] == "status" and record["state"] == "succeeded",
                "result": record["recordType"] == "result",
            }
            if not injected and matches[failure_point]:
                injected = True
                raise OSError("injected " + failure_point)
            original(day, record)
        monkeypatch.setattr(queue, "_append_sync", append)
        lifecycle = _Lifecycle()
        queue.enqueue_fingerprints(lifecycle, {"a": ("md5",), "b": ("md5",)})
        await queue._worker
        assert injected
        memory = queue._tasks[0]
        assert memory.items[0].state == "succeeded"
        assert memory.items[0].code is None
        if failure_point != "item":
            assert memory.state == "succeeded"
            assert lifecycle.calls == ["a", "b"]
        else:
            assert memory.state == "failed"
            assert lifecycle.calls == ["a"]
        path = next(tmp_path.glob("*.jsonl"))
        before = _lines(path)
        if failure_point == "result":
            assert before[-1]["state"] == "succeeded"
            assert before[-1]["recordType"] == "status"
        page = await queue.history()
        task = page["days"][0]["tasks"][0]
        assert task["state"] == ("succeeded" if failure_point == "result" else "failed")
        assert task["items"][0]["state"] == "succeeded"
        rows = _lines(path)
        assert len([row for row in rows if row["recordType"] == "result"]) == 1
        assert await queue.history() == page
        assert _lines(path) == rows
        restarted = BackgroundTaskRegistry(tmp_path)
        assert await restarted.history() == page
        assert _lines(path) == rows
        assert not queue._active_ids
    asyncio.run(exercise())


def test_host_ignores_old_log_directory_and_restarts_with_new_history(tmp_path):
    resource, data = tmp_path / "resources", tmp_path / "data"
    resource.mkdir(); data.mkdir()
    old = data / "flightarchive" / "log" / "task"
    old.mkdir(parents=True)
    old_file = old / "2026-09-24.jsonl"
    old_bytes = (json.dumps(_snapshot(task_id="old", state="running")) + "\n").encode()
    old_file.write_bytes(old_bytes)
    application = create_app(resource_root=resource, data_root=data)
    queue = application.state.background_tasks
    assert queue._log_directory == data / "flightarchive" / "log" / "tasks"
    with TestClient(application) as client:
        assert client.get("/api/tasks").json()["days"] == []
        lifecycle = _Lifecycle()
        client.portal.call(lambda: queue.enqueue_fingerprints(lifecycle, {"new": ("md5",)}))
        async def wait():
            await queue._worker
        client.portal.call(wait)
        page = client.get("/api/tasks").json()
        assert page["days"][0]["tasks"][0]["state"] == "succeeded"
    with TestClient(create_app(resource_root=resource, data_root=data)) as client:
        assert client.get("/api/tasks").json() == page
    assert old_file.read_bytes() == old_bytes
    assert list(old.iterdir()) == [old_file]


def test_shared_task_snapshot_fixture_matches_serializer_and_repair(tmp_path):
    fixture = Path(__file__).resolve().parents[2] / "test-fixtures" / "task-snapshots.json"
    snapshots = json.loads(fixture.read_text(encoding="utf-8"))
    created = "2026-09-24T12:00:00.000000+00:00"
    started = "2026-09-24T12:00:01.000000+00:00"
    finished = "2026-09-24T12:00:02.000000+00:00"
    actual = {}
    for state in ("queued", "running", "succeeded", "failed"):
        task = BackgroundTask(
            id=f"fixture-{state}", items=[TaskItem("a.png", "md5", state)],
            created_at=created, log_day="2026-09-24", state=state,
            started_at=None if state == "queued" else started,
            finished_at=finished if state in {"succeeded", "failed"} else None,
        )
        actual[state] = task.to_dict()
    async def repair():
        queue = BackgroundTaskRegistry(tmp_path, clock=lambda: datetime.fromisoformat(finished))
        status = queue._record(
            task_id="fixture-interrupted", record_type="status", seq=1,
            occurred_at=started, log_day="2026-09-24", state="running", created_at=created,
            started_at=started, finished_at=None,
            progress={"total": 1, "completed": 1, "succeeded": 1, "failed": 0},
            items=[TaskItem("a.png", "md5", "succeeded").to_dict()],
        )
        queue._append_sync("2026-09-24", status)
        return (await queue.history())["days"][0]["tasks"][0]
    actual["interrupted"] = asyncio.run(repair())
    assert snapshots == actual


def test_actual_worker_interruption_after_last_running_snapshot(tmp_path, monkeypatch):
    async def exercise():
        queue = BackgroundTaskRegistry(tmp_path)
        original = queue._append
        async def append(task, record_type):
            await original(task, record_type)
            if task.state == "running" and task.progress()["completed"] == 1:
                raise asyncio.CancelledError
        monkeypatch.setattr(queue, "_append", append)
        lifecycle = _Lifecycle()
        queue.enqueue_fingerprints(lifecycle, {"a": ("md5",)})
        with pytest.raises(asyncio.CancelledError):
            await queue._worker
        path = next(tmp_path.glob("*.jsonl"))
        assert _lines(path)[-1]["state"] == "running"
        restarted = BackgroundTaskRegistry(tmp_path)
        page = await restarted.history()
        task = page["days"][0]["tasks"][0]
        assert task["state"] == "failed"
        assert task["completed"] == task["succeeded"] == 1
        assert task["failed"] == 0
        assert task["items"][0] == TaskItem("a", "md5", "succeeded").to_dict()
        rows = _lines(path)
        assert await restarted.history() == page
        assert _lines(path) == rows
        assert lifecycle.calls == ["a"]
    asyncio.run(exercise())


def test_missing_result_repair_clamps_to_all_known_task_times(tmp_path):
    async def exercise():
        status = _snapshot()
        status["finishedAt"] = "2026-09-24T12:00:05+00:00"
        path = tmp_path / "2026-09-24.jsonl"
        path.write_text(json.dumps(status) + "\n", encoding="utf-8")
        queue = BackgroundTaskRegistry(tmp_path, clock=lambda: datetime(2026, 9, 24, tzinfo=timezone.utc))
        page = await queue.history()
        rows = _lines(path)
        result = rows[-1]
        assert datetime.fromisoformat(result["occurredAt"]) >= datetime.fromisoformat(status["finishedAt"])
        assert await queue.history() == page
        assert _lines(path) == rows
    asyncio.run(exercise())


def test_interruption_only_marks_unfinished_items_unconfirmed(tmp_path):
    async def exercise():
        status = _snapshot(state="running")
        status["items"] = [
            TaskItem("success", "md5", "succeeded").to_dict(),
            TaskItem("failure", "md5", "failed", "hash_failed", "hash_failed").to_dict(),
            TaskItem("unfinished", "md5", "running").to_dict(),
        ]
        status["progress"] = {"total": 3, "completed": 2, "succeeded": 1, "failed": 1}
        path = tmp_path / "2026-09-24.jsonl"
        path.write_text(json.dumps(status) + "\n", encoding="utf-8")
        queue = BackgroundTaskRegistry(tmp_path)
        page = await queue.history()
        task = page["days"][0]["tasks"][0]
        assert task["state"] == "failed"
        assert (task["total"], task["completed"], task["succeeded"], task["failed"]) == (3, 3, 1, 2)
        assert task["items"][:2] == status["items"][:2]
        assert task["items"][2] == TaskItem(
            "unfinished", "md5", "failed", "task_interrupted",
            "Task interrupted; results for unfinished work could not be confirmed.",
        ).to_dict()
        rows = _lines(path)
        assert await queue.history() == page
        assert _lines(path) == rows
    asyncio.run(exercise())


@pytest.mark.parametrize("malformation", ["deep_summary", "oversized_integer"])
def test_jsonl_parser_and_validation_limits_skip_bad_line_keep_neighbors(tmp_path, caplog, malformation):
    bad = _snapshot(task_id="bad", record_type="result", seq=2)
    bad["summary"] = None
    encoded = json.dumps(bad)
    if malformation == "oversized_integer":
        encoded = encoded.replace('"summary": null', '"summary": ' + "9" * 5000)
        with pytest.raises(ValueError, match="integer string conversion"):
            json.loads(encoded)
    else:
        depth = 600
        encoded = encoded.replace('"summary": null', '"summary": ' + "[" * depth + "0" + "]" * depth)
        assert isinstance(json.loads(encoded)["summary"], list)
    resource, data = tmp_path / "resources", tmp_path / "data"
    resource.mkdir(); data.mkdir()
    application = create_app(resource_root=resource, data_root=data)
    path = application.state.background_tasks._log_directory / "2026-09-24.jsonl"
    path.write_text(
        json.dumps(_snapshot(task_id="neighbor-before")) + "\n" + encoded + "\n"
        + json.dumps(_snapshot(task_id="neighbor-after")) + "\n", encoding="utf-8",
    )
    with caplog.at_level("WARNING", logger="flightarchive.tasks"), TestClient(application) as client:
        response = client.get("/api/tasks")
        assert response.status_code == 200
        assert {task["id"] for task in response.json()["days"][0]["tasks"]} == {
            "neighbor-before", "neighbor-after",
        }
        assert client.get("/api/tasks").json() == response.json()
    assert "skipping malformed task record in 2026-09-24 line 2" in caplog.text


def test_finite_json_validation_does_not_leak_recursion_error():
    nested = json.loads("[" * 600 + "0" + "]" * 600)
    assert BackgroundTaskRegistry._is_finite_json(nested) is False
    record = _snapshot(record_type="result")
    record["summary"] = nested
    assert BackgroundTaskRegistry._validate_record(record, "2026-09-24") is not None


@pytest.mark.parametrize("pause_at", ["terminal_status", "result_append"])
@pytest.mark.parametrize("memory_append", [False, True])
def test_history_does_not_race_active_worker_result_append(tmp_path, monkeypatch, caplog, pause_at, memory_append):
    async def exercise():
        queue = BackgroundTaskRegistry(tmp_path)
        memory_records = []
        if memory_append:
            monkeypatch.setattr(queue, "_append_sync", lambda day, row: memory_records.append(copy.deepcopy(row)))
            monkeypatch.setattr(queue, "_existing_days", lambda: sorted({row["logDay"] for row in memory_records}, reverse=True))
            monkeypatch.setattr(queue, "_read_day", lambda day: copy.deepcopy(memory_records))
        def read_rows():
            return copy.deepcopy(memory_records) if memory_append else _lines(next(tmp_path.glob("*.jsonl")))
        original = queue._append
        reached, release = asyncio.Event(), asyncio.Event()
        async def append(task, record_type):
            if pause_at == "result_append" and record_type == "result":
                reached.set()
                await release.wait()
            await original(task, record_type)
            if pause_at == "terminal_status" and record_type == "status" and task.state == "succeeded":
                reached.set()
                await release.wait()
        monkeypatch.setattr(queue, "_append", append)
        lifecycle = _Lifecycle()
        queued = queue.enqueue_fingerprints(lifecycle, {"a": ("md5",)})
        try:
            await asyncio.wait_for(reached.wait(), timeout=2)
            assert queued["id"] in queue._active_ids
            before = read_rows()
            assert before[-1]["state"] == "succeeded" and before[-1]["seq"] == 4
            page = await queue.history()
            assert page["days"][0]["tasks"][0]["state"] == "succeeded"
            assert await queue.history() == page
            during = read_rows()
        finally:
            release.set()
            await queue._worker
        assert during == before
        rows = read_rows()
        assert [row["seq"] for row in rows] == [1, 2, 3, 4, 5]
        assert [row["recordType"] for row in rows].count("result") == 1
        assert await queue.history() == page
        assert read_rows() == rows
        assert lifecycle.calls == ["a"]
        assert not queue._active_ids
        assert "skipping" not in caplog.text
    asyncio.run(exercise())
