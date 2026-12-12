"""macOS phase 3c: the LaunchAgent that starts TALYX at sign-in, and DesktopEffects applying that setting.

The Windows Run-key equivalent lives in tests/platform/test_desktop.py (win32 only); keep-awake's caffeinate argv is
asserted in tests/unit/test_desktop_posix.py. Every test that writes a LaunchAgent passes agents_dir=tmp_path, so the
real ~/Library/LaunchAgents is never touched.
"""

from __future__ import annotations

import logging
import plistlib
import sys
from types import SimpleNamespace

import pytest
from talyx_sdk import ContractError

from host.desktop import settings as desktop_settings
from host.desktop.settings import LoginStartup
from host.desktop_effects import DesktopEffects

launchd = pytest.mark.skipif(sys.platform != "darwin", reason="a LaunchAgent plist exists only on macOS")


@pytest.fixture
def node(monkeypatch, tmp_path):
    """A node on PATH, so command() does not depend on the machine that runs the tests."""
    executable = tmp_path / "node"
    executable.touch()
    monkeypatch.setattr(
        desktop_settings.shutil, "which", lambda name: str(executable) if name == "node" else None
    )
    monkeypatch.delenv("TALYX_RELEASE_LAUNCHER", raising=False)
    return executable


def startup_for(tmp_path, data_root=None):
    return LoginStartup(data_root if data_root is not None else tmp_path / "data",
                        agents_dir=tmp_path / "LaunchAgents")


@launchd
def test_the_source_command_runs_the_desktop_module_with_node(tmp_path, node):
    assert startup_for(tmp_path).command() == [
        sys.executable, "-B", "-X", "utf8", "-m", "host.desktop", "--start-in-tray",
        "--node", str(node.resolve()),
    ]


@launchd
def test_a_release_launcher_replaces_the_desktop_module(tmp_path, node, monkeypatch):
    launcher = tmp_path / "launch.py"
    launcher.touch()
    monkeypatch.setenv("TALYX_RELEASE_LAUNCHER", str(launcher))
    assert startup_for(tmp_path).command() == [
        sys.executable, "-B", "-X", "utf8", str(launcher), "--start-in-tray",
        "--node", str(node.resolve()),
    ]


@launchd
def test_a_bundled_release_launcher_starts_the_app_executable(tmp_path, node, monkeypatch):
    """A packaged TALYX starts through its own executable, so LaunchServices (and with it the app's identity) owns it."""
    app = tmp_path / "TALYX.app"
    launcher = app / "Contents/Resources/launch.py"
    executable = app / "Contents/MacOS/TALYX"
    launcher.parent.mkdir(parents=True)
    executable.parent.mkdir(parents=True)
    launcher.touch()
    executable.touch()
    monkeypatch.setenv("TALYX_RELEASE_LAUNCHER", str(launcher))
    assert startup_for(tmp_path).command() == [str(executable.resolve()), "--start-in-tray"]


@launchd
def test_a_bundled_login_item_keeps_an_isolated_data_root(tmp_path, node, monkeypatch):
    app = tmp_path / "TALYX.app"
    launcher = app / "Contents/Resources/launch.py"
    (app / "Contents/MacOS").mkdir(parents=True)
    launcher.parent.mkdir(parents=True)
    launcher.touch()
    (app / "Contents/MacOS/TALYX").touch()
    monkeypatch.setenv("TALYX_RELEASE_LAUNCHER", str(launcher))
    startup = startup_for(tmp_path)
    startup.configure(True)
    plist = startup.read()
    assert plist["ProgramArguments"] == [str((app / "Contents/MacOS/TALYX").resolve()), "--start-in-tray"]
    assert plist["EnvironmentVariables"] == {"TALYX_DATA_DIR": str(startup.data_root)}


@launchd
def test_an_unavailable_node_makes_the_command_unavailable(tmp_path, monkeypatch):
    monkeypatch.delenv("TALYX_RELEASE_LAUNCHER", raising=False)
    monkeypatch.setattr(desktop_settings.shutil, "which", lambda name: None)
    with pytest.raises(ContractError) as error:
        startup_for(tmp_path).command()
    assert error.value.code == "unavailable"


@launchd
def test_configuring_on_writes_the_launchagent_plist(tmp_path, node):
    startup = startup_for(tmp_path)
    assert startup.read() is None
    startup.configure(True)

    path = tmp_path / "LaunchAgents" / f"{startup.label}.plist"
    assert path.is_file()
    assert path.stem == startup.label
    assert startup.label.startswith("com.talyx.desktop.")
    plist = plistlib.loads(path.read_bytes())
    assert startup.read() == plist
    assert plist["Label"] == startup.label
    assert plist["RunAtLoad"] is True
    assert plist["ProgramArguments"] == startup.command()


@launchd
def test_the_plist_matches_launchds_contract(tmp_path, node):
    startup = startup_for(tmp_path)
    startup.configure(True)
    plist = startup.read()
    arguments = plist["ProgramArguments"]
    assert arguments[4:7] == ["-m", "host.desktop", "--start-in-tray"]
    assert arguments[-2:] == ["--node", str(node.resolve())]
    assert plist["WorkingDirectory"] == str(desktop_settings.ROOT)
    assert plist["StandardOutPath"] == str(startup.data_root / "desktop.log")
    assert plist["StandardErrorPath"] == str(startup.data_root / "desktop.log")
    assert plist["EnvironmentVariables"] == {"TALYX_DATA_DIR": str(startup.data_root)}
    assert startup.data_root == (tmp_path / "data").resolve()


@launchd
def test_the_default_data_root_needs_no_environment_override(tmp_path, node):
    startup = startup_for(tmp_path, desktop_settings.ROOT / "data/store")
    startup.configure(True)
    plist = startup.read()
    assert "EnvironmentVariables" not in plist
    assert plist["StandardOutPath"] == str(startup.data_root / "desktop.log")


@launchd
def test_configuring_off_removes_the_plist_and_is_idempotent(tmp_path, node):
    startup = startup_for(tmp_path)
    startup.configure(False)   # nothing to remove yet
    assert not startup.path.exists()
    startup.configure(True)
    assert startup.path.is_file()
    startup.configure(False)
    assert startup.read() is None
    assert not startup.path.exists()
    startup.configure(False)
    assert list((tmp_path / "LaunchAgents").iterdir()) == []


@launchd
def test_configuring_leaves_no_temporary_file_behind(tmp_path, node):
    startup = startup_for(tmp_path)
    startup.configure(True)
    assert [entry.name for entry in (tmp_path / "LaunchAgents").iterdir()] == [f"{startup.label}.plist"]


class _FakeSettings:
    def __init__(self, launch_on_login):
        self.launch_on_login = launch_on_login

    def read(self, module, workspace, keys):
        return {"values": {"launchOnLogin": {"value": self.launch_on_login}}}


class _FakePowerRequest:
    def __init__(self):
        self.requested = False


def _effects(monkeypatch, tmp_path, launch_on_login):
    class _FakeLoginStartup:
        instances = []

        def __init__(self, data_dir):
            self.data_dir = data_dir
            self.calls = []
            _FakeLoginStartup.instances.append(self)

        def configure(self, enabled):
            self.calls.append(enabled)

    monkeypatch.setattr("host.desktop.settings.LoginStartup", _FakeLoginStartup)
    monkeypatch.setattr("host.desktop.settings.PowerRequest", _FakePowerRequest)
    effects = DesktopEffects(SimpleNamespace(settings=_FakeSettings(launch_on_login)), tmp_path)
    return effects, _FakeLoginStartup.instances[-1]


def test_desktop_effects_applies_the_sign_in_setting(monkeypatch, tmp_path):
    effects, startup = _effects(monkeypatch, tmp_path, True)
    effects._apply_startup()
    assert startup.calls == [True]
    assert startup.data_dir == tmp_path


def test_desktop_effects_logs_a_platform_that_refuses(monkeypatch, tmp_path, caplog):
    class _RefusingLoginStartup:
        def __init__(self, data_dir):
            self.data_dir = data_dir

        def configure(self, enabled):
            raise OSError("Starting TALYX at sign-in is not supported on this platform")

    monkeypatch.setattr("host.desktop.settings.LoginStartup", _RefusingLoginStartup)
    monkeypatch.setattr("host.desktop.settings.PowerRequest", _FakePowerRequest)
    effects = DesktopEffects(SimpleNamespace(settings=_FakeSettings(False)), tmp_path)
    with caplog.at_level(logging.ERROR, logger="talyx.desktop"):
        effects._apply_startup()
    assert any("sign-in startup" in record.message for record in caplog.records)
