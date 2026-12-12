"""One actual Host per canonical data root; a separate event only raises its desktop.

Windows uses named mutexes and events; POSIX (macOS) uses advisory file locks and a unix socket so the second
launch can wake the instance already running.
"""

from __future__ import annotations

import ctypes
import hashlib
import json
import os
import socket
import sys
import tempfile
import threading
import traceback
from pathlib import Path

if sys.platform == "win32":
    from ctypes import wintypes

from ..files import write_json

HELD = set()
DESKTOP_HELD = set()


def identity(root):
    return hashlib.sha256(os.path.normcase(str(Path(root).resolve())).encode("utf-8")).hexdigest()


def api():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenMutexW.restype = wintypes.HANDLE
    kernel.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel.ReleaseMutex.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    kernel.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateEventW.restype = wintypes.HANDLE
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.SetEvent.argtypes = [wintypes.HANDLE]
    kernel.SetEvent.restype = wintypes.BOOL
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    return kernel


def _lock(path: Path):
    """Open a lock file and take an exclusive advisory lock on it without waiting; None when someone else holds it."""
    import fcntl

    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise
    return fd


def _unlock(fd: int | None) -> None:
    if fd is None:
        return
    import fcntl

    with __import__("contextlib").suppress(OSError):
        fcntl.flock(fd, fcntl.LOCK_UN)
    os.close(fd)


def _held(path: Path) -> bool:
    """Whether another process holds the advisory lock at path, without taking it."""
    if not path.exists():
        return False
    fd = _lock(path)
    if fd is None:
        return True
    _unlock(fd)
    return False


def _activation_path(root) -> Path:
    return Path(tempfile.gettempdir()) / f"talyx-desktop-{identity(root)[:32]}.sock"


def _connect(path: Path) -> socket.socket | None:
    if not path.exists():
        return None
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        client.connect(str(path))
    except (FileNotFoundError, ConnectionRefusedError, OSError):
        client.close()
        return None
    return client


class HostAlreadyRunning(RuntimeError):
    pass


class HostInstance:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.name = "Local\\TALYX.Host." + identity(root)
        self.path = self.root / "host" / "instance.json"
        if sys.platform == "win32":
            self.kernel = api()
            self.handle = None
        else:
            self.lock_path = self.root / "host" / "instance.lock"
            self.lock = None

    def acquire(self, address):
        if self.name in HELD:
            raise HostAlreadyRunning("A TALYX Host is already running for this data directory")
        if sys.platform != "win32":
            lock = _lock(self.lock_path)
            if lock is None:
                raise HostAlreadyRunning("A TALYX Host is already running for this data directory")
            HELD.add(self.name)
            try:
                write_json(self.path, {"pid": os.getpid(), **address})
            except (OSError, ValueError):
                HELD.discard(self.name)
                _unlock(lock)
                raise
            self.lock = lock
            return
        ctypes.set_last_error(0)
        handle = self.kernel.CreateMutexW(None, True, self.name)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        if ctypes.get_last_error() == 183:
            state = self.kernel.WaitForSingleObject(handle, 0)
            if state not in {0, 128}:
                self.kernel.CloseHandle(handle)
                if state == 258:
                    raise HostAlreadyRunning("A TALYX Host is already running for this data directory")
                raise ctypes.WinError(ctypes.get_last_error())
        self.handle = handle
        HELD.add(self.name)
        try:
            write_json(self.path, {"pid": os.getpid(), **address})
        except (OSError, ValueError):
            self.kernel.ReleaseMutex(self.handle)
            self.kernel.CloseHandle(self.handle)
            self.handle = None
            HELD.remove(self.name)
            raise

    def close(self):
        if sys.platform != "win32":
            if self.lock is not None:
                try:
                    self.path.unlink(missing_ok=True)
                finally:
                    _unlock(self.lock)
                    self.lock = None
                    HELD.discard(self.name)
            return
        if self.handle is not None:
            try:
                self.path.unlink(missing_ok=True)
            finally:
                self.kernel.ReleaseMutex(self.handle)
                self.kernel.CloseHandle(self.handle)
                self.handle = None
                HELD.remove(self.name)

    @staticmethod
    def running(root):
        name = "Local\\TALYX.Host." + identity(root)
        path = Path(root).resolve() / "host" / "instance.json"
        if sys.platform != "win32":
            if name not in HELD and not _held(Path(root).resolve() / "host" / "instance.lock"):
                return None
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                raise HostAlreadyRunning("TALYX Host is starting; wait for its launch to finish") from None
        kernel = api()
        handle = kernel.OpenMutexW(0x00100001, False, name)
        if not handle:
            if ctypes.get_last_error() == 2:
                return None
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if name not in HELD:
                state = kernel.WaitForSingleObject(handle, 0)
                if state in {0, 128}:
                    kernel.ReleaseMutex(handle)
                    return None
                if state != 258:
                    raise ctypes.WinError(ctypes.get_last_error())
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                raise HostAlreadyRunning("TALYX Host is starting; wait for its launch to finish") from None
        finally:
            kernel.CloseHandle(handle)


class DesktopInstance:
    """Single-instance lock for the desktop process of one canonical data root."""

    def __init__(self, root):
        self.root = Path(root).resolve()
        self.name = "Local\\TALYX.Desktop.Lock." + identity(root)
        if sys.platform == "win32":
            self.kernel = api()
            self.handle = None
        else:
            self.lock_path = self.root / "desktop.lock"
            self.lock = None

    def acquire(self) -> bool:
        if self.name in DESKTOP_HELD:
            return False
        if sys.platform != "win32":
            lock = _lock(self.lock_path)
            if lock is None:
                return False
            self.lock = lock
            DESKTOP_HELD.add(self.name)
            return True
        ctypes.set_last_error(0)
        handle = self.kernel.CreateMutexW(None, True, self.name)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        if ctypes.get_last_error() == 183:
            state = self.kernel.WaitForSingleObject(handle, 0)
            if state not in {0, 128}:
                self.kernel.CloseHandle(handle)
                if state == 258:
                    return False
                raise ctypes.WinError(ctypes.get_last_error())
        self.handle = handle
        DESKTOP_HELD.add(self.name)
        return True

    def close(self):
        if sys.platform != "win32":
            if self.lock is not None:
                _unlock(self.lock)
                self.lock = None
                DESKTOP_HELD.discard(self.name)
            return
        if self.handle is not None:
            try:
                self.kernel.ReleaseMutex(self.handle)
            finally:
                self.kernel.CloseHandle(self.handle)
                self.handle = None
                DESKTOP_HELD.discard(self.name)


class DesktopActivation:
    def __init__(self, root, callback):
        self.callback = callback
        self.closing = False
        if sys.platform != "win32":
            self.path = _activation_path(root)
            self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.unlink(missing_ok=True)
            self.server.bind(str(self.path))
            self.server.listen(8)
            self.server.settimeout(0.5)
        else:
            self.kernel = api()
            self.handle = self.kernel.CreateEventW(None, False, False, "Local\\TALYX.Desktop." + identity(root))
            if not self.handle:
                raise ctypes.WinError(ctypes.get_last_error())
        self.thread = threading.Thread(target=self.run, name="desktop-activation")
        self.thread.start()

    def run(self):
        if sys.platform != "win32":
            while not self.closing:
                try:
                    client, _ = self.server.accept()
                except TimeoutError:
                    continue
                except OSError:
                    return
                with client:
                    with __import__("contextlib").suppress(OSError):
                        client.recv(64)
                if not self.closing:
                    try:
                        self.callback()
                    except Exception:
                        traceback.print_exc()
            return
        while not self.closing:
            result = self.kernel.WaitForSingleObject(self.handle, 1000)
            if result == 0 and not self.closing:
                try:
                    self.callback()
                except Exception:
                    traceback.print_exc()
            elif result not in {0, 258}:
                raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        self.closing = True
        if sys.platform != "win32":
            client = _connect(self.path)
            if client is not None:
                client.close()
            self.thread.join()
            self.server.close()
            self.path.unlink(missing_ok=True)
            return
        self.kernel.SetEvent(self.handle)
        self.thread.join()
        self.kernel.CloseHandle(self.handle)

    @staticmethod
    def exists(root):
        if sys.platform != "win32":
            return _connect(_activation_path(root)) is not None
        kernel = api()
        handle = kernel.OpenEventW(0x0002, False, "Local\\TALYX.Desktop." + identity(root))
        if not handle:
            if ctypes.get_last_error() == 2:
                return False
            raise ctypes.WinError(ctypes.get_last_error())
        kernel.CloseHandle(handle)
        return True

    @staticmethod
    def activate(root):
        if sys.platform != "win32":
            client = _connect(_activation_path(root))
            if client is None:
                return False
            try:
                client.sendall(b"activate")
            finally:
                client.close()
            return True
        kernel = api()
        handle = kernel.OpenEventW(0x0002, False, "Local\\TALYX.Desktop." + identity(root))
        if not handle:
            if ctypes.get_last_error() == 2:
                return False
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            try:
                ctypes.windll.user32.AllowSetForegroundWindow(0xFFFFFFFF)
            except (AttributeError, OSError):
                pass
            if not kernel.SetEvent(handle):
                raise ctypes.WinError(ctypes.get_last_error())
            return True
        finally:
            kernel.CloseHandle(handle)
