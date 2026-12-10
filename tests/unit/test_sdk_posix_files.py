"""The SDK's file and PID primitives on POSIX (macOS): an atomic replace a reader can never see through, and the
``os.kill(pid, 0)`` liveness fallback that replaces the Windows handle checks on this platform."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest
from talyx_sdk.atomic import (
    open_shared_read,
    read_bytes_shared,
    read_text_shared,
    replace_atomic,
    write_atomic,
    write_json_atomic,
    write_text_atomic,
)
from talyx_sdk.rest_queue import _pid_alive
from talyx_sdk.uv import _pid_is_alive

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the POSIX branches run on macOS/Linux")


def test_replace_atomic_replaces_the_target_and_consumes_the_source(tmp_path: Path) -> None:
    target = tmp_path / "record.json"
    target.write_text("old", encoding="utf-8")
    source = tmp_path / "record.json.new"
    source.write_text("new", encoding="utf-8")

    replace_atomic(source, target)

    assert target.read_text(encoding="utf-8") == "new"
    assert not source.exists()


def test_write_helpers_create_parents_and_round_trip(tmp_path: Path) -> None:
    target = tmp_path / "nested" / "state.json"
    write_text_atomic(target, "one\ntwo\n")
    assert target.read_text(encoding="utf-8") == "one\ntwo\n"

    write_json_atomic(target, {"count": 2}, sort_keys=True)
    assert read_text_shared(target) == '{"count": 2}'

    binary = tmp_path / "blob.bin"
    write_atomic(binary, b"\x00\x01")
    assert read_bytes_shared(binary) == b"\x00\x01"


def test_a_reader_never_sees_a_half_replaced_file(tmp_path: Path) -> None:
    """POSIX rename gives readers either the old file or the new one: no truncated or mixed content, ever."""
    target = tmp_path / "large.bin"
    first, second = b"A" * 262_144, b"B" * 262_144
    write_atomic(target, first)
    stop = threading.Event()
    failures: list[str] = []

    def reader() -> None:
        while not stop.is_set():
            try:
                with open_shared_read(target, "rb") as stream:
                    data = stream.read()
            except FileNotFoundError:   # only possible before the first write; fail loudly if seen
                failures.append("missing")
                return
            if data not in (first, second):
                failures.append(f"{len(data)} bytes")
                return

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()
    try:
        for index in range(40):
            write_atomic(target, second if index % 2 == 0 else first)
    finally:
        stop.set()
        thread.join(timeout=5)
    assert not failures
    assert target.read_bytes() in (first, second)


def test_open_shared_read_refuses_modes_that_write(tmp_path: Path) -> None:
    path = tmp_path / "f"
    path.write_text("x", encoding="utf-8")
    for mode in ("w", "a", "r+", "rb+"):
        with pytest.raises(ValueError):
            open_shared_read(path, mode)
    assert read_text_shared(path) == "x"


def _dead_pid() -> int:
    """A PID that has exited and been reaped, so ``os.kill(pid, 0)`` must fail."""
    child = subprocess.Popen(["true"])
    child.wait()
    return child.pid


def test_uv_pid_liveness_on_posix(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _pid_is_alive(os.getpid())
    assert not _pid_is_alive(_dead_pid())
    assert not _pid_is_alive(0)
    assert not _pid_is_alive(-1)

    def denied(_pid: int, _signal: int) -> None:
        raise PermissionError("another user's process")

    monkeypatch.setattr(os, "kill", denied)
    assert _pid_is_alive(os.getpid())   # EPERM means the process is there


def test_rest_queue_pid_liveness_on_posix(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _pid_alive("not-a-pid")      # a non-numeric identifier is another process's name, not a PID
    assert _pid_alive(str(os.getpid()))
    assert not _pid_alive(str(_dead_pid()))
    assert not _pid_alive("0")

    def denied(_pid: int, _signal: int) -> None:
        raise PermissionError("another user's process")

    monkeypatch.setattr(os, "kill", denied)
    assert _pid_alive("123456")         # EPERM means the process is there


def test_pid_checks_report_an_unreaped_zombie_as_alive() -> None:
    """Documented POSIX limitation: until its parent reaps it, a zombie still answers signal 0.

    Records that name a process are transient (they are rewritten on the next look, and ``rest_queue`` drops an entry
    once its seen window ends), so macOS keeps the simple ``os.kill(pid, 0)`` check instead of a proc_pidinfo call.
    """
    child = subprocess.Popen(["true"])
    try:
        deadline = threading.Event()
        deadline.wait(0.2)              # the child has exited; nothing has waited for it yet
        assert _pid_is_alive(child.pid)
    finally:
        child.wait()
    assert not _pid_is_alive(child.pid)
