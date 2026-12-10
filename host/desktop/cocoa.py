"""Cocoa (AppKit) pieces of the macOS desktop shell: the unified title bar, WKWebView page zoom, the system's own
zoom (maximize), the app delegate that routes Quit and Dock clicks through the desktop, and the app's icons.

AppKit is imported inside the functions, so this module imports on every platform (the tests and the Windows build
never touch it); everything that must run on the AppKit main thread goes through :func:`call_on_main`.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

log = logging.getLogger("talyx.desktop")

# How long a JS API call waits for the AppKit main thread to answer (the run loop is always running by then).
MAIN_THREAD_TIMEOUT = 5.0
# The menu bar badge is 18 points; its image is drawn at 2x so it stays sharp on Retina screens.
TRAY_IMAGE_SIZE = 18
TRAY_IMAGE_SCALE = 2
# The Dock image follows the macOS icon grid (rounded tile inset in a square canvas, see scripts/build_app_icon.py);
# the system scales it down to the Dock, the app switcher and the About panel.
APP_ICON = Path(__file__).with_name("talyx-macos.png")
# Only a fallback when the generated PNG is missing: the square .ico badge is drawn large and the system scales it.
DOCK_ICON_SIZE = 512


def call_on_main(callback, timeout=MAIN_THREAD_TIMEOUT):
    """Run `callback` on the AppKit main thread and return its result.

    pywebview's JS API calls (and its `loaded` event) run on worker threads, while AppKit only accepts most window
    changes on the main thread. Called from the main thread itself (window events that run locked, AppKit callbacks)
    the callback runs inline: the main thread is the one the run loop needs.
    """
    if threading.current_thread() is threading.main_thread():
        return callback()

    from PyObjCTools import AppHelper

    done = threading.Event()
    outcome: dict = {}

    def run():
        try:
            outcome["value"] = callback()
        except BaseException as exc:  # handed to the calling thread, as if it had raised there
            outcome["error"] = exc
        finally:
            done.set()

    AppHelper.callAfter(run)
    if not done.wait(timeout):
        raise TimeoutError("The window did not answer in time")
    if "error" in outcome:
        raise outcome["error"]
    return outcome.get("value")


def apply_titlebar(native) -> None:
    """Join the native title bar to the app's own top bar: transparent title bar, no title text.

    The traffic lights and the title bar itself stay macOS's own (drag, double-click zoom, full screen, the window
    menu), so nothing about moving or resizing the window changes; only the grey strip and the title text give way
    to the window's background colour.
    """
    from AppKit import NSWindowTitleHidden

    native.setTitlebarAppearsTransparent_(True)
    native.setTitleVisibility_(NSWindowTitleHidden)


def webview_for(window):
    """The WKWebView behind a pywebview window, or None before its page's view exists."""
    try:
        from webview.platforms import cocoa as backend

        instance = backend.BrowserView.instances.get(getattr(window, "uid", None))
        view = getattr(instance, "webview", None) if instance is not None else None
        if view is not None:
            return view
    except (ImportError, AttributeError):
        log.debug("pywebview's Cocoa backend is not loaded", exc_info=True)
    return find_webview(getattr(window, "native", None))


def find_webview(view):
    """Find the first WKWebView in a view tree (the fallback when the backend's instance map is unavailable)."""
    from WebKit import WKWebView

    if view is None:
        return None
    for child in view.subviews() or []:
        if child.isKindOfClass_(WKWebView):
            return child
        found = find_webview(child)
        if found is not None:
            return found
    return None


def set_page_zoom(window, factor) -> bool:
    """Apply layoutScale as the web view's own page zoom (WKWebView `pageZoom`, macOS 11+), like WebView2's
    ZoomFactor on Windows: text and canvas stay crisp and 100dvh layouts keep fitting the window."""
    view = webview_for(window)
    if view is None:
        return False

    def apply():
        view.setPageZoom_(float(factor))
        return True

    return bool(call_on_main(apply))


def page_zoom(window):
    """The web view's current page zoom (1 = 100%), or None before the page's view exists."""
    view = webview_for(window)
    if view is None:
        return None
    return float(call_on_main(view.pageZoom))


def toggle_zoom(window) -> bool:
    """Maximize or restore with the system's own zoom.

    NSWindow's zoom uses the standard frame, so the menu bar and the Dock stay clear; pywebview's `maximize()`
    sizes the window to the whole screen frame instead, which would put its top bar under the menu bar.
    """
    native = window.native

    def apply():
        native.zoom_(None)
        return bool(native.isZoomed())

    return bool(call_on_main(apply))


def is_zoomed(window) -> bool:
    """Whether the window is maximized (the green button's / double-click title bar's zoomed state)."""
    native = getattr(window, "native", None)
    if native is None:
        return False
    return bool(call_on_main(native.isZoomed))


def install_app_delegate(desktop):
    """Take over Quit and Dock clicks from pywebview's app delegate.

    Quit (Cmd+Q, the Dock's Quit, AppleScript) must go through the desktop's own exit preview instead of closing
    windows: the window's close only hides it, so a plain terminate would leave the app running with nothing shown.
    Clicking the Dock icon when no window is visible shows the window again (the same as the tray's Open TALYX).
    """
    from Foundation import NO, YES
    from webview.platforms import cocoa as backend

    class TalyxAppDelegate(backend.BrowserView.AppDelegate):
        def applicationShouldTerminate_(self, app):
            desktop.request_exit_in_background()
            return NO

        def applicationShouldHandleReopen_hasVisibleWindows_(self, app, visible):
            if not visible:
                desktop.open_interface_in_background()
            return YES

    delegate = TalyxAppDelegate.alloc().init()
    backend.BrowserView.app.setDelegate_(delegate)
    # pywebview clears its own delegate when the last window closes; hold ours so AppKit never releases it first.
    desktop.app_delegate = delegate
    return delegate


def icon_png(path, size) -> bytes:
    """A square, transparent PNG of the app badge at `size` pixels.

    The menu bar item uses this as-is (a status item draws its image unmodified); the Dock uses the shaped
    `APP_ICON` PNG instead, and only falls back to this when that file is missing.
    """
    import io

    from PIL import Image

    with Image.open(path) as source:
        badge = source.convert("RGBA")
    side = max(badge.width, badge.height, 1)
    square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    square.paste(badge, ((side - badge.width) // 2, (side - badge.height) // 2))
    scaled = square.resize((size, size), Image.LANCZOS)
    output = io.BytesIO()
    scaled.save(output, format="PNG")
    return output.getvalue()


def nsimage(png: bytes):
    """An NSImage from PNG bytes (the menu bar item's image)."""
    from AppKit import NSImage
    from Foundation import NSData

    image = NSImage.alloc().initWithData_(NSData(png))
    if image is None:
        raise OSError("The TALYX icon could not be read")
    return image
