"""The macOS bundle build pieces: Info.plist, icon set, the launcher, the portable console-script shims, Mach-O
detection and signing candidates, and the pinned uv wheel (installer/macos.py). The heavy staging and codesign runs
are exercised by the build itself (output/evidence), not by the unit suite."""

from __future__ import annotations

import plistlib
from pathlib import Path

import pytest

from installer import macos


def test_the_info_plist_names_the_app_its_executable_and_the_macos_floor():
    info = plistlib.loads(macos.info_plist("1.2.3"))
    assert info["CFBundleIdentifier"] == "com.talyx.terminal"
    assert info["CFBundleExecutable"] == "TALYX"
    assert info["CFBundleIconFile"] == "AppIcon"
    assert info["CFBundlePackageType"] == "APPL"
    assert info["CFBundleShortVersionString"] == "1.2.3" and info["CFBundleVersion"] == "1.2.3"
    assert info["LSMinimumSystemVersion"] == "12.0"
    assert info["LSUIElement"] is False, "TALYX keeps its Dock icon"
    assert info["NSHighResolutionCapable"] is True
    assert info["NSAppTransportSecurity"]["NSAllowsLocalNetworking"] is True


def test_the_iconset_has_every_size_iconutil_expects():
    sizes = macos.icon_sizes()
    assert (16, 1) in sizes and (16, 2) in sizes and (512, 1) in sizes and (512, 2) in sizes
    assert {points for points, _scale in sizes} == {16, 32, 128, 256, 512}
    assert len(sizes) == 10


def test_the_launcher_runs_the_interpreter_beside_it_on_the_programs_launcher():
    source = macos.launcher_source()
    assert "Contents/MacOS" not in source   # it builds ../Resources from its own directory instead
    assert '"%s/../Resources"' in source and '"%s/python"' in source
    assert "launch.py" in source
    assert "execv(python, args)" in source
    assert '"-B"' in source and '"utf8"' in source


def test_a_console_script_becomes_a_portable_shim():
    text = "#!/Users/build/app/.venv/bin/python\nimport sys\nprint(sys.argv)\n"
    shim = macos.portable_shim(text)
    assert shim is not None
    assert shim.startswith("#!/bin/sh\n")
    assert '"$(dirname "$0")/python"' in shim
    assert "print(sys.argv)" in shim
    assert not shim.startswith("#!/Users")


def test_a_script_that_is_not_a_python_console_script_is_left_alone():
    assert macos.portable_shim("#!/bin/sh\necho hi\n") is None
    assert macos.portable_shim("no shebang\n") is None
    assert macos.portable_shim("#!/usr/bin/env perl\nprint 1;\n") is None


def test_mach_o_magic_is_recognised_including_fat_binaries(tmp_path):
    thin = tmp_path / "thin"
    thin.write_bytes(b"\xcf\xfa\xed\xfe" + b"\0" * 12)
    fat = tmp_path / "fat"
    fat.write_bytes(b"\xca\xfe\xba\xbe" + b"\0" * 12)
    text = tmp_path / "text"
    text.write_text("hello")
    assert macos.macho(thin) and macos.macho(fat)
    assert not macos.macho(text) and not macos.macho(tmp_path / "missing")


def test_signing_candidates_are_mach_o_images_and_executable_scripts(tmp_path):
    app = tmp_path / "TALYX.app"
    macos_dir = app / "Contents/MacOS"
    bin_dir = app / "Contents/Resources/bin"
    macos_dir.mkdir(parents=True)
    bin_dir.mkdir(parents=True)
    (macos_dir / "TALYX").write_bytes(b"\xcf\xfa\xed\xfe" + b"\0" * 12)
    (bin_dir / "python").write_bytes(b"\xcf\xfa\xed\xfe" + b"\0" * 12)
    script = bin_dir / "uv"
    script.write_text("#!/bin/sh\nexec python \"$@\"\n")
    script.chmod(0o755)
    (bin_dir / "notes.txt").write_text("not code")
    found = {path.relative_to(app).as_posix() for path in macos.signables(app)}
    assert found == {"Contents/MacOS/TALYX", "Contents/Resources/bin/python", "Contents/Resources/bin/uv"}


def test_the_pinned_uv_wheel_and_output_names_are_what_the_builder_uses():
    assert macos.UV_WHEEL.endswith("/uv-0.12.21-py3-none-macosx_11_0_arm64.whl")
    assert len(macos.UV_SHA256) == 64 and macos.UV_SHA256.islower()
    assert macos.UPDATE_ZIP == "TALYX-Update-macOS-arm64.zip"
    assert macos.INSTALLER == "TALYX-Setup-macOS-arm64.dmg"
    assert macos.APP == "TALYX.app" and macos.BUNDLE_ID == "com.talyx.terminal"


def test_the_version_is_the_projects_version():
    import tomllib

    project = tomllib.loads((Path(macos.ROOT) / "pyproject.toml").read_text(encoding="utf8"))
    assert macos.version() == project["project"]["version"]


def test_a_pre_downloaded_uv_wheel_is_checked_against_its_pin(tmp_path, monkeypatch):
    wheel = tmp_path / "uv-0.12.21-py3-none-macosx_11_0_arm64.whl"
    wheel.write_bytes(b"not the wheel")
    monkeypatch.setenv("TALYX_UV_WHEEL", str(wheel))
    with pytest.raises(SystemExit):
        macos.uv_wheel(tmp_path)


def test_the_default_uv_wheel_is_downloaded_under_its_pinned_basename(tmp_path, monkeypatch):
    monkeypatch.delenv("TALYX_UV_WHEEL", raising=False)
    downloaded: list[tuple[str, Path]] = []

    def fake_download(url: str, destination: Path) -> None:
        downloaded.append((url, Path(destination)))
        Path(destination).write_bytes(b"wheel")

    monkeypatch.setattr(macos, "urllib_download", fake_download)
    monkeypatch.setattr(macos, "sha256", lambda path: macos.UV_SHA256)

    path = macos.uv_wheel(tmp_path)

    expected = tmp_path / "uv-0.12.21-py3-none-macosx_11_0_arm64.whl"
    assert path == expected
    assert path.name != "uv.whl"
    assert downloaded == [(macos.UV_WHEEL, expected)]


def test_notarizing_without_a_developer_identity_is_refused(tmp_path):
    with pytest.raises(SystemExit):
        macos.main(["--out", str(tmp_path), "--notarize"])
