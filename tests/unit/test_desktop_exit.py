"""macOS desktop exit: leave through os._exit after cleanup instead of waiting on pywebview bridge threads."""

from __future__ import annotations

import logging
import subprocess
import sys
import textwrap
from pathlib import Path
from types import SimpleNamespace

import pytest

from host.desktop import __main__ as desktop_entry

REPO = Path(__file__).resolve().parents[2]

# pywebview answers a JS API call on a non-daemon worker thread and returns the result through window.evaluate_js.
# A window destroyed by quit never completes that call, so the worker blocks forever and plain interpreter shutdown
# waits on it. The child process mimics that thread and must still exit promptly through run_main.
_BLOCKED_BRIDGE_CHILD = textwrap.dedent(
    """
    import sys
    import threading
    import types

    from host.desktop import __main__ as entry

    def fake_main(on_ready=None):
        threading.Thread(target=threading.Event().wait, name="pywebview-bridge-call").start()
        raise SystemExit(0)

    entry.main = fake_main
    if sys.platform != "darwin":
        entry.sys = types.SimpleNamespace(platform="darwin", stdout=sys.stdout, stderr=sys.stderr)
    entry.run_main()
    """
)


def test_macos_run_main_exits_despite_a_blocked_non_daemon_bridge_thread():
    result = subprocess.run(
        [sys.executable, "-c", _BLOCKED_BRIDGE_CHILD],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    ("outcome", "expected"),
    [(None, 0), (SystemExit(), 0), (SystemExit(0), 0), (SystemExit(3), 3), (SystemExit("fatal"), 1)],
)
def test_run_main_flushes_and_leaves_macos_with_the_main_exit_code(monkeypatch, outcome, expected):
    flushes: list[str] = []
    exits: list[int] = []
    seen: list[object] = []

    class Stream:
        def __init__(self, name: str):
            self.name = name

        def flush(self) -> None:
            flushes.append(self.name)

    class Handler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            pass

        def flush(self) -> None:
            flushes.append("handler")

    def fake_main(on_ready=None):
        seen.append(on_ready)
        if outcome is not None:
            raise outcome

    monkeypatch.setattr(desktop_entry, "sys", SimpleNamespace(platform="darwin", stdout=Stream("stdout"), stderr=Stream("stderr")))
    monkeypatch.setattr(desktop_entry.logging.getLogger(), "handlers", [Handler()])
    monkeypatch.setattr(desktop_entry, "main", fake_main)
    monkeypatch.setattr(desktop_entry, "os", SimpleNamespace(_exit=exits.append))

    ready = object()
    desktop_entry.run_main(on_ready=ready)

    assert exits == [expected]
    assert seen == [ready]
    assert flushes == ["handler", "stdout", "stderr"]


def test_run_main_keeps_system_exit_outside_macos(monkeypatch):
    exits: list[int] = []
    seen: list[object] = []

    def fake_main(on_ready=None):
        seen.append(on_ready)
        raise SystemExit(3)

    monkeypatch.setattr(desktop_entry, "sys", SimpleNamespace(platform="linux", stdout=None, stderr=None))
    monkeypatch.setattr(desktop_entry, "main", fake_main)
    monkeypatch.setattr(desktop_entry, "os", SimpleNamespace(_exit=exits.append))

    with pytest.raises(SystemExit) as error:
        desktop_entry.run_main()

    assert error.value.code == 3
    assert exits == []
    assert len(seen) == 1


def test_the_release_launcher_runs_the_desktop_through_run_main(monkeypatch, tmp_path):
    from host.desktop import instance as desktop_instance
    from installer import launch

    calls: list[object] = []

    def fake_run_main(*, on_ready=None):
        calls.append(on_ready)

    monkeypatch.setattr(desktop_entry, "run_main", fake_run_main)
    monkeypatch.setattr(launch.os, "chdir", lambda _path: None)
    monkeypatch.setattr(launch, "_environment", lambda _data: {})
    monkeypatch.setattr(launch.sys, "argv", ["launch.py"])
    monkeypatch.setattr(launch, "pick_backend_port", lambda: 8751)
    monkeypatch.setattr(desktop_instance.HostInstance, "running", lambda _data: None)

    ready = lambda _desktop: None  # noqa: E731
    launch.main(tmp_path, on_ready=ready)

    assert calls == [ready]
