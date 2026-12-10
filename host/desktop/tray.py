"""The macOS menu bar item (phase 3b): an AppKit NSStatusItem, built on the main thread before pywebview's run loop
starts.

Windows keeps its pystray tray in app.py; pystray's macOS backend needs the same AppKit main thread that
`webview.start()` runs the application loop on, so the item is composed directly with pyobjc instead of fighting
for the thread. AppKit is imported inside the methods, so this module imports on every platform.
"""

from __future__ import annotations

import logging
import threading

from . import cocoa

log = logging.getLogger("talyx.desktop")

_delegate_class = None


def _tray_delegate_class():
    """The NSObject that receives the menu items' actions.

    AppKit sends a menu item's action on the main thread, and the action opens windows or starts the exit preview,
    both of which wait on JS: each one runs in its own thread so the main thread keeps running the loop."""
    global _delegate_class
    if _delegate_class is None:
        from Foundation import NSObject

        class TrayDelegate(NSObject):
            tray = None

            def talyxOpen_(self, sender):
                threading.Thread(target=self.tray.on_open, name="talyx-tray-open", daemon=True).start()

            def talyxQuit_(self, sender):
                threading.Thread(target=self.tray.on_quit, name="talyx-tray-quit", daemon=True).start()

        _delegate_class = TrayDelegate
    return _delegate_class


class Tray:
    """The menu bar item: Open TALYX (default) and Quit, the same two the Windows tray offers."""

    def __init__(self, icon_path, title, *, open_label, quit_label, on_open, on_quit):
        self.icon_path = icon_path
        self.title = title
        self.open_label = open_label
        self.quit_label = quit_label
        self.on_open = on_open
        self.on_quit = on_quit
        self.item = None
        self.menu = None
        self.delegate = None

    def start(self):
        """Create the item. Called on the main thread, after AppKit exists and before webview.start() runs the loop."""
        if threading.current_thread() is not threading.main_thread():
            raise RuntimeError("The macOS menu bar item must be created on the main thread")
        from AppKit import NSMenu, NSMenuItem, NSStatusBar, NSVariableStatusItemLength

        image = cocoa.nsimage(cocoa.icon_png(self.icon_path, cocoa.TRAY_IMAGE_SIZE * cocoa.TRAY_IMAGE_SCALE))
        image.setSize_((cocoa.TRAY_IMAGE_SIZE, cocoa.TRAY_IMAGE_SIZE))   # 2x pixels, 1x points
        self.delegate = _tray_delegate_class()()
        self.delegate.tray = self
        item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)
        item.setToolTip_(self.title)
        item.button().setImage_(image)
        menu = NSMenu.alloc().initWithTitle_(self.title)
        menu.setAutoenablesItems_(False)
        for label, action in ((self.open_label, b"talyxOpen:"), (self.quit_label, b"talyxQuit:")):
            entry = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(label, action, "")
            entry.setTarget_(self.delegate)
            menu.addItem_(entry)
        item.setMenu_(menu)
        self.menu = menu
        self.item = item
        log.info("The menu bar item is ready")
        return self

    def stop(self):
        """Remove the item (AppKit wants the main thread; the exit runs on its own thread)."""
        item, self.item = self.item, None
        if item is None:
            return
        from AppKit import NSStatusBar

        bar = NSStatusBar.systemStatusBar()
        cocoa.call_on_main(lambda: bar.removeStatusItem_(item))
        self.menu = None
        self.delegate = None
        log.info("The menu bar item was removed")
