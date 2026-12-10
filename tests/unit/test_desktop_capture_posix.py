"""The desktop panel capture's platform dispatch and WKWebView plumbing, without a real GUI.

The WebView2 branch is covered by tests/unit/platform/test_desktop_lifecycle.py (gated to win32). These tests prove
that panel_png picks the backend at call time, both backends measure the panel through the same shared script and
validator, and the Cocoa webview lookup works through pywebview's registry and the native view hierarchy. Importing
the module must not import AppKit.
"""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from host.desktop import capture as desktop_capture

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_importing_capture_does_not_import_appkit():
    """The module is imported on Windows too, so all AppKit/pyobjc imports stay inside the cocoa backend."""
    code = (
        "import sys\n"
        "import host.desktop.capture\n"
        "assert 'AppKit' not in sys.modules, 'AppKit was imported at module import time'\n"
        "assert 'WebKit' not in sys.modules, 'WebKit was imported at module import time'\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=REPO_ROOT, capture_output=True, text=True, timeout=120
    )
    assert result.returncode == 0, result.stderr


def test_impl_defaults_to_the_host_platform():
    assert desktop_capture._impl() == sys.platform
    assert desktop_capture._impl("darwin") == "darwin"
    assert desktop_capture._impl("win32") == "win32"


def test_panel_png_dispatches_to_cocoa_on_darwin(monkeypatch):
    calls = []

    def cocoa(state, workspace, panel):
        calls.append(("cocoa", state, workspace, panel))
        return b"cocoa-png"

    monkeypatch.setattr(desktop_capture, "_impl", lambda platform=None: "darwin")
    monkeypatch.setattr(desktop_capture, "_panel_png_cocoa", cocoa)
    monkeypatch.setattr(
        desktop_capture, "_panel_png_win32", lambda *_args: pytest.fail("win32 backend used on darwin")
    )
    state = object()
    assert desktop_capture.panel_png(state, "workspace-1", "chart") == b"cocoa-png"
    assert calls == [("cocoa", state, "workspace-1", "chart")]


def test_panel_png_dispatches_to_win32_on_windows(monkeypatch):
    calls = []

    def win32(state, workspace, panel):
        calls.append(("win32", state, workspace, panel))
        return b"win32-png"

    monkeypatch.setattr(desktop_capture, "_impl", lambda platform=None: "win32")
    monkeypatch.setattr(desktop_capture, "_panel_png_win32", win32)
    monkeypatch.setattr(
        desktop_capture, "_panel_png_cocoa", lambda *_args: pytest.fail("cocoa backend used on win32")
    )
    state = object()
    assert desktop_capture.panel_png(state, "workspace-1", "chart") == b"win32-png"
    assert calls == [("win32", state, "workspace-1", "chart")]


def test_panel_png_rejects_unsupported_platforms(monkeypatch):
    monkeypatch.setattr(desktop_capture, "_impl", lambda platform=None: "linux")
    monkeypatch.setattr(desktop_capture, "_panel_png_cocoa", lambda *_args: pytest.fail("cocoa used on linux"))
    monkeypatch.setattr(desktop_capture, "_panel_png_win32", lambda *_args: pytest.fail("win32 used on linux"))
    with pytest.raises(desktop_capture.PanelNotCapturable, match="not supported"):
        desktop_capture.panel_png(object(), "workspace-1", "chart")


def test_panel_rect_script_is_the_shared_template_with_the_json_target():
    script = desktop_capture._panel_rect_script("workspace-1", "chart")
    target = json.dumps(["workspace-1", "chart", desktop_capture.CAPTURE_BOUNDARY_TOLERANCE])
    assert script.startswith(desktop_capture._PANEL_RECT_SCRIPT)
    assert script == desktop_capture._PANEL_RECT_SCRIPT + target + ")"


def test_measure_panel_rect_returns_the_measured_rect():
    rect = [1280.0, 800.0, 40.0, 48.0, 640.0, 600.0]
    seen = []
    state = SimpleNamespace(js=lambda script: seen.append(script) or rect)
    assert desktop_capture._measure_panel_rect(state, "workspace-1", "chart") is rect
    assert seen == [desktop_capture._panel_rect_script("workspace-1", "chart")]


@pytest.mark.parametrize("measured", [None, [], 0, False])
def test_measure_panel_rect_rejects_an_unmeasurable_panel(measured):
    state = SimpleNamespace(js=lambda script: measured)
    with pytest.raises(desktop_capture.PanelNotCapturable) as caught:
        desktop_capture._measure_panel_rect(state, "workspace-1", "chart")
    assert str(caught.value) == "Open the panel in the workspace window to capture it"


def test_panel_png_cocoa_reports_a_missing_webview(monkeypatch):
    monkeypatch.setattr(desktop_capture, "_cocoa_webview", lambda state: None)
    with pytest.raises(desktop_capture.PanelNotCapturable) as caught:
        desktop_capture._panel_png_cocoa(SimpleNamespace(), "workspace-1", "chart")
    assert str(caught.value) == desktop_capture._PANEL_NOT_VISIBLE


def test_panel_png_cocoa_measures_before_snapshotting(monkeypatch):
    monkeypatch.setattr(desktop_capture, "_cocoa_webview", lambda state: object())

    def measure(state, workspace, panel):
        raise desktop_capture.PanelNotCapturable("measured-first")

    monkeypatch.setattr(desktop_capture, "_measure_panel_rect", measure)
    monkeypatch.setattr(
        desktop_capture, "_snapshot_png", lambda view: pytest.fail("snapshot taken before measurement")
    )
    with pytest.raises(desktop_capture.PanelNotCapturable, match="measured-first"):
        desktop_capture._panel_png_cocoa(SimpleNamespace(), "workspace-1", "chart")


def _fake_view(name, children=()):
    return SimpleNamespace(name=name, subviews=lambda: list(children))


@pytest.fixture
def cocoa_registry(monkeypatch):
    """A fake pywebview cocoa backend exposing BrowserView.instances, like the real one."""
    pytest.importorskip("webview.platforms")
    import webview.platforms as platforms

    backend = SimpleNamespace(BrowserView=SimpleNamespace(instances={}))
    monkeypatch.setitem(sys.modules, "webview.platforms.cocoa", backend)
    monkeypatch.setattr(platforms, "cocoa", backend, raising=False)
    return backend.BrowserView.instances


def test_cocoa_webview_prefers_pywebview_registry(cocoa_registry):
    view = _fake_view("registry-view")
    cocoa_registry["uid-1"] = SimpleNamespace(webview=view)
    state = SimpleNamespace(
        window=SimpleNamespace(
            uid="uid-1",
            native=SimpleNamespace(contentView=lambda: pytest.fail("native hierarchy used despite registry")),
        )
    )
    assert desktop_capture._cocoa_webview(state) is view


def test_cocoa_webview_falls_back_to_the_native_view_hierarchy(cocoa_registry, monkeypatch):
    target = _fake_view("wkwebview")
    tree = _fake_view("content", [_fake_view("toolbar"), _fake_view("wrapper", [target])])
    monkeypatch.setattr(desktop_capture, "_is_webview", lambda view: view is target)
    state = SimpleNamespace(
        window=SimpleNamespace(uid="not-registered", native=SimpleNamespace(contentView=lambda: tree))
    )
    assert desktop_capture._cocoa_webview(state) is target


def test_cocoa_webview_falls_back_when_the_registered_instance_has_no_view(cocoa_registry, monkeypatch):
    target = _fake_view("wkwebview")
    cocoa_registry["uid-1"] = SimpleNamespace(webview=None)
    monkeypatch.setattr(desktop_capture, "_is_webview", lambda view: view is target)
    state = SimpleNamespace(
        window=SimpleNamespace(uid="uid-1", native=SimpleNamespace(contentView=lambda: target))
    )
    assert desktop_capture._cocoa_webview(state) is target


def test_cocoa_webview_returns_none_without_a_webview(cocoa_registry, monkeypatch):
    monkeypatch.setattr(desktop_capture, "_is_webview", lambda view: False)
    state = SimpleNamespace(
        window=SimpleNamespace(
            uid="uid-1", native=SimpleNamespace(contentView=lambda: _fake_view("content", [_fake_view("empty")]))
        )
    )
    assert desktop_capture._cocoa_webview(state) is None


def test_cocoa_webview_returns_none_without_a_native_window(cocoa_registry, monkeypatch):
    monkeypatch.setattr(desktop_capture, "_is_webview", lambda view: False)
    state = SimpleNamespace(window=SimpleNamespace(uid="missing"))
    assert desktop_capture._cocoa_webview(state) is None


def test_is_webview_is_false_for_none():
    assert desktop_capture._is_webview(None) is False


@pytest.mark.skipif(sys.platform != "darwin", reason="WKWebView is macOS-only")
def test_is_webview_recognizes_a_wkwebview():
    import AppKit
    import Foundation
    import WebKit

    frame = Foundation.NSMakeRect(0.0, 0.0, 8.0, 8.0)
    view = WebKit.WKWebView.alloc().initWithFrame_configuration_(
        frame, WebKit.WKWebViewConfiguration.alloc().init()
    )
    assert desktop_capture._is_webview(view) is True
    assert desktop_capture._is_webview(AppKit.NSView.alloc().init()) is False


class _FakeSnapshotConfig:
    @classmethod
    def alloc(cls):
        return cls()

    def init(self):
        return self


def _install_fake_snapshot_modules(monkeypatch, *, call_after):
    backend = SimpleNamespace(WKSnapshotConfiguration=_FakeSnapshotConfig)
    monkeypatch.setitem(sys.modules, "WebKit", backend)
    monkeypatch.setitem(sys.modules, "PyObjCTools", SimpleNamespace(AppHelper=SimpleNamespace(callAfter=call_after)))


class _FakeSnapshotView:
    def __init__(self, image=None, error=None):
        self._image, self._error = image, error
        self.config = None
        self.handler = None

    def takeSnapshotWithConfiguration_completionHandler_(self, config, handler):
        self.config, self.handler = config, handler
        handler(self._image, self._error)


class _SilentSnapshotView(_FakeSnapshotView):
    """Never calls its completion handler: exercises the timeout path."""

    def takeSnapshotWithConfiguration_completionHandler_(self, config, handler):
        self.config, self.handler = config, handler


class _FakeError:
    def localizedDescription(self):
        return "snapshot failed"


def test_snapshot_png_times_out_without_a_completion(monkeypatch):
    _install_fake_snapshot_modules(monkeypatch, call_after=lambda take: take())
    monkeypatch.setattr(desktop_capture, "CAPTURE_TIMEOUT_MS", 10)
    with pytest.raises(desktop_capture.PanelNotCapturable) as caught:
        desktop_capture._snapshot_png(_SilentSnapshotView())
    assert str(caught.value) == "Timed out capturing the panel; try again"


def test_snapshot_png_reports_the_snapshot_error(monkeypatch):
    _install_fake_snapshot_modules(monkeypatch, call_after=lambda take: take())
    with pytest.raises(desktop_capture.PanelNotCapturable) as caught:
        desktop_capture._snapshot_png(_FakeSnapshotView(error=_FakeError()))
    assert str(caught.value) == "Could not capture the panel: snapshot failed"


def test_snapshot_png_reports_a_missing_image(monkeypatch):
    _install_fake_snapshot_modules(monkeypatch, call_after=lambda take: take())
    with pytest.raises(desktop_capture.PanelNotCapturable) as caught:
        desktop_capture._snapshot_png(_FakeSnapshotView(image=None))
    assert str(caught.value) == "Could not capture the panel: the snapshot returned no image"


@pytest.mark.skipif(sys.platform != "darwin", reason="NSImage/NSBitmapImageRep are macOS-only")
def test_snapshot_png_encodes_the_snapshot_image(monkeypatch):
    import AppKit
    import Foundation
    from AppKit import NSBitmapImageRep, NSImage

    representation = NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(  # noqa: E501
        None, 4, 3, 8, 4, True, False, AppKit.NSCalibratedRGBColorSpace, 0, 0
    )
    image = NSImage.alloc().initWithSize_(Foundation.NSMakeSize(4.0, 3.0))
    image.addRepresentation_(representation)
    _install_fake_snapshot_modules(monkeypatch, call_after=lambda take: take())
    pixels = desktop_capture._snapshot_png(_FakeSnapshotView(image=image))
    with Image.open(io.BytesIO(pixels)) as decoded:
        assert decoded.format == "PNG"
        assert decoded.size == (4, 3)

def test_panel_png_routes_to_the_host_platform_backend(monkeypatch):
    """panel_png reads sys.platform at call time (no import-time backend selection)."""
    if sys.platform not in ("darwin", "win32"):
        pytest.skip("only darwin and win32 have a capture backend")
    calls = []

    def backend(name):
        return lambda *_args: calls.append(name) or b"png"

    monkeypatch.setattr(desktop_capture, "_panel_png_cocoa", backend("cocoa"))
    monkeypatch.setattr(desktop_capture, "_panel_png_win32", backend("win32"))
    assert desktop_capture.panel_png(object(), "workspace-1", "chart") == b"png"
    assert calls == ["cocoa" if sys.platform == "darwin" else "win32"]


def test_panel_png_win32_measures_with_the_shared_helper(monkeypatch):
    """The win32 branch delegates the panel measurement to the same helper as the cocoa branch."""
    monkeypatch.setitem(
        sys.modules,
        "Microsoft.Web.WebView2.Core",
        SimpleNamespace(CoreWebView2CapturePreviewImageFormat=SimpleNamespace(Png="png")),
    )
    monkeypatch.setitem(sys.modules, "System", SimpleNamespace(Action=lambda work: work))
    monkeypatch.setitem(sys.modules, "System.IO", SimpleNamespace(MemoryStream=object))
    monkeypatch.setattr(desktop_capture, "_render_surface_for_capture", lambda state: contextlib.nullcontext())

    def measure(state, workspace, panel):
        raise desktop_capture.PanelNotCapturable("measured-first")

    monkeypatch.setattr(desktop_capture, "_measure_panel_rect", measure)
    with pytest.raises(desktop_capture.PanelNotCapturable, match="measured-first"):
        desktop_capture._panel_png_win32(SimpleNamespace(), "workspace-1", "chart")
