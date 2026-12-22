# SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
# SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

"""Contract checks for the self-contained application Docker build context."""

from pathlib import Path
import posixpath
import re
import shlex
import subprocess
import sys

import pytest

from flightarchive import APP_NAME, __version__
from flightarchive.__main__ import build_parser


ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / "app"


def test_cli_parser_rejects_removed_dev_flag_and_retains_runtime_paths(capsys):
    parser = build_parser()

    help_text = parser.format_help()
    assert "--dev" not in help_text
    assert "cors" not in help_text.lower()

    with pytest.raises(SystemExit) as error:
        parser.parse_args(["--dev"])
    assert error.value.code == 2

    args = parser.parse_args(
        [
            "--host", "0.0.0.0", "--port", "9191",
            "--resource-root", "resources", "--data-root", "data",
            "--cache-dir", "cache", "--static-dir", "static",
        ]
    )
    assert args.host == "0.0.0.0"
    assert args.port == 9191
    assert args.resource_root == Path("resources")
    assert args.data_root == Path("data")
    assert args.cache_dir == Path("cache")
    assert args.static_dir == Path("static")
    assert not hasattr(args, "dev")

    with pytest.raises(SystemExit) as version_exit:
        parser.parse_args(["--version"])
    assert version_exit.value.code == 0
    assert capsys.readouterr().out.strip() == f"{APP_NAME} {__version__}"


def test_container_configuration_lives_in_the_app_build_context():
    for name in ("Dockerfile", ".dockerignore", "compose.yaml", "compose.cache-host.yaml", ".env.example"):
        assert (APP / name).is_file()
        assert not (ROOT / name).exists()

    dockerfile = (APP / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY frontend/" in dockerfile
    assert "COPY backend/" in dockerfile
    assert "COPY app/" not in dockerfile
    assert "COPY backend/flightarchive ./flightarchive" in dockerfile
    assert '"flightarchive.server:create_app"' in dockerfile

    compose = (APP / "compose.yaml").read_text(encoding="utf-8")
    assert "context: ." in compose
    assert "dockerfile: Dockerfile" in compose
    assert "flightarchive:" in compose
    assert "container_name: flightarchive" in compose
    assert "../data/resource" in compose
    assert "../data/runtime" in compose


def test_frontend_builder_copies_shared_task_fixture_before_build():
    fixture = APP / "test-fixtures/task-snapshots.json"
    test_file = APP / "frontend/src/state/TaskStore.test.tsx"
    assert fixture.is_file()
    imported = re.search(r"from ['\"]([^'\"]*task-snapshots\.json)['\"]", test_file.read_text(encoding="utf-8"))
    assert imported is not None
    assert (test_file.parent / imported.group(1)).resolve() == fixture.resolve()

    dockerfile = (APP / "Dockerfile").read_text(encoding="utf-8")
    builder = dockerfile.split(" AS frontend-builder", 1)[1].split("\nFROM ", 1)[0]
    workdir = "/"
    copied = False
    for line in builder.splitlines():
        parts = shlex.split(line, comments=True)
        if not parts:
            continue
        if parts[0] == "WORKDIR":
            workdir = posixpath.normpath(posixpath.join(workdir, parts[1]))
        elif parts[0] == "COPY" and len(parts) == 3 and not parts[1].startswith("--"):
            source = parts[1].rstrip("/")
            destination = posixpath.normpath(posixpath.join(workdir, parts[2]))
            if source == "test-fixtures" and destination == "/src/app/test-fixtures":
                copied = True
        elif parts[:4] == ["RUN", "pnpm", "run", "build"]:
            assert copied, "shared fixture must be copied into the frontend sibling directory before build"
            break
    else:
        pytest.fail("frontend-builder has no pnpm run build step")


def test_public_app_branding_uses_flight_archive():
    frontend = APP / "frontend"
    index = (frontend / "index.html").read_text(encoding="utf-8")
    package = (frontend / "package.json").read_text(encoding="utf-8")

    assert "<title>FlightArchive</title>" in index
    assert 'content="FlightArchive — local flight records and resource management workspace"' in index
    assert '"name": "flight-archive-frontend"' in package


def test_app_dockerignore_keeps_private_runtime_content_out_of_the_context():
    dockerignore = (APP / ".dockerignore").read_text(encoding="utf-8")
    assert "node_modules" in dockerignore
    assert "frontend/build" in dockerignore
    assert "data" in dockerignore
    assert ".env.*" in dockerignore


def _workflow_steps(workflow):
    """Return each GitHub Actions step as a source block without a YAML parser."""
    starts = [match.start() for match in re.finditer(r"^      - (?=(?:name|uses):)", workflow, re.MULTILINE)]
    return [workflow[start:end] for start, end in zip(starts, starts[1:] + [len(workflow)])]


def _step_with_name(steps, name):
    return next(step for step in steps if f"name: {name}\n" in step)


def _assert_pinned_actions(workflow, expected_actions):
    uses_lines = re.findall(r"^[ \t]*(?:-[ \t]+)?uses:[ \t]*(.+)$", workflow, re.MULTILINE)
    assert uses_lines
    actual_actions = []
    for value in uses_lines:
        match = re.fullmatch(r"([^@\s]+)@([0-9a-f]{40})\s+# v(\d+)", value)
        assert match, f"Action is not pinned to an annotated immutable SHA: {value}"
        actual_actions.append((match.group(1), match.group(2), match.group(3)))

    assert set(actual_actions) == expected_actions


def test_release_workflow_has_quality_gates_before_mutations_and_correct_routes():
    workflow = (ROOT / ".github/workflows/docker-image.yml").read_text(encoding="utf-8")
    steps = _workflow_steps(workflow)

    assert "if: ${{ !github.event.repository.private }}" in workflow
    assert "release:\n    types: [published]" in workflow
    assert "\n  pull_request:\n" not in workflow
    assert "\n  push:\n" not in workflow
    assert "python -m pytest tests -q" in workflow
    assert "pnpm typecheck" in workflow
    assert "pnpm exec vitest run --maxWorkers=4" in workflow
    assert "pnpm build" in workflow
    test_step_index = steps.index(_step_with_name(steps, "Test backend"))
    frontend_test_step_index = steps.index(_step_with_name(steps, "Test and build frontend"))
    mutation_steps = (
        "Update version numbers and save patch",
        "Log in to GitHub Container Registry",
        "Log in to Docker Hub",
        "Build and publish Docker images",
        "Record container image publications",
        "Export Docker images for the release",
        "Update Docker Hub description",
        "Upload to Release",
        "Commit version number update",
    )
    for name in mutation_steps:
        assert frontend_test_step_index < steps.index(_step_with_name(steps, name))
        assert test_step_index < steps.index(_step_with_name(steps, name))

    assert "context: ./app" in workflow
    assert "file: ./app/Dockerfile" in workflow
    for image in (
        "ghcr.io/mehver/flightarchive:${{ env.TAG }}",
        "ghcr.io/mehver/flightarchive:latest",
        "docker.io/mehver/flightarchive:${{ env.TAG }}",
        "docker.io/mehver/flightarchive:latest",
    ):
        assert image in workflow
    assert "flightarchive-${{ env.TAG }}-docker-amd64.tar.gz" in workflow
    assert "flightarchive-${{ env.TAG }}-docker-arm64.tar.gz" in workflow
    assert "platforms: linux/amd64,linux/arm64" in workflow

    qemu_index = next(index for index, step in enumerate(steps) if "docker/setup-qemu-action@" in step)
    buildx_index = next(index for index, step in enumerate(steps) if "docker/setup-buildx-action@" in step)
    assert qemu_index < buildx_index

    # Release tags are intentionally passed through unchanged, without a schema gate.
    assert "TAG: ${{ github.event.release.tag_name }}" in workflow
    assert not re.search(r"(?:semver|version[-_ ]?schema|validate[-_ ]?tag|tag[-_ ]?validator)", workflow, re.I)

    forbidden = ("pages", "standalone", "deploy-pages", "upload-pages-artifact")
    assert not any(term in workflow.lower() for term in forbidden)

    _assert_pinned_actions(
        workflow,
        {
            ("actions/checkout", "3d3c42e5aac5ba805825da76410c181273ba90b1", "7"),
            ("actions/setup-python", "ece7cb06caefa5fff74198d8649806c4678c61a1", "6"),
            ("actions/setup-node", "820762786026740c76f36085b0efc47a31fe5020", "7"),
            ("pnpm/action-setup", "0977fd99725f1db4007ccb2928dbb4e90d06cc86", "6"),
            ("docker/setup-qemu-action", "1f40c72289eff860ee54a304f1438e3cff362e0a", "4"),
            ("docker/setup-buildx-action", "37fe631027851001ddb9b187196cc803df7f5f0e", "4"),
            ("docker/login-action", "dbcb813823bdd20940b903addbd779551569679f", "4"),
            ("docker/build-push-action", "53b7df96c91f9c12dcc8a07bcb9ccacbed38856a", "7"),
            ("peter-evans/dockerhub-description", "432a30c9e07499fd01da9f8a49f0faf9e0ca5b77", "4"),
            ("softprops/action-gh-release", "efb35369e0ad2afab669f228072c1b0d510eae64", "3"),
        },
    )

    description_step = _step_with_name(steps, "Update Docker Hub description")
    assert "continue-on-error: true" in description_step

    version_update_step = _step_with_name(steps, "Update version numbers and save patch")
    version_path = "app/backend/flightarchive/version.py"
    assert f"git diff --quiet -- README.md docs/README-cn.md {version_path}" in version_update_step
    assert f"git diff --binary -- README.md docs/README-cn.md {version_path}" in version_update_step


def test_disposable_template_is_read_only_and_has_no_release_side_effects():
    workflow = (ROOT / ".github/workflows/disposable-run.yml").read_text(encoding="utf-8")
    script = ROOT / ".github/disposable/2026-09-13-example/example.py"

    assert "workflow_dispatch:" in workflow
    assert "target:" in workflow
    assert "dry_run:" in workflow
    assert "confirm == 'YES'" in workflow
    assert "contents: read" in workflow
    assert "contents: write" not in workflow
    assert "deployments:" not in workflow
    checkout_step = next(step for step in _workflow_steps(workflow) if "actions/checkout@" in step)
    assert "persist-credentials: false" in checkout_step
    _assert_pinned_actions(
        workflow,
        {("actions/checkout", "3d3c42e5aac5ba805825da76410c181273ba90b1", "7")},
    )
    assert script.is_file()
    assert "No repository data, releases, deployments, or Pages content was changed." in script.read_text(encoding="utf-8")


def _write_version_update_fixture(tmp_path, backend_version="1.0.1"):
    original_readme = ["heading\n", "detail\n", "version v1.0.1 v1.0.1\n", "v1.0.1 remains\n"]
    original_chinese_readme = ["标题\n", "说明\n", "版本 v1.0.1\n", "v1.0.1 保持不变\n"]
    (tmp_path / "README.md").write_text("".join(original_readme), encoding="utf-8")
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "README-cn.md").write_text("".join(original_chinese_readme), encoding="utf-8")
    package = tmp_path / "app/backend/flightarchive"
    package.mkdir(parents=True)
    (package / "version.py").write_text(
        f"copyright 1.0.1 remains\nlicense 1.0.1 remains\n__version__ = \"{backend_version}\"\n",
        encoding="utf-8",
    )


def _run_version_update(tmp_path, old_version, new_version):
    script = ROOT / ".github/scripts/UpdateVersionNumber.py"
    subprocess.run([sys.executable, script, old_version, new_version], cwd=tmp_path, check=True)


def _assert_fixture_versions(tmp_path, version):
    readme_lines = (tmp_path / "README.md").read_text(encoding="utf-8").splitlines(keepends=True)
    chinese_lines = (tmp_path / "docs/README-cn.md").read_text(encoding="utf-8").splitlines(keepends=True)
    version_lines = (tmp_path / "app/backend/flightarchive/version.py").read_text(
        encoding="utf-8"
    ).splitlines(keepends=True)

    assert readme_lines == [
        "heading\n",
        "detail\n",
        f"version v{version} v{version}\n",
        "v1.0.1 remains\n",
    ]
    assert chinese_lines == [
        "标题\n",
        "说明\n",
        f"版本 v{version}\n",
        "v1.0.1 保持不变\n",
    ]
    assert version_lines == [
        "copyright 1.0.1 remains\n",
        "license 1.0.1 remains\n",
        f'__version__ = "{version}"\n',
    ]


def test_version_number_script_only_updates_release_lines_across_consecutive_versions(tmp_path):
    _write_version_update_fixture(tmp_path)

    _run_version_update(tmp_path, "v1.0.1", "v1.0.2")
    _assert_fixture_versions(tmp_path, "1.0.2")

    _run_version_update(tmp_path, "v1.0.2", "v1.0.3")
    _assert_fixture_versions(tmp_path, "1.0.3")


def test_version_updates_preserve_full_rc_and_non_semver_tags(tmp_path):
    _write_version_update_fixture(tmp_path)
    readme = tmp_path / "README.md"
    readme.write_text("heading\ndetail\n<h1>FlightArchive <code>v1.0.1</code></h1>\nv1.0.1 remains\n", encoding="utf-8")
    old_tag = "v1.0.1"
    for tag, expected in (
        ("v1.1.0-rc.1", "1.1.0-rc.1"),
        ("nightly-261106", "nightly-261106"),
        ("vpreview-next", "preview-next"),
    ):
        _run_version_update(tmp_path, old_tag, tag)
        # Fixed expected strings are independent of the update script's replacement logic.
        assert readme.read_text(encoding="utf-8") == (
            f"heading\ndetail\n<h1>FlightArchive <code>{tag}</code></h1>\nv1.0.1 remains\n"
        )
        assert (tmp_path / "docs/README-cn.md").read_text(encoding="utf-8") == (
            f"标题\n说明\n版本 {tag}\nv1.0.1 保持不变\n"
        )
        version_source = (tmp_path / "app/backend/flightarchive/version.py").read_text(encoding="utf-8")
        assert version_source == (
            f'copyright 1.0.1 remains\nlicense 1.0.1 remains\n__version__ = "{expected}"\n'
        )
        _assert_repository_versions(readme.read_text(encoding="utf-8"), version_source, expected)
        old_tag = tag


@pytest.mark.parametrize("readme_tag,backend_version,imported_version", [
    ("v1.1.0-rc.1", "1.1.0-rc.2", "1.1.0-rc.2"),
    ("v1.1.0-rc.1", "1.1.0", "1.1.0"),
    ("nightly-one", "nightly-two", "nightly-two"),
    ("v1.1.0-rc.1", "1.1.0-rc.1", "1.1.0"),
])
def test_repository_version_comparison_detects_full_string_drift(readme_tag, backend_version, imported_version):
    with pytest.raises(AssertionError):
        _assert_repository_versions(
            f"heading\ndetail\n<h1><code>{readme_tag}</code></h1>\n",
            f'copyright\nlicense\n__version__ = "{backend_version}"\n',
            imported_version,
        )


def test_version_number_script_fails_when_version_file_is_missing(tmp_path):
    _write_version_update_fixture(tmp_path)
    (tmp_path / "app/backend/flightarchive/version.py").unlink()

    with pytest.raises(subprocess.CalledProcessError):
        _run_version_update(tmp_path, "v1.0.1", "v1.0.2")


def test_version_number_fixture_detects_an_unmatched_backend_version_line(tmp_path):
    _write_version_update_fixture(tmp_path, backend_version="9.9.9")

    _run_version_update(tmp_path, "v1.0.1", "v1.0.2")

    with pytest.raises(AssertionError):
        _assert_fixture_versions(tmp_path, "1.0.2")


def _assert_repository_versions(readme_source, backend_source, imported_version):
    readme_version = re.search(
        r"<code>(?P<version>[^<]+)</code>",
        readme_source.splitlines()[2],
    )
    version_lines = backend_source.splitlines()
    backend_version = re.fullmatch(
        r'__version__ = "(?P<version>[^"\n]+)"',
        version_lines[2],
    )

    assert readme_version is not None
    assert len(version_lines) == 3
    assert backend_version is not None
    assert readme_version.group("version").removeprefix("v") == backend_version.group("version") == imported_version


def test_repository_readme_and_backend_versions_are_consistent():
    _assert_repository_versions(
        (ROOT / "README.md").read_text(encoding="utf-8"),
        (APP / "backend/flightarchive/version.py").read_text(encoding="utf-8"),
        __version__,
    )
