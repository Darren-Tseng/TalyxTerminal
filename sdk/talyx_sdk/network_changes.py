"""Process-owned network change observation; no transport or source policy."""
from __future__ import annotations

import atexit
import ctypes
import sys
import threading

# Modules report only origins where Windows actually rejected a proxy script. The Host owns the settings view.
pac_failures: set[str] = set()
report_pac_failure = pac_failures.add

# macOS has no route-change notification API usable without a run loop, so the
# network is re-read on a short interval.  Three seconds keeps quiet WebSocket
# feeds reconnecting promptly without measurable CPU cost.
_MACOS_POLL_SECONDS = 3.0


class _IfAddrs(ctypes.Structure):
    pass


# <ifaddrs.h> layout used by macOS (and the BSDs).  Only the first fields are
# needed: name, flags and the raw sockaddr (sa_len/sa_family then address/MAC).
_IfAddrs._fields_ = [
    ("ifa_next", ctypes.POINTER(_IfAddrs)),
    ("ifa_name", ctypes.c_char_p),
    ("ifa_flags", ctypes.c_uint),
    ("ifa_addr", ctypes.c_void_p),
    ("ifa_netmask", ctypes.c_void_p),
    ("ifa_dstaddr", ctypes.c_void_p),
    ("ifa_data", ctypes.c_void_p),
]

_libc_guard = threading.Lock()
_libc = None


def _macos_libc():
    """Load libSystem lazily; the process already links it, so CDLL(None) finds it."""
    global _libc
    with _libc_guard:
        if _libc is None:
            library = ctypes.CDLL(None, use_errno=True)
            library.getifaddrs.argtypes = [ctypes.POINTER(ctypes.POINTER(_IfAddrs))]
            library.getifaddrs.restype = ctypes.c_int
            library.freeifaddrs.argtypes = [ctypes.POINTER(_IfAddrs)]
            library.freeifaddrs.restype = None
            _libc = library
        return _libc


def _macos_network_signature() -> tuple:
    """Hashable snapshot of interface names, flags and link/address bytes.

    getifaddrs(3) is in-process, needs no subprocess and reflects interfaces,
    up/down flags, IPv4/IPv6 addresses and link-layer (VPN/Wi-Fi) changes.
    """
    library = _macos_libc()
    head = ctypes.POINTER(_IfAddrs)()
    if library.getifaddrs(ctypes.byref(head)) != 0:
        raise OSError(ctypes.get_errno(), "getifaddrs failed")
    try:
        rows = []
        current = head
        while current:
            entry = current.contents
            name = entry.ifa_name.decode("utf-8", "replace") if entry.ifa_name else ""
            family = 0
            address = b""
            if entry.ifa_addr:
                length = min(ctypes.c_ubyte.from_address(entry.ifa_addr).value, 64)
                family = ctypes.c_ubyte.from_address(entry.ifa_addr + 1).value
                address = ctypes.string_at(entry.ifa_addr, length)
            rows.append((name, entry.ifa_flags, family, address.hex()))
            current = entry.ifa_next
        return tuple(sorted(rows))
    finally:
        library.freeifaddrs(head)


class NetworkChanges:
    def __init__(self, poll_interval: float = _MACOS_POLL_SECONDS):
        self.epoch = 0
        self.observation = "unavailable"
        self._handles = []
        self._callbacks = []
        self._closed = False
        self._poll_interval = poll_interval
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._signature: tuple | None = None
        if sys.platform == "darwin":
            self._start_macos_poll()
            return
        if sys.platform != "win32":
            return
        try:
            self._library = ctypes.WinDLL("iphlpapi.dll")
            callback_type = ctypes.WINFUNCTYPE(None, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int)
            for name in ("NotifyRouteChange2", "NotifyIpInterfaceChange", "NotifyUnicastIpAddressChange"):
                callback = callback_type(self._interface_changed if name == "NotifyIpInterfaceChange" else self._changed)
                register = getattr(self._library, name)
                register.argtypes = [ctypes.c_ushort, callback_type, ctypes.c_void_p, ctypes.c_ubyte, ctypes.POINTER(ctypes.c_void_p)]
                register.restype = ctypes.c_ulong
                handle = ctypes.c_void_p()
                if register(0, callback, None, 0, ctypes.byref(handle)) != 0:
                    raise OSError("Windows IP change registration failed")
                self._callbacks.append(callback)
                self._handles.append(handle)
            self.observation = "windows_ip_notifications"
        except (AttributeError, OSError):
            self.close()
            self.observation = "unavailable"

    def _start_macos_poll(self) -> None:
        try:
            self._signature = _macos_network_signature()
        except Exception:
            self._signature = None
        self.observation = "macos_network_poll"
        thread = threading.Thread(
            target=self._poll_macos_routes,
            name="talyx-network-changes",
            daemon=True,
        )
        self._thread = thread
        thread.start()

    def _poll_macos_routes(self) -> None:
        # A daemon poll thread: every failure is swallowed so it can never take
        # the process down, and the last good signature is kept.
        while not self._stop.wait(self._poll_interval):
            try:
                signature = _macos_network_signature()
            except Exception:
                continue
            if signature is None:
                continue
            if self._signature is None:
                self._signature = signature
            elif signature != self._signature:
                self._signature = signature
                self.epoch += 1

    def _changed(self, _context, _row, notification):
        # MibInitialNotification does not establish a network change. Never read
        # or retain the OS-owned row pointer, and never cancel from this callback.
        if not self._closed and notification != 3:
            self.epoch += 1

    def _interface_changed(self, context, row, notification):
        # Windows reports interface parameter refreshes (MibParameterNotification)
        # about once a minute; they move no route. Added or removed interfaces do.
        if notification != 0:
            self._changed(context, row, notification)

    def close(self):
        self._closed = True
        self._stop.set()
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=1.0)
        if self._handles:
            cancel = self._library.CancelMibChangeNotify2
            cancel.argtypes = [ctypes.c_void_p]
            cancel.restype = ctypes.c_ulong
            failures = [handle for handle in self._handles if cancel(handle) != 0]
            self._handles = failures
            if not failures:
                self._callbacks.clear()


_guard = threading.Lock()
_changes = None


def network_changes():
    global _changes
    with _guard:
        if _changes is None:
            _changes = NetworkChanges()
            atexit.register(_changes.close)
        return _changes


def system_route_epoch():
    changes = network_changes()
    return changes.epoch if changes.observation != "unavailable" else None


def route_observation():
    changes = network_changes()
    return {"routeEpoch": system_route_epoch(), "routeObservation": changes.observation}
