"""What two General settings do on this machine: start TALYX at sign-in (the Run key) and keep the computer awake
(a same-thread Windows execution-state request). The Host applies them for the desktop app (``host.desktop_effects``)."""

from __future__ import annotations

import asyncio
import ctypes
import os
import plistlib
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import Future
from pathlib import Path

from talyx_sdk import ContractError
from talyx_sdk.i18n import t

from .instance import identity

if sys.platform == "win32":
    import winreg
else:
    winreg = None

ROOT = Path(__file__).resolve().parents[2]
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
CONTINUOUS = 0x80000000
SYSTEM_REQUIRED = 0x00000001
# Where an installed macOS app keeps its data when no override is set (installer/launch.py uses the same path).
MACOS_DATA_ROOT = Path.home() / "Library" / "Application Support" / "TALYX" / "Data"


def bundle_executable(launcher: str | Path) -> Path | None:
    """The .app's own executable when the release launcher runs from inside a bundle: Contents/MacOS/TALYX.

    A LaunchAgent that starts the embedded interpreter directly would not start through the app bundle, so the app's
    identity (Dock, notifications) would be missing; starting the bundle executable keeps it."""
    path = Path(launcher).resolve()
    if path.parent.name != "Resources" or path.parent.parent.name != "Contents":
        return None
    app = path.parent.parent.parent
    if app.suffix != ".app":
        return None
    executable = path.parent.parent / "MacOS" / "TALYX"
    return executable if executable.is_file() else None


class LoginStartup:
    def __init__(self, data_root, plist_dir=None):
        self.data_root = Path(data_root).resolve()
        self.name = "TALYX-" + identity(data_root)[:16]
        self.label = "com.talyx.desktop." + identity(data_root)[:16]
        self.plist_dir = Path(plist_dir) if plist_dir is not None else Path.home() / "Library" / "LaunchAgents"
        self.path = self.plist_dir / f"{self.label}.plist"

    def command(self):
        if sys.platform == "darwin":
            launcher = os.environ.get("TALYX_RELEASE_LAUNCHER")
            if launcher:
                executable = bundle_executable(launcher)
                if executable is not None:
                    # The bundle supplies its own interpreter and node; launching the app executable keeps its identity.
                    return [str(executable), "--start-in-tray"]
            node = shutil.which("node")
            arguments = [sys.executable, "-B", "-X", "utf8"]
            if launcher:
                arguments += [launcher, "--start-in-tray"]
            else:
                if not Path(sys.executable).is_file() or node is None:
                    raise ContractError("unavailable", t("The desktop Python or Node executable is missing"))
                arguments += ["-m", "host.desktop", "--start-in-tray"]
            if node is not None:
                arguments += ["--node", str(Path(node).resolve())]
            return arguments
        if winreg is None:
            raise OSError("Starting TALYX at sign-in is not supported on this platform")
        interpreter = Path(sys.executable).with_name("pythonw.exe")   # this environment's, without a console
        tray_args = ["--start-in-tray", "--data-root", str(self.data_root)]
        if launcher := os.environ.get("TALYX_RELEASE_LAUNCHER"):
            return subprocess.list2cmdline([interpreter, "-B", "-X", "utf8", launcher, *tray_args])
        node = shutil.which("node")
        if not interpreter.is_file() or node is None:
            raise ContractError("unavailable", t("The desktop Python or Node executable is missing"))
        return subprocess.list2cmdline([interpreter, "-B", ROOT / "host/desktop/login.py",
                                        *tray_args, "--node", Path(node).resolve()])

    def read(self):
        if sys.platform == "darwin":
            try:
                data = self.path.read_bytes()
            except FileNotFoundError:
                return None
            return plistlib.loads(data)
        if winreg is None:
            return None
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
                return winreg.QueryValueEx(key, self.name)[0]
        except FileNotFoundError:
            return None

    def configure(self, enabled):
        if sys.platform == "darwin":
            if not enabled:
                self.path.unlink(missing_ok=True)
                return
            plist = {
                "Label": self.label,
                "ProgramArguments": self.command(),
                "RunAtLoad": True,
                "WorkingDirectory": str(ROOT),
                "StandardOutPath": str(self.data_root / "desktop.log"),
                "StandardErrorPath": str(self.data_root / "desktop.log"),
            }
            default = (ROOT / "data/store").resolve()
            launcher = os.environ.get("TALYX_RELEASE_LAUNCHER")
            if launcher and bundle_executable(launcher) is not None:
                default = MACOS_DATA_ROOT
            if self.data_root != default.resolve():
                plist["EnvironmentVariables"] = {"TALYX_DATA_DIR": str(self.data_root)}
            self.plist_dir.mkdir(parents=True, exist_ok=True)
            content = plistlib.dumps(plist, fmt=plistlib.FMT_XML)
            handle, temporary = tempfile.mkstemp(dir=self.plist_dir, prefix=f".{self.label}.", suffix=".tmp")
            try:
                with os.fdopen(handle, "wb") as stream:
                    stream.write(content)
                os.replace(temporary, self.path)
            except BaseException:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass
                raise
            return
        if winreg is None:
            raise OSError("Starting TALYX at sign-in is not supported on this platform")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            if enabled:
                winreg.SetValueEx(key, self.name, 0, winreg.REG_SZ, self.command())
            elif self.read() is not None:
                winreg.DeleteValue(key, self.name)


class PowerRequest:
    """Keeps the computer awake: a Windows execution-state request, or `caffeinate` on macOS."""

    def __init__(self, execute=None):
        self.process = None
        if execute is None and sys.platform == "win32":
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.SetThreadExecutionState.argtypes = [ctypes.c_ulong]
            kernel.SetThreadExecutionState.restype = ctypes.c_ulong
            execute = kernel.SetThreadExecutionState
        elif execute is None:
            execute = self._caffeinate
        self.execute = execute
        self.queue = queue.Queue()
        self.requested = False
        self.thread = threading.Thread(target=self._run, name="desktop-power", daemon=True)
        self.thread.start()

    def _caffeinate(self, flags):
        """Start or stop one `caffeinate` child that keeps the system awake but lets the display sleep."""
        wanted = bool(flags & SYSTEM_REQUIRED)
        if wanted and self.process is None:
            self.process = subprocess.Popen(
                ["caffeinate", "-i", "-w", str(os.getpid())],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        elif not wanted and self.process is not None:
            self.process.terminate()
            with __import__("contextlib").suppress(OSError, subprocess.TimeoutExpired):
                self.process.wait(timeout=5)
            self.process = None
        return CONTINUOUS

    def stop_process(self):
        if self.process is not None:
            with __import__("contextlib").suppress(OSError):
                self.process.terminate()
                self.process.wait(timeout=5)
            self.process = None

    def _run(self):
        while True:
            desired, future = self.queue.get()
            reply = future.set_running_or_notify_cancel()
            flags = CONTINUOUS | SYSTEM_REQUIRED if desired else CONTINUOUS
            if not self.execute(flags):
                if reply:
                    future.set_exception(OSError("Windows rejected the execution-state request"))
            else:
                self.requested = bool(desired)
                if reply:
                    future.set_result(None)
            if desired is None:
                return

    async def set(self, value):
        future = Future()
        self.queue.put((value, future))
        await asyncio.wrap_future(future)

    async def close(self):
        future = Future()
        self.queue.put((None, future))
        await asyncio.wrap_future(future)
        self.thread.join()
        self.stop_process()
