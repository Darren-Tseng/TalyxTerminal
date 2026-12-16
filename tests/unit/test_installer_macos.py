"""The macOS bundle build pieces: Info.plist, icon set, the launcher, the portable console-script shims, Mach-O
detection and signing candidates, the embedded libomp runtime (source lookup, Frameworks copy, relink commands
and their ordering before signing), and the pinned uv wheel (installer/macos.py). The heavy staging and codesign
runs are exercised by the build itself (output/evidence), not by the unit suite."""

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


def _fake_macho(path: Path, *strings: bytes) -> Path:
    """A Mach-O-looking file (magic plus the given NUL-separated strings) for the selection tests."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\xcf\xfa\xed\xfe" + b"\0" * 8 + b"\0".join(strings) + b"\0" * 8)
    return path


def test_libomp_source_prefers_the_explicit_talyx_libomp_override(tmp_path, monkeypatch):
    chosen = tmp_path / "custom/libomp.dylib"
    chosen.parent.mkdir()
    chosen.write_bytes(b"custom libomp")
    keg = tmp_path / "opt/homebrew/opt/libomp/lib/libomp.dylib"
    keg.parent.mkdir(parents=True)
    keg.write_bytes(b"homebrew libomp")
    monkeypatch.delenv("TALYX_LIBOMP", raising=False)
    assert macos.libomp_source(environ={"TALYX_LIBOMP": str(chosen)}, candidates=[keg]) == chosen


def test_libomp_source_refuses_a_talyx_libomp_that_does_not_exist(tmp_path, monkeypatch):
    keg = tmp_path / "opt/homebrew/opt/libomp/lib/libomp.dylib"
    keg.parent.mkdir(parents=True)
    keg.write_bytes(b"homebrew libomp")
    missing = tmp_path / "missing/libomp.dylib"
    monkeypatch.setenv("TALYX_LIBOMP", str(missing))
    with pytest.raises(SystemExit) as caught:
        macos.libomp_source(candidates=[keg])  # an explicit override is honoured or refused, never skipped
    message = str(caught.value)
    assert "TALYX_LIBOMP" in message and str(missing) in message


def test_libomp_source_checks_the_homebrew_kegs_and_takes_the_first_present(tmp_path, monkeypatch):
    assert [path.as_posix() for path in macos.LIBOMP_SOURCE_CANDIDATES] == [
        "/opt/homebrew/opt/libomp/lib/libomp.dylib",
        "/usr/local/opt/libomp/lib/libomp.dylib",
    ]
    monkeypatch.delenv("TALYX_LIBOMP", raising=False)
    apple_silicon = tmp_path / "opt/homebrew/opt/libomp/lib/libomp.dylib"
    intel = tmp_path / "usr/local/opt/libomp/lib/libomp.dylib"
    intel.parent.mkdir(parents=True)
    intel.write_bytes(b"homebrew libomp")
    monkeypatch.setattr(macos, "LIBOMP_SOURCE_CANDIDATES", (apple_silicon, intel))
    assert macos.libomp_source() == intel


def test_libomp_source_finds_a_custom_keg_through_brew_prefix(tmp_path, monkeypatch):
    monkeypatch.delenv("TALYX_LIBOMP", raising=False)
    monkeypatch.setattr(macos, "LIBOMP_SOURCE_CANDIDATES", (tmp_path / "absent/libomp.dylib",))
    prefix = tmp_path / "opt/custom-homebrew/opt/libomp"
    keg = prefix / "lib/libomp.dylib"
    keg.parent.mkdir(parents=True)
    keg.write_bytes(b"homebrew libomp")
    monkeypatch.setattr(macos.shutil, "which", lambda name: "/opt/custom/bin/brew" if name == "brew" else None)
    calls = []

    def fake_output(*args, **kwargs):
        calls.append(args)
        return str(prefix) + "\n"

    monkeypatch.setattr(macos, "output", fake_output)
    assert macos.libomp_source() == keg
    assert calls == [("/opt/custom/bin/brew", "--prefix", "libomp")]


def test_libomp_source_without_any_runtime_points_at_brew_install_libomp(tmp_path, monkeypatch):
    monkeypatch.delenv("TALYX_LIBOMP", raising=False)
    monkeypatch.setattr(macos, "LIBOMP_SOURCE_CANDIDATES", (tmp_path / "no/libomp.dylib",))
    monkeypatch.setattr(macos.shutil, "which", lambda name: None)
    with pytest.raises(SystemExit) as caught:
        macos.libomp_source()
    message = str(caught.value)
    assert "brew install libomp" in message
    assert "TALYX_LIBOMP" in message


def test_libomp_command_changes_each_reference_to_the_embedded_install_name(tmp_path):
    image = tmp_path / "lib_lightgbm.dylib"
    embedded = "@executable_path/../Frameworks/libomp.dylib"
    assert macos.LIBOMP_INSTALL_NAME == embedded
    assert macos.libomp_command(image, ["@rpath/libomp.dylib"]) == [
        "install_name_tool", "-change", "@rpath/libomp.dylib", embedded, str(image),
    ]
    assert macos.libomp_command(image, ["@rpath/libomp.dylib", "/opt/homebrew/opt/libomp/lib/libomp.dylib"]) == [
        "install_name_tool",
        "-change", "@rpath/libomp.dylib", embedded,
        "-change", "/opt/homebrew/opt/libomp/lib/libomp.dylib", embedded,
        str(image),
    ]


def test_bundle_libomp_embeds_libomp_and_signables_see_it(tmp_path, monkeypatch):
    app = tmp_path / "TALYX.app"
    app.mkdir()
    source = tmp_path / "cellar/libomp.dylib"
    source.parent.mkdir()
    source.write_bytes(b"\xcf\xfa\xed\xfe" + b"homebrew libomp runtime")
    calls = []
    monkeypatch.setattr(macos, "run", lambda *args, **kwargs: calls.append(args))

    assert macos.bundle_libomp(app, source) == []

    embedded = app / "Contents/Frameworks/libomp.dylib"
    assert embedded.read_bytes() == source.read_bytes()
    assert {path.relative_to(app).as_posix() for path in macos.signables(app)} == {
        "Contents/Frameworks/libomp.dylib",
    }
    assert calls == []


def test_bundle_libomp_relinks_only_macho_images_that_name_libomp(tmp_path, monkeypatch):
    app = tmp_path / "TALYX.app"
    packages = app / "Contents/lib/python3.13/site-packages"
    lightgbm = _fake_macho(packages / "lightgbm/lib/lib_lightgbm.dylib", b"@rpath/libomp.dylib")
    xgboost = _fake_macho(packages / "xgboost/lib/libxgboost.dylib", b"@rpath/libomp.dylib",
                          b"/opt/homebrew/opt/libomp/lib/libomp.dylib")
    intel = _fake_macho(packages / "other/lib_intel.dylib", b"/usr/local/opt/libomp/lib/libomp.dylib")
    _fake_macho(packages / "other/lib_clean.dylib", b"@rpath/libfoo.dylib")
    # An LC_RPATH directory string is not a dependency and must not be rewritten.
    _fake_macho(packages / "other/lib_rpath_dir.dylib", b"/opt/homebrew/opt/libomp/lib")
    script = packages / "other/notes.py"
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text("links @rpath/libomp.dylib\n", encoding="utf8")
    # The embedded dylib carries its own Homebrew id; the copy itself must not be relinked.
    source = _fake_macho(tmp_path / "cellar/libomp.dylib", b"/opt/homebrew/opt/libomp/lib/libomp.dylib", b"runtime")
    calls = []
    monkeypatch.setattr(macos, "run", lambda *args, **kwargs: calls.append(args))

    relinked = macos.bundle_libomp(app, source)

    embedded = app / "Contents/Frameworks/libomp.dylib"
    assert embedded.read_bytes() == source.read_bytes()
    assert set(relinked) == {lightgbm, xgboost, intel}
    assert embedded not in relinked
    assert "Contents/Frameworks/libomp.dylib" in {
        path.relative_to(app).as_posix() for path in macos.signables(app)
    }

    embedded_name = "@executable_path/../Frameworks/libomp.dylib"
    changes = {}
    for call in calls:
        if call[0] != "install_name_tool":
            continue
        args = list(call[1:])
        image = Path(args[-1])
        assert (len(args) - 1) % 3 == 0, f"unexpected install_name_tool arguments: {call}"
        changes[image] = {}
        for index in range(0, len(args) - 1, 3):
            assert args[index] == "-change"
            assert args[index + 2] == embedded_name
            changes[image][args[index + 1]] = args[index + 2]
    assert changes == {
        lightgbm: {"@rpath/libomp.dylib": embedded_name},
        xgboost: {"@rpath/libomp.dylib": embedded_name, "/opt/homebrew/opt/libomp/lib/libomp.dylib": embedded_name},
        intel: {"/usr/local/opt/libomp/lib/libomp.dylib": embedded_name},
    }

    # install_name_tool breaks the wheels' signatures, so each relinked image is re-signed ad hoc right after.
    codesigns = [call for call in calls if call[0] == "codesign"]
    assert {Path(call[-1]) for call in codesigns} == {lightgbm, xgboost, intel}
    assert all(call[:4] == ("codesign", "--force", "--sign", "-") for call in codesigns)
    for image in (lightgbm, xgboost, intel):
        relink_at = next(index for index, call in enumerate(calls)
                         if call[0] == "install_name_tool" and call[-1] == str(image))
        ad_hoc_at = next(index for index, call in enumerate(calls)
                         if call[0] == "codesign" and call[-1] == str(image))
        assert relink_at < ad_hoc_at


def test_assemble_embeds_libomp_after_packages_and_before_launcher_icon_and_plist(tmp_path, monkeypatch):
    payload = tmp_path / "payload"
    (payload / "python").mkdir(parents=True)
    (payload / ".venv").mkdir()
    (payload / "host").mkdir()
    bundle = tmp_path / "TALYX.app"
    work = tmp_path / "work"
    work.mkdir()
    source = tmp_path / "libomp.dylib"
    events = []

    monkeypatch.setattr(macos, "copy_python", lambda *args: events.append("copy_python"))
    monkeypatch.setattr(macos, "move_packages", lambda *args: events.append("move_packages"))

    def fake_source():
        events.append("libomp_source")
        return source

    def fake_bundle_libomp(bundle_arg, source_arg):
        events.append(("bundle_libomp", bundle_arg, source_arg))
        return []

    monkeypatch.setattr(macos, "libomp_source", fake_source)
    monkeypatch.setattr(macos, "bundle_libomp", fake_bundle_libomp)
    monkeypatch.setattr(macos, "compile_launcher", lambda *args: events.append("compile_launcher"))
    monkeypatch.setattr(macos, "write_icns", lambda *args: events.append("write_icns"))
    monkeypatch.setattr(macos, "info_plist", lambda build_version: (events.append("info_plist"), b"<plist/>")[1])

    macos.assemble(payload, bundle, work)

    assert [event if isinstance(event, str) else event[0] for event in events] == [
        "copy_python", "move_packages", "libomp_source", "bundle_libomp",
        "compile_launcher", "write_icns", "info_plist",
    ]
    assert events[3] == ("bundle_libomp", bundle, source)
    assert (bundle / "Contents/Info.plist").read_bytes() == b"<plist/>"
    assert (bundle / "Contents/PkgInfo").read_text(encoding="ascii") == "APPL????"
    assert (bundle / "Contents/Resources/host").is_dir()


def test_build_signs_after_assemble_so_the_relinked_images_are_resigned(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    out = tmp_path / "out"
    out.mkdir()
    payload = tmp_path / "payload"
    payload.mkdir()
    events = []

    def fake_stage(stage_work, *, web=True):
        events.append("stage")
        return payload

    def fake_assemble(stage_payload, bundle, stage_work):
        events.append("assemble")
        (bundle / "Contents").mkdir()

    def fake_sign(bundle, identity, sign_work, *, timestamp=True):
        events.append(("sign", identity, timestamp))

    def fake_archive(bundle, destination):
        events.append("archive")
        destination.write_bytes(b"update")

    def fake_disk_image(bundle, destination, stage_work):
        events.append("disk_image")
        destination.write_bytes(b"dmg")

    monkeypatch.setattr(macos, "stage", fake_stage)
    monkeypatch.setattr(macos, "assemble", fake_assemble)
    monkeypatch.setattr(macos, "sign", fake_sign)
    monkeypatch.setattr(macos, "archive", fake_archive)
    monkeypatch.setattr(macos, "disk_image", fake_disk_image)

    written = macos.build(work, out, identity="-")

    assert events == ["stage", "assemble", ("sign", "-", False), "archive", "disk_image"]
    assert written["signed"] == "-"
    assert (out / macos.UPDATE_ZIP).read_bytes() == b"update"
    assert (out / macos.INSTALLER).read_bytes() == b"dmg"
    assert (out / macos.APP / "Contents").is_dir()
