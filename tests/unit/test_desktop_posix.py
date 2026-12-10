"""The desktop shell's POSIX plumbing: single-instance locks, the wake-up socket, and keep-awake.

The Windows equivalents are covered by tests/unit/platform/test_desktop_lifecycle.py (gated to win32).
"""

from __future__ import annotations

import asyncio
import os
import sys
import threading

import pytest

from host.desktop import settings as desktop_settings
from host.desktop.instance import (
    DesktopActivation,
    DesktopInstance,
    HostAlreadyRunning,
    HostInstance,
)

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX desktop paths")


def test_one_host_per_data_root(tmp_path):
    first = HostInstance(tmp_path)
    first.acquire({"port": 8101, "uiUrl": "http://127.0.0.1:8101/", "desktopToken": "token"})
    try:
        assert HostInstance.running(tmp_path)["desktopToken"] == "token"
        with pytest.raises(HostAlreadyRunning):
            HostInstance(tmp_path).acquire({"port": 8102, "uiUrl": "http://127.0.0.1:8102/"})
    finally:
        first.close()
    assert HostInstance.running(tmp_path) is None
    assert not (tmp_path / "host" / "instance.json").exists()


def test_host_instance_can_be_taken_again_after_close(tmp_path):
    first = HostInstance(tmp_path)
    first.acquire({"port": 8101, "uiUrl": "http://127.0.0.1:8101/"})
    first.close()
    second = HostInstance(tmp_path)
    second.acquire({"port": 8101, "uiUrl": "http://127.0.0.1:8101/"})
    try:
        assert HostInstance.running(tmp_path)["port"] == 8101
    finally:
        second.close()


def test_one_desktop_per_data_root(tmp_path):
    first = DesktopInstance(tmp_path)
    assert first.acquire() is True
    try:
        assert DesktopInstance(tmp_path).acquire() is False
    finally:
        first.close()
    second = DesktopInstance(tmp_path)
    assert second.acquire() is True
    second.close()


def test_a_second_launch_wakes_the_running_desktop(tmp_path):
    woken = threading.Event()
    activation = DesktopActivation(tmp_path, woken.set)
    try:
        assert DesktopActivation.exists(tmp_path) is True
        assert DesktopActivation.activate(tmp_path) is True
        assert woken.wait(3), "the running desktop was not woken"
    finally:
        activation.close()
    assert DesktopActivation.exists(tmp_path) is False
    assert DesktopActivation.activate(tmp_path) is False


def test_a_data_root_without_a_desktop_does_not_wake(tmp_path):
    assert DesktopActivation.exists(tmp_path) is False
    assert DesktopActivation.activate(tmp_path) is False


def test_the_wake_up_socket_disappears_when_its_process_dies(tmp_path):
    activation = DesktopActivation(tmp_path, lambda: None)
    path = activation.path
    assert path.exists()
    activation.close()
    assert not path.exists()


def test_keep_awake_starts_and_stops_caffeinate(monkeypatch):
    started = []

    class _Caffeinate:
        def __init__(self, args, **kwargs):
            started.append((args, kwargs))
            self.terminated = False

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(desktop_settings.subprocess, "Popen", _Caffeinate)

    async def scenario():
        power = desktop_settings.PowerRequest()
        try:
            await power.set(True)
            assert started[0][0] == ["caffeinate", "-dimsu", "-w", str(os.getpid())]
            assert started[0][1]["stdout"] is desktop_settings.subprocess.DEVNULL
            await power.set(False)
            assert power.process is None
        finally:
            await power.close()

    asyncio.run(scenario())


def test_the_desktop_package_imports_without_win32():
    import host.desktop
    import host.desktop.app
    from host.desktop.frame import Frame

    assert host.desktop.app.Desktop is host.desktop.app.Desktop
    with pytest.raises(RuntimeError, match="Windows-only"):
        Frame(0, (960, 600))
