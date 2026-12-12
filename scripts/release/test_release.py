"""The release workflow's helper: which files each platform contributes, and what a published release must carry."""

from __future__ import annotations

import json

import pytest

from scripts import release


def test_the_platform_names_the_strategy_identity_platform():
    assert release.platform_key("darwin") == "macosx_11_0_arm64"
    assert release.platform_key("win32") == "win_amd64"
    with pytest.raises(SystemExit):
        release.platform_key("linux")


def test_the_macos_build_contributes_the_dmg_the_update_zip_and_its_nautilus_wheel(tmp_path):
    assets = release.local_assets(release.MACOS, tmp_path)
    data = release.identity()
    wheel = data["platforms"]["macosx_11_0_arm64"]["wheel"]["filename"]
    assert [path.name for path in assets] == [release.DMG, release.ZIP, wheel]
    assert assets[-1] == release.RUNTIME / "wheels" / wheel


def test_the_windows_build_contributes_both_installers_its_wheel_and_the_shared_source(tmp_path):
    (tmp_path / "dependencies.json").write_text(json.dumps({"fingerprint": "0123456789abcdef" + "f" * 24}),
                                                encoding="utf8")
    assets = release.local_assets(release.WINDOWS, tmp_path)
    data = release.identity()
    wheel = data["platforms"]["win_amd64"]["wheel"]["filename"]
    assert [path.name for path in assets] == [
        release.FULL_WINDOWS,
        "TALYX-Update-x64-0123456789abcdef.exe",
        wheel,
        data["sourceArchive"]["filename"],
    ]
    assert assets[-1] == release.RUNTIME / "upstream" / data["sourceArchive"]["filename"]


def test_a_release_carries_both_platforms_wheels_and_one_shared_source_archive():
    data = release.identity()
    names = release.expected_names()
    assert names == {
        release.FULL_WINDOWS,
        release.DMG,
        release.ZIP,
        data["sourceArchive"]["filename"],
        data["platforms"]["win_amd64"]["wheel"]["filename"],
        data["platforms"]["macosx_11_0_arm64"]["wheel"]["filename"],
    }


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


def assets_of(*names: str) -> list[dict]:
    return [{"name": name, "state": "uploaded", "digest": "sha256:" + "0" * 64,
             "browser_download_url": f"https://example.invalid/{name}"} for name in names]


def all_assets() -> list[dict]:
    return assets_of(*sorted(release.expected_names()), "TALYX-Update-x64-0123456789abcdef.exe")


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


def test_publishing_verifies_every_download_once_the_release_is_public(monkeypatch):
    probed: list[str] = []
    monkeypatch.setattr(release, "_probe", probed.append)
    fake = FakeGitHub(all_assets(), draft=False)
    release.publish("v9.9.9", publish=False, github=fake)
    assert len(probed) == len(all_assets())


def test_publishing_the_draft_makes_it_the_latest_release(monkeypatch):
    monkeypatch.setattr(release, "_probe", lambda url: None)
    fake = FakeGitHub(all_assets())
    release.publish("v9.9.9", publish=True, github=fake)
    patch = next(request for request in fake.requests if request[0] == "PATCH")
    assert patch[2] == {"draft": False, "make_latest": "true"}
    assert fake.release["draft"] is False
