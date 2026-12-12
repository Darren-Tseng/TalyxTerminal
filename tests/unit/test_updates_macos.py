"""A newer TALYX on macOS: the release's whole signed app archive is chosen, downloaded against the published
checksum (resuming after a break), and installed by the detached helper that swaps the bundle and reopens it."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shlex
import sys

import httpx
import pytest

from host.desktop import install
from host.updates import APP_UPDATE, INSTALLER, Updates, current_version, package_of, release

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="the macOS app archive update")

ARCHIVE = b"PK" + bytes(range(256)) * 9000   # about 2.3 MB: several chunks, so progress is reported along the way


def newer() -> str:
    major, minor, patch = release(current_version())
    return f"{major}.{minor}.{patch + 1}"


def asset(name: str, url: str, body: bytes, digest: str | None = None) -> dict:
    found = {"name": name, "browser_download_url": url, "size": len(body)}
    if digest is not None:
        found["digest"] = digest
    return found


def latest(version: str, *, digest: str | None = None, with_dmg: bool = True, with_archive: bool = True) -> dict:
    digest = digest or "sha256:" + hashlib.sha256(ARCHIVE).hexdigest()
    assets = []
    if with_dmg:
        assets.append(asset(INSTALLER, "https://github.com/download/TALYX-Setup-macOS-arm64.dmg", b"dmg",
                            "sha256:" + "0" * 64))
    if with_archive:
        assets.append(asset(APP_UPDATE, "https://github.com/download/update.zip", ARCHIVE, digest))
    return {"tag_name": f"v{version}", "html_url": f"https://github.com/TalyxTerminal/TalyxTerminal/releases/tag/v{version}",
            "body": "Fixes", "published_at": "2026-12-01T00:00:00Z", "assets": assets}


def server(found: dict | None, archive: bytes = ARCHIVE, ranges: bool = False, tag: dict | None = None):
    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/latest"):
            return httpx.Response(200, json=found) if found is not None else httpx.Response(403, json={})
        if "/tags/" in request.url.path:
            return httpx.Response(200, json=tag) if tag is not None else httpx.Response(404, json={})
        start = 0
        if ranges and (header := request.headers.get("range")):
            start = int(header.removeprefix("bytes=").removesuffix("-"))
            body = archive[start:]
            return httpx.Response(206, content=body,
                                  headers={"content-length": str(len(body)),
                                           "content-range": f"bytes {start}-{len(archive) - 1}/{len(archive)}"})
        return httpx.Response(200, content=archive, headers={"content-length": str(len(archive))})
    return httpx.MockTransport(answer)


def updates(folder, transport, fresh=False, dependencies=None) -> Updates:
    return Updates(lambda: True, folder, fresh=fresh, dependencies=dependencies, transport=transport)


async def downloaded(found: Updates) -> list[dict]:
    """Check, download, and every download state published on the way."""
    seen: list[dict] = []
    stream = found.changes()
    await anext(stream)
    await found.check()
    await found.download()
    while True:
        state = await asyncio.wait_for(anext(stream), 10)
        if state["download"] is not None:
            seen.append(state["download"])
            if state["download"]["state"] != "downloading":
                return seen


def test_the_app_archive_is_chosen_whatever_the_dependencies(tmp_path):
    found = latest(newer())
    chosen = package_of(found, None)
    assert chosen == {"url": "https://github.com/download/update.zip", "size": len(ARCHIVE), "kind": "Update",
                      "sha256": hashlib.sha256(ARCHIVE).hexdigest()}
    assert package_of(found, "0123456789abcdef" + "f" * 48) == chosen, "macOS has no dependency-specific package"


def test_the_dmg_alone_is_for_new_installations_not_for_updating(tmp_path):
    state = asyncio.run(updates(tmp_path, server(latest(newer(), with_archive=False))).check())
    assert state["latest"]["installer"] is False and state["latest"]["size"] is None


def test_the_archive_downloads_with_progress_into_a_zip_and_is_ready_only_when_its_sha256_matches(tmp_path):
    found = updates(tmp_path, server(latest(newer())))
    steps = asyncio.run(downloaded(found))
    last = steps[-1]
    target = tmp_path / f"TALYX-Update-{newer()}.zip"
    assert last["state"] == "ready" and last["path"] == str(target) and target.read_bytes() == ARCHIVE
    assert any(0 < step["received"] < len(ARCHIVE) for step in steps[:-1]), "progress is reported before the end"
    assert not list(tmp_path.glob("*.part"))


def test_an_archive_that_does_not_match_its_sha256_is_deleted_and_never_ready(tmp_path):
    found = updates(tmp_path, server(latest(newer(), digest="sha256:" + "1" * 64)))
    last = asyncio.run(downloaded(found))[-1]
    assert last["state"] == "failed" and last["path"] is None
    assert "does not match the SHA-256 checksum" in last["problem"]
    assert not list(tmp_path.glob("TALYX-Update-*")), "nothing that failed the check is kept"


def test_a_stopped_archive_download_goes_on_from_where_it_stopped(tmp_path):
    version = newer()
    digest = hashlib.sha256(ARCHIVE).hexdigest()
    part = tmp_path / f"TALYX-Update-{version}.zip.{digest[:16]}.part"
    part.write_bytes(ARCHIVE[:1000])
    found = updates(tmp_path, server(latest(version), ranges=True))
    last = asyncio.run(downloaded(found))[-1]
    assert last["state"] == "ready"
    assert (tmp_path / f"TALYX-Update-{version}.zip").read_bytes() == ARCHIVE


def test_an_installation_result_is_surfaced_then_removed(tmp_path):
    version = newer()
    (tmp_path / "install.json").write_text(json.dumps({
        "version": version, "installer": APP_UPDATE, "code": 1,
        "error": "The update archive's app is not correctly signed",
    }), encoding="utf8")
    state = updates(tmp_path, server(None)).state
    assert state["problem"] is not None and "code 1: The update archive's app is not correctly signed" in state["problem"]
    assert not (tmp_path / "install.json").exists()


def test_the_helper_waits_verifies_swaps_and_reopens(tmp_path):
    app = tmp_path / "Applications dir" / "TALYX.app"
    update = tmp_path / "TALYX-Update-9.9.9.zip"
    text = install.macos_script(4242, update, "9.9.9", tmp_path / "install.json", app, str(tmp_path / "data dir"))
    assert "while kill -0 4242 2>/dev/null" in text
    assert "/usr/bin/codesign --verify --deep --strict" in text
    assert "CFBundleShortVersionString" in text
    assert '[ "$found" = "$VERSION" ]' in text
    assert '/bin/mv "$APP" "$backup"' in text
    assert '/bin/mv "$backup" "$APP"' in text, "the old bundle comes back when the new one cannot be moved in"
    assert "write_result 0" in text
    assert '/usr/bin/open -n "$APP" --args --data-root "$DATA_ROOT"' in text
    assert "The update archive's app is not correctly signed" in text
    assert str(app) in text and str(tmp_path / "data dir") in text


def test_a_bundle_without_an_apple_signature_is_not_quarantined_again_by_the_update(tmp_path):
    app = tmp_path / "Applications dir" / "TALYX.app"
    text = install.macos_script(4242, tmp_path / "TALYX-Update-9.9.9.zip", "9.9.9", tmp_path / "install.json", app, "")
    condition = "if /usr/bin/codesign -dvv \"$new\" 2>&1 | /usr/bin/grep -q 'Signature=adhoc'; then"
    assert condition in text, "only a bundle with no Apple-issued signature is cleared; a Developer ID one is left to Gatekeeper"
    cleared = text.index('/usr/bin/xattr -dr com.apple.quarantine "$new"')
    assert cleared < text.index('/usr/bin/codesign --verify --deep --strict "$new"'), \
        "the archive is verified before it is used, whatever its quarantine mark"
    assert cleared < text.index('/bin/mv "$new" "$APP"'), "the mark goes before the bundle is put in place"
    assert '/usr/bin/xattr -dr com.apple.quarantine "$APP"' not in text, "the installed bundle is never touched"


def test_a_path_with_a_quote_cannot_break_out_of_the_helper(tmp_path):
    update = tmp_path / "it's.zip"
    text = install.macos_script(1, update, "9.9.9", tmp_path / "install.json", tmp_path / "TALYX.app", "")
    assert shlex.quote(str(update)) in text


def packaged_app(tmp_path) -> object:
    app = tmp_path / "TALYX.app"
    (app / "Contents/MacOS").mkdir(parents=True)
    (app / "Contents/Resources").mkdir(parents=True)
    (app / "Contents/MacOS/TALYX").write_bytes(b"binary")
    (app / "Contents/Resources/launch.py").write_text("# launcher", encoding="utf8")
    return app


def test_starting_an_update_writes_a_helper_and_leaves_it_running(tmp_path, monkeypatch):
    app = packaged_app(tmp_path)
    monkeypatch.setenv("TALYX_RELEASE_LAUNCHER", str(app / "Contents/Resources/launch.py"))
    calls = []
    monkeypatch.setattr(install.subprocess, "Popen", lambda args, **kwargs: calls.append((args, kwargs)))
    folder = tmp_path / "data" / "platform" / "updates"
    folder.mkdir(parents=True)
    installer = folder / "TALYX-Update-9.9.9.zip"
    installer.write_bytes(ARCHIVE)
    install.start(installer, "9.9.9", folder)
    helper = folder / "install-macos.sh"
    assert helper.is_file() and os.access(helper, os.X_OK)
    assert str(app) in helper.read_text(encoding="utf8")
    assert str(tmp_path / "data") in helper.read_text(encoding="utf8"), "a custom data root is passed on"
    (args, kwargs), = calls
    assert args == ["/bin/sh", str(helper)] and kwargs["start_new_session"] is True


def test_starting_an_update_outside_an_app_bundle_is_refused(tmp_path, monkeypatch):
    monkeypatch.delenv("TALYX_RELEASE_LAUNCHER", raising=False)
    with pytest.raises(RuntimeError):
        install.start(tmp_path / "update.zip", "9.9.9", tmp_path)


def test_a_helper_that_cannot_start_is_reported_for_the_next_start(tmp_path, monkeypatch):
    app = packaged_app(tmp_path)
    monkeypatch.setenv("TALYX_RELEASE_LAUNCHER", str(app / "Contents/Resources/launch.py"))

    def fail(*args, **kwargs):
        raise OSError("no processes left")

    monkeypatch.setattr(install.subprocess, "Popen", fail)
    folder = tmp_path / "data" / "platform" / "updates"
    folder.mkdir(parents=True)
    install.start(folder / "update.zip", "9.9.9", folder)
    result = json.loads((folder / "install.json").read_text(encoding="utf8"))
    assert result == {"version": "9.9.9", "installer": "update.zip", "code": -1, "error": "no processes left"}
