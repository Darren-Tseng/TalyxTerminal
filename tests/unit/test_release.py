"""The release workflow's helper: which files each platform contributes, and what a published release must carry."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

# Load by path: tests under tests/ must not import the release-only scripts.release module (scripts/checks/check_public_tests.py).
RELEASE_SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "release.py"


def load_release():
    spec = importlib.util.spec_from_file_location("talyx_release_under_test", RELEASE_SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load_release()


def test_the_platform_names_match_the_platforms_the_builds_run_on():
    assert release.platform_key("darwin") == "macosx_11_0_arm64"
    assert release.platform_key("win32") == "win_amd64"
    with pytest.raises(SystemExit):
        release.platform_key("linux")


def test_the_macos_build_contributes_the_dmg_and_the_update_zip(tmp_path):
    assets = release.local_assets(release.MACOS, tmp_path)
    assert [path.name for path in assets] == [release.DMG, release.ZIP]
    assert assets == [tmp_path / release.DMG, tmp_path / release.ZIP]


def test_the_windows_build_contributes_both_installers_named_by_the_dependencies_fingerprint(tmp_path):
    (tmp_path / "dependencies.json").write_text(json.dumps({"fingerprint": "0123456789abcdef" + "f" * 24}),
                                                encoding="utf8")
    assets = release.local_assets(release.WINDOWS, tmp_path)
    assert [path.name for path in assets] == [release.FULL_WINDOWS, "TALYX-Update-x64-0123456789abcdef.exe"]
    assert assets == [tmp_path / release.FULL_WINDOWS, tmp_path / "TALYX-Update-x64-0123456789abcdef.exe"]


def test_an_unknown_platform_has_no_release_assets(tmp_path):
    with pytest.raises(SystemExit):
        release.local_assets("linux", tmp_path)


def test_a_release_carries_both_platforms_installers():
    assert release.expected_names() == {release.FULL_WINDOWS, release.DMG, release.ZIP}


def test_the_windows_update_package_is_recognised_by_its_fingerprint_name():
    assert release.UPDATE_WINDOWS.fullmatch("TALYX-Update-x64-0123456789abcdef.exe")
    assert not release.UPDATE_WINDOWS.fullmatch("TALYX-Update-x64-0123456789abcde.exe")
    assert not release.UPDATE_WINDOWS.fullmatch("TALYX-Update-x64-0123456789abcdeg.exe")


class FakeGitHub:
    """The release API's read side, enough for publish()."""

    api = "https://api.github.com/repos/talyx/TalyxTerminal"

    def __init__(self, assets, draft=True):
        self.release = {"id": 7, "tag_name": "v9.9.9", "draft": draft, "html_url": "https://example.invalid/v9.9.9"}
        self.assets = assets
        self.requests: list[tuple[str, str, dict | None]] = []

    def json(self, method, url, body=None, timeout=180):
        self.requests.append((method, url, body))
        if url.endswith("/releases?per_page=100"):
            return [self.release]
        if url.endswith("/releases/7/assets"):
            return self.assets
        if method == "PATCH":
            self.release = {**self.release, **body}
            return self.release
        raise AssertionError(f"unexpected request {method} {url}")


UPDATE = "TALYX-Update-x64-0123456789abcdef.exe"


def assets_of(*names: str) -> list[dict]:
    return [{"name": name, "state": "uploaded", "digest": "sha256:" + "0" * 64,
             "browser_download_url": f"https://example.invalid/{name}"} for name in names]


def all_assets() -> list[dict]:
    return assets_of(*sorted(release.expected_names()), UPDATE)


def test_publishing_needs_every_asset_of_both_platforms(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    fake = FakeGitHub(assets_of(release.DMG, release.ZIP))
    with pytest.raises(SystemExit, match="missing assets"):
        release.publish("v9.9.9", publish=False, github=fake)


def test_publishing_refuses_an_unexpected_asset(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    fake = FakeGitHub([*all_assets(), {"name": "notes.txt", "state": "uploaded", "digest": "sha256:" + "0" * 64}])
    with pytest.raises(SystemExit, match="unexpected assets"):
        release.publish("v9.9.9", publish=False, github=fake)


def test_publishing_needs_exactly_one_windows_update_package(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    without = FakeGitHub(assets_of(*sorted(release.expected_names())))
    with pytest.raises(SystemExit, match="exactly one TALYX-Update-x64"):
        release.publish("v9.9.9", publish=False, github=without)
    with_two = FakeGitHub([*all_assets(), *assets_of("TALYX-Update-x64-fedcba9876543210.exe")])
    with pytest.raises(SystemExit, match="exactly one TALYX-Update-x64"):
        release.publish("v9.9.9", publish=False, github=with_two)


def test_publishing_refuses_a_windows_update_package_that_is_not_a_fingerprint_name(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    fake = FakeGitHub([*assets_of(*sorted(release.expected_names())), *assets_of("TALYX-Update-x64-stale.exe")])
    with pytest.raises(SystemExit, match="exactly one TALYX-Update-x64"):
        release.publish("v9.9.9", publish=False, github=fake)


def test_publishing_refuses_an_asset_without_an_uploaded_digest(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    assets = all_assets()
    assets[0] = {**assets[0], "state": "starter", "digest": None}
    fake = FakeGitHub(assets)
    with pytest.raises(SystemExit, match="not uploaded with a digest"):
        release.publish("v9.9.9", publish=False, github=fake)


def test_publishing_verifies_every_download_once_the_release_is_public(monkeypatch):
    probed: list[str] = []
    monkeypatch.setattr(release, "_probe", probed.append)
    fake = FakeGitHub(all_assets(), draft=False)
    release.publish("v9.9.9", publish=False, github=fake)
    assert sorted(probed) == sorted(asset["browser_download_url"] for asset in all_assets())


def test_publishing_the_draft_makes_it_the_latest_release(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    fake = FakeGitHub(all_assets())
    release.publish("v9.9.9", publish=True, github=fake)
    patch = next(request for request in fake.requests if request[0] == "PATCH")
    assert patch[2] == {"draft": False, "make_latest": "true"}
    assert fake.release["draft"] is False
