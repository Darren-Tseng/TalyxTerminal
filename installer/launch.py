"""Start the installed TALYX desktop with the bundled frontend served directly by the Host.

The installed desktop is either the Windows program (a venv in .venv beside this file) or the macOS app bundle: an
embedded Python in Contents/MacOS with its packages in Contents/lib, and this program in Contents/Resources. Both
launch, log and pass through to host.desktop the same way; only the environment around it differs.
"""

import argparse
import os
import socket
import sys
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_BACKEND_PORT = 8751
# The macOS bundle: this file is Contents/Resources/launch.py, the interpreter Contents/MacOS/python.
CONTENTS = ROOT.parent if ROOT.parent.name == "Contents" else None
BUNDLE = CONTENTS.parent if CONTENTS is not None and CONTENTS.parent.suffix == ".app" else None
MACOS = CONTENTS / "MacOS" if CONTENTS is not None else None
SITE = CONTENTS / "lib" / "python3.13" / "site-packages" if CONTENTS is not None else None


def default_data_root() -> Path:
    """Where an installed TALYX keeps its data when --data-root and TALYX_DATA_DIR are absent."""
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "TALYX" / "Data"
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "TALYX" / "Data"
    return ROOT / "data" / "store"


def launch_arguments(argv):
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--data-root", type=Path)
    args, desktop_args = parser.parse_known_args(argv)
    data = args.data_root or os.environ.get("TALYX_DATA_DIR") or default_data_root()
    return Path(data).resolve(), desktop_args


def pick_backend_port(preferred: int = DEFAULT_BACKEND_PORT) -> int:
    """Use the preferred loopback port when free; otherwise bind an ephemeral loopback port."""
    for candidate in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(("127.0.0.1", candidate))
                return int(sock.getsockname()[1])
            except OSError:
                if candidate == 0:
                    raise
    return preferred


def _configure_stdio(log: Path):
    """Keep standard streams usable: under pythonw.exe and a bundled app there is no terminal to write to.

    On Windows the streams are None under pythonw.exe. A macOS app started from Finder has /dev/null streams, so a
    non-terminal stdout is redirected to the same log the LaunchAgent and the desktop already use."""
    log_handle = None
    if sys.stdin is None:
        sys.stdin = open(os.devnull, encoding="utf8")
    if sys.stdout is None or sys.stderr is None:
        log_handle = log.open("a", encoding="utf8", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_handle
        if sys.stderr is None:
            sys.stderr = log_handle
    elif sys.platform == "darwin":
        try:
            interactive = sys.stdout.isatty()
        except (AttributeError, OSError, ValueError):
            interactive = False
        if not interactive:
            log_handle = log.open("a", encoding="utf8", buffering=1)
            sys.stdout = log_handle
            sys.stderr = log_handle
    return log_handle


def _notify_exit_failure(log: Path, *, is_pythonw: bool, started: bool, quitting: bool) -> None:
    """Distinguish startup failure from post-startup exit failure; never show "could not start" on user quit."""
    if not is_pythonw:
        return
    import ctypes

    if not started:
        ctypes.windll.user32.MessageBoxW(None, f"TALYX could not start. See {log}", "TALYX", 16)
    elif not quitting:
        ctypes.windll.user32.MessageBoxW(None, f"TALYX exited unexpectedly. See {log}", "TALYX", 16)


def _environment(data: Path) -> dict:
    """The environment the desktop and its backend run with: this program first, then the interpreter's packages."""
    if BUNDLE is not None:
        node = SITE / "nodejs_wheel" / "bin" / "node"
        paths = [str(ROOT / "bin"), str(ROOT), str(ROOT / "sdk")]
        if node.is_file():
            paths.insert(1, str(node.parent))
        return {
            "TALYX_DATA_DIR": str(data),
            "TALYX_RELEASE_LAUNCHER": str(ROOT / "launch.py"),
            "PATH": os.pathsep.join([*paths, os.environ.get("PATH", "")]),
            "PYTHONPATH": os.pathsep.join([str(ROOT), str(ROOT / "sdk")]),
            "PYTHONNOUSERSITE": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "UV_CACHE_DIR": str(data / "cache/uv"),
            "UV_PYTHON_INSTALL_DIR": str(data / "runtime/python"),
        }
    node = ROOT / ".venv/Lib/site-packages/nodejs_wheel/node.exe"
    return {
        "TALYX_DATA_DIR": str(data),
        "TALYX_RELEASE_LAUNCHER": str(ROOT / "launch.py"),
        "PATH": os.pathsep.join([str(node.parent), str(ROOT / ".venv/Scripts"), os.environ["PATH"]]),
        "PYTHONPATH": os.pathsep.join([str(ROOT), str(ROOT / "sdk")]),
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "UV_CACHE_DIR": str(data / "cache/uv"),
        "UV_PYTHON_INSTALL_DIR": str(data / "runtime/python"),
    }


def main(data, *, on_ready=None):
    os.chdir(ROOT)
    os.environ.update(_environment(data))
    from host.desktop.__main__ import main as desktop
    from host.desktop.instance import HostInstance

    if sys.argv[1:] == ["--uninstall"]:
        from host.desktop.settings import LoginStartup

        LoginStartup(data).configure(False)
        if sys.platform == "win32":
            from host.notifications.aumid import unregister_aumid

            unregister_aumid()
        return
    if HostInstance.running(data):
        desktop(on_ready=on_ready)
        return
    backend_port = pick_backend_port()
    url = f"http://127.0.0.1:{backend_port}/"
    sys.argv.extend(["--ui-url", url, "--backend-port", str(backend_port)])
    desktop(on_ready=on_ready)


def run_launcher(argv):
    data, desktop_args = launch_arguments(argv)
    data.mkdir(parents=True, exist_ok=True)
    log = data / "desktop.log"
    is_pythonw = os.name == "nt" and Path(sys.executable).name.lower() == "pythonw.exe"
    log_handle = _configure_stdio(log)
    lifecycle = {"started": False, "desktop": None}

    def on_ready(desktop_instance):
        lifecycle["started"] = True
        lifecycle["desktop"] = desktop_instance

    try:
        sys.argv[1:] = desktop_args
        main(data, on_ready=on_ready)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else (1 if exc.code else 0)
        if code:
            desktop_instance = lifecycle["desktop"]
            quitting = bool(desktop_instance is not None and desktop_instance.quitting)
            _notify_exit_failure(log, is_pythonw=is_pythonw, started=lifecycle["started"], quitting=quitting)
        raise
    except Exception:
        traceback.print_exc()
        if log_handle is not None:
            log_handle.flush()
        desktop_instance = lifecycle["desktop"]
        quitting = bool(desktop_instance is not None and desktop_instance.quitting)
        _notify_exit_failure(log, is_pythonw=is_pythonw, started=lifecycle["started"], quitting=quitting)
        sys.exit(1)
    finally:
        if log_handle is not None:
            log_handle.close()


if __name__ == "__main__":
    run_launcher(sys.argv[1:])
