"""The desktop shell's POSIX plumbing: single-instance locks, the wake-up socket, and keep-awake.

The Windows equivalents are covered by tests/unit/platform/test_desktop_lifecycle.py (gated to win32).
"""

from __future__ import annotations

import asyncio
import os
import sys
import threading

import pytest

from host.desktop import cocoa, tray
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
            assert started[0][0] == ["caffeinate", "-i", "-w", str(os.getpid())]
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


@pytest.mark.skipif(sys.platform != "darwin", reason="the Cocoa shell is macOS-only")
def test_adapter_script_tells_the_interface_the_shells_platform():
    from host.desktop.app import _adapter_script

    script = _adapter_script()
    first_line, rest = script.split("\n", 1)
    assert first_line == "document.documentElement.dataset.desktopPlatform = \"darwin\";"
    assert "window.talyxDesktop = Object.freeze" in rest
    assert 'nativeTitleBar: platform === "darwin"' in rest


def test_the_menu_bar_icon_is_a_square_png():
    from io import BytesIO

    from PIL import Image

    from host.desktop.frame import ICON

    png = cocoa.icon_png(ICON, 32)
    with Image.open(BytesIO(png)) as image:
        assert image.format == "PNG"
        assert image.size == (32, 32)
        assert image.mode == "RGBA"


def test_the_dock_icon_follows_the_macos_icon_grid():
    """The Dock gets a rounded 824-of-1024 tile with a transparent margin, not the square Windows .ico."""
    from PIL import Image

    assert cocoa.APP_ICON.is_file(), "run scripts/build_app_icon.py to regenerate the Dock image"
    with Image.open(cocoa.APP_ICON) as image:
        assert image.format == "PNG"
        assert image.size == (1024, 1024)
        assert image.mode == "RGBA"
        alpha = image.getchannel("A")
        assert [alpha.getpixel(corner) for corner in ((0, 0), (1023, 0), (0, 1023), (1023, 1023))] == [0, 0, 0, 0]
        assert alpha.getpixel((512, 512)) == 255
        assert alpha.point(lambda value: 255 if value > 250 else 0).getbbox() == (100, 100, 924, 924)


@pytest.mark.skipif(sys.platform != "darwin", reason="AppKit is macOS-only")
def test_the_dock_icon_loads_as_an_nsimage():
    from AppKit import NSImage

    image = NSImage.alloc().initByReferencingFile_(str(cocoa.APP_ICON))
    assert image is not None
    assert tuple(image.size()) == (1024.0, 1024.0)


@pytest.mark.skipif(sys.platform != "darwin", reason="AppKit is macOS-only")
def test_call_on_main_runs_inline_on_the_main_thread():
    assert threading.current_thread() is threading.main_thread()
    assert cocoa.call_on_main(lambda: 42) == 42

    def boom():
        raise ValueError("boom")

    with pytest.raises(ValueError, match="boom"):
        cocoa.call_on_main(boom)


@pytest.mark.skipif(sys.platform != "darwin", reason="AppKit is macOS-only")
def test_the_menu_bar_item_needs_the_main_thread():
    item = tray.Tray("unused", "TALYX", open_label="Open", quit_label="Quit",
                     on_open=lambda: None, on_quit=lambda: None)
    item.stop()   # nothing was created: no-op
    outcome: dict = {}

    def attempt():
        try:
            item.start()
        except BaseException as exc:
            outcome["error"] = exc

    worker = threading.Thread(target=attempt)
    worker.start()
    worker.join(10)
    assert not worker.is_alive()
    assert isinstance(outcome.get("error"), RuntimeError)
    assert "main thread" in str(outcome["error"])
    assert item.item is None


@pytest.mark.skipif(sys.platform != "darwin", reason="WebKit is macOS-only")
def test_find_webview_without_a_view_is_none():
    assert cocoa.find_webview(None) is None
