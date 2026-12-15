"""Release helpers for .github/workflows/release-installers.yml.

Two commands, run by the release workflow on the platform that builds the installers:

- ``upload``: this platform's built assets, into the release's draft, verified by size and SHA-256 after the upload.
- ``publish``: both platforms' assets must be attached and verified; then the draft is published and every public
  download URL is probed.

The release is the one with ``--tag``; the repository and token come from ``GITHUB_REPOSITORY`` and ``GH_TOKEN``.
``scripts/release.py`` is deliberately standard-library only, so the release jobs need no project environment."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output/installer"
API = "https://api.github.com/repos/{}"
UPLOADS = "https://uploads.github.com/repos/{}"
WINDOWS = "win_amd64"
MACOS = "macosx_11_0_arm64"
FULL_WINDOWS = "TALYX-Setup-x64.exe"
UPDATE_WINDOWS = re.compile(r"TALYX-Update-x64-[0-9a-f]{16}\.exe")
DMG = "TALYX-Setup-macOS-arm64.dmg"
ZIP = "TALYX-Update-macOS-arm64.zip"
USER_AGENT = "TalyxTerminal-release-workflow"


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def platform_key(platform: str | None = None) -> str:
    """The release platform name for the machine this build runs on."""
    platform = platform or sys.platform
    if platform == "darwin":
        return MACOS
    if platform == "win32":
        return WINDOWS
    raise SystemExit(f"Unsupported release platform: {platform}")


def local_assets(platform: str, out: Path = OUT) -> list[Path]:
    """The files this platform's build contributes to the release, in upload order."""
    if platform == MACOS:
        return [out / DMG, out / ZIP]
    if platform != WINDOWS:
        raise SystemExit(f"Unsupported release platform: {platform}")
    dependencies = json.loads((out / "dependencies.json").read_text(encoding="utf8"))
    update = out / f"TALYX-Update-x64-{dependencies['fingerprint'][:16]}.exe"
    return [out / FULL_WINDOWS, update]


def expected_names() -> set[str]:
    """Every asset name the published release must carry, besides the one Windows update package."""
    return {FULL_WINDOWS, DMG, ZIP}


class GitHub:
    """The release API, with retries for a slow network and the token read from the environment."""

    def __init__(self, repository: str | None = None, token: str | None = None):
        self.repository = repository or os.environ.get("GITHUB_REPOSITORY", "")
        self.token = token or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
        if not self.repository:
            raise SystemExit("GITHUB_REPOSITORY is not set")
        if not self.token:
            raise SystemExit("GH_TOKEN is not set")
        self.headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
                        "User-Agent": USER_AGENT}

    @property
    def api(self) -> str:
        return API.format(self.repository)

    def json(self, method: str, url: str, body: dict | None = None, timeout: int = 180):
        data = json.dumps(body).encode("utf8") if isinstance(body, dict) else body
        headers = {**self.headers, **({"Content-Type": "application/json"} if isinstance(body, dict) else {})}
        for attempt in range(5):
            try:
                request = urllib.request.Request(url, data=data, headers=headers, method=method)
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    raw = response.read()
                    return json.loads(raw.decode("utf8")) if raw else None
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == 4:
                    raise
                print(f"Retry {attempt + 1} for {method} {url}: {exc}", flush=True)
                time.sleep(2 * (attempt + 1))

    def upload_asset(self, url: str, name: str, path: Path, timeout: int = 1800):
        """Send one file (streamed, not read into memory) and return the asset the API reports."""
        size = path.stat().st_size
        headers = {**self.headers, "Content-Type": "application/octet-stream", "Content-Length": str(size)}
        for attempt in range(5):
            try:
                with path.open("rb") as handle:
                    request = urllib.request.Request(url, data=handle, headers=headers, method="POST")
                    with urllib.request.urlopen(request, timeout=timeout) as response:
                        raw = response.read()
                        return json.loads(raw.decode("utf8")) if raw else None
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == 4:
                    raise
                print(f"Retry {attempt + 1} for uploading {name}: {exc}", flush=True)
                time.sleep(5 * (attempt + 1))


def _matches_remote(remote: dict, item: dict) -> bool:
    return (int(remote.get("size") or -1) == item["size"]
            and remote.get("digest") == "sha256:" + item["sha256"]
            and remote.get("state") == "uploaded")


def ensure_release(github: GitHub, tag: str) -> dict:
    """The release with this tag, made as a draft when it does not exist yet."""
    releases = github.json("GET", f"{github.api}/releases?per_page=100")
    found = next((release for release in releases if release.get("tag_name") == tag), None)
    if found:
        return found
    body = {"tag_name": tag, "name": f"TalyxTerminal {tag.removeprefix('v')}", "draft": True, "prerelease": False}
    try:
        return github.json("POST", f"{github.api}/releases", body=body)
    except urllib.error.HTTPError as exc:
        if exc.code != 422:   # 422: another job made the same draft first
            raise
        releases = github.json("GET", f"{github.api}/releases?per_page=100")
        found = next((release for release in releases if release.get("tag_name") == tag), None)
        if found:
            return found
        raise


def upload(tag: str, out: Path = OUT, github: GitHub | None = None) -> None:
    platform = platform_key()
    github = github or GitHub()
    release = ensure_release(github, tag)
    if not release.get("draft"):
        raise SystemExit(f"Release {tag} is already published; assets cannot be replaced")
    assets = github.json("GET", f"{github.api}/releases/{release['id']}/assets")
    by_name = {asset["name"]: asset for asset in assets}
    for path in local_assets(platform, out):
        if not path.is_file():
            raise SystemExit(f"Missing built release asset: {path}")
        item = {"name": path.name, "size": path.stat().st_size, "sha256": sha256_file(path)}
        existing = by_name.get(item["name"])
        if existing:
            if _matches_remote(existing, item):
                print(f"Asset already uploaded and verified: {item['name']}", flush=True)
                continue
            print(f"Removing stale draft asset: {item['name']}", flush=True)
            github.json("DELETE", f"{github.api}/releases/assets/{existing['id']}")
        url = f"{UPLOADS.format(github.repository)}/releases/{release['id']}/assets?name={urllib.parse.quote(item['name'])}"
        uploaded = github.upload_asset(url, item["name"], path)
        if not _matches_remote(uploaded, item):
            raise SystemExit(f"Uploaded asset digest mismatch for {item['name']}: {uploaded}")
        print(f"Uploaded and verified {item['name']} ({item['size']:,} bytes)", flush=True)


def _probe(url: str) -> None:
    request = urllib.request.Request(url, headers={"Range": "bytes=0-63", "User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:
        if not response.read(64):
            raise SystemExit(f"Public download probe returned an empty body for {url}")


def publish(tag: str, publish: bool = True, github: GitHub | None = None) -> None:
    github = github or GitHub()
    releases = github.json("GET", f"{github.api}/releases?per_page=100")
    release = next((found for found in releases if found.get("tag_name") == tag), None)
    if release is None:
        raise SystemExit(f"No release with tag {tag}")
    assets = github.json("GET", f"{github.api}/releases/{release['id']}/assets")
    names = {asset["name"] for asset in assets}
    expected = expected_names()
    update_packages = sorted(name for name in names if UPDATE_WINDOWS.fullmatch(name))
    missing = sorted(expected - names)
    extra = sorted(names - expected - set(update_packages))
    if missing:
        raise SystemExit(f"Release {tag} is missing assets: {', '.join(missing)}")
    if len(update_packages) != 1:
        raise SystemExit(f"Release {tag} must carry exactly one TALYX-Update-x64-<fingerprint>.exe, found {update_packages}")
    if extra:
        raise SystemExit(f"Release {tag} carries unexpected assets: {', '.join(extra)}")
    for asset in assets:
        if asset.get("state") != "uploaded" or not str(asset.get("digest") or "").startswith("sha256:"):
            raise SystemExit(f"Asset {asset['name']} is not uploaded with a digest: {asset.get('state')}")
    print(f"All {len(assets)} assets are uploaded and digested", flush=True)
    if publish and release.get("draft"):
        release = github.json("PATCH", f"{github.api}/releases/{release['id']}",
                              body={"draft": False, "make_latest": "true"})
        print(f"Published {release['html_url']}", flush=True)
    if not release.get("draft"):
        for asset in assets:
            _probe(asset["browser_download_url"])
            print(f"Public download verified: {asset['name']}", flush=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    uploader = commands.add_parser("upload", help="upload this platform's built assets to the draft release")
    uploader.add_argument("--tag", required=True)
    publisher = commands.add_parser("publish", help="verify both platforms' assets, publish, probe the public URLs")
    publisher.add_argument("--tag", required=True)
    publisher.add_argument("--publish", default="true", help="true to publish the draft, false to only verify")
    args = parser.parse_args(argv)
    if args.command == "upload":
        upload(args.tag)
    else:
        publish(args.tag, args.publish.lower() == "true")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
