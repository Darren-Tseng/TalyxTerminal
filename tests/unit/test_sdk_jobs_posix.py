"""Real-subprocess regression tests for the POSIX branch of ``talyx_sdk.jobs``.

Each test starts a real process tree so the POSIX contract is exercised end to end: ``spawn`` starts the child in
a new session (it is its own process-group leader), ``terminate`` SIGKILLs that whole group, ``ended`` waits for it,
and ``spawn_detached`` starts a process outside the caller's group so it survives another job's termination.
``stop`` ends the group with SIGTERM first, so CPython's multiprocessing resource tracker (which ignores SIGTERM)
unlinks the named semaphores and shared memory its children registered; a plain SIGKILL would kill the tracker too.
The Windows Job Object branch is covered by the platform tests and stays import-safe here.
"""

from __future__ import annotations

import asyncio
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
from talyx_sdk.jobs import Job, spawn, spawn_detached

BASH = shutil.which("bash")

pytestmark = [
    pytest.mark.skipif(os.name != "posix", reason="POSIX process-group job semantics"),
    pytest.mark.skipif(BASH is None, reason="requires bash to build a process tree"),
]

SLEEP_CODE = "import time; time.sleep(30)"


def _state(pid: int) -> str:
    """The ``ps`` state of ``pid``, or '' when the process no longer exists."""
    result = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return result.stdout.strip()


def _present(pid: int) -> bool:
    """Whether ``pid`` still exists. A zombie counts as gone: it holds no resources and runs no code."""
    state = _state(pid)
    return bool(state) and not state.upper().startswith("Z")


def _pids(path: Path) -> list[int]:
    """The pids a tree wrote to ``path``, or [] before/without the file."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    pids = []
    for part in text.split():
        try:
            pids.append(int(part))
        except ValueError:
            pass
    return pids


def _kill_group(pgid: int) -> None:
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        pass


async def _await_pids(path: Path, count: int, seconds: float = 5.0) -> list[int]:
    """Wait until the tree reported its children; the file appears once bash has started both sleeps."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        pids = _pids(path)
        if len(pids) == count:
            return pids
        await asyncio.sleep(0.02)
    raise AssertionError(f"{path} did not report {count} pids within {seconds} s")


async def _await_gone(pid: int, seconds: float = 5.0) -> None:
    deadline = time.monotonic() + seconds
    while _present(pid):
        if time.monotonic() > deadline:
            raise AssertionError(f"process {pid} still present after {seconds} s")
        await asyncio.sleep(0.02)


async def _cleanup_job(process, job) -> None:
    """Never leave a tree behind: kill the group, then reap the direct child if it is still unreaped."""
    if job is not None:
        job.terminate()
    if process is not None and process.returncode is None:
        process.kill()
        try:
            await asyncio.wait_for(process.wait(), timeout=5)
        except TimeoutError:
            pass


def _cleanup_detached(detached: subprocess.Popen | None) -> None:
    if detached is None:
        return
    _kill_group(detached.pid)
    try:
        detached.wait(timeout=5)
    except subprocess.TimeoutExpired:
        detached.kill()
        detached.wait(timeout=5)


def test_spawn_terminate_kills_parent_and_grandchildren(tmp_path):
    """spawn() is its own session/group leader, terminate() SIGKILLs the whole tree and ended() resolves."""
    pid_file = tmp_path / "tree.pids"
    script = (
        "sleep 30 & first=$!; sleep 30 & second=$!; "
        f"printf '%s %s' \"$first\" \"$second\" > {shlex.quote(str(pid_file))}; wait"
    )

    async def scenario():
        process = job = None
        try:
            process, job = await spawn([BASH, "-c", script])
            assert os.getpgid(process.pid) == process.pid, "spawn() child must lead its process group"
            assert os.getsid(process.pid) == process.pid, "spawn() child must lead a new session"
            assert job.alive()
            assert not await job.ended(seconds=0.1), "ended() must not report a live tree as ended"

            grandchildren = await _await_pids(pid_file, 2)
            assert all(_present(pid) for pid in grandchildren), "both sleeps of the tree must run"

            started = time.monotonic()
            job.terminate()
            assert await job.ended(seconds=5), "ended() must resolve once the tree is killed"
            assert time.monotonic() - started < 2.0, "SIGKILL to the group takes effect promptly"
            assert not job.alive()
            for pid in grandchildren:
                await _await_gone(pid)
        finally:
            await _cleanup_job(process, job)

    asyncio.run(scenario())


def test_terminate_reaches_grandchildren_after_parent_exited(tmp_path):
    """A reaped direct child must not make terminate() a no-op: killpg still reaches its surviving group."""
    pid_file = tmp_path / "orphan.pid"
    script = (
        f"sleep 30 & orphan=$!; printf '%s' \"$orphan\" > {shlex.quote(str(pid_file))}; exit 0"
    )

    async def scenario():
        process = job = None
        try:
            process, job = await spawn([BASH, "-c", script])
            assert await process.wait() == 0
            [grandchild] = await _await_pids(pid_file, 1)
            assert _present(grandchild), "the sleep outlives its parent in the same process group"

            job.terminate()   # the leader is reaped, its process group is not
            assert await job.ended(seconds=5)
            await _await_gone(grandchild)
        finally:
            await _cleanup_job(process, job)
            for pid in _pids(pid_file):
                if _present(pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass

    asyncio.run(scenario())


def test_spawn_detached_new_session_survives_another_jobs_terminate():
    """spawn_detached() is a session leader outside the job, so terminating that job leaves it running."""
    async def scenario():
        detached = process = job = None
        try:
            detached = spawn_detached([sys.executable, "-c", SLEEP_CODE])
            assert os.getpgid(detached.pid) == detached.pid, "detached process must lead its process group"
            assert os.getsid(detached.pid) == detached.pid, "detached process must lead a new session"
            assert (
                detached.stdin is None and detached.stdout is None and detached.stderr is None
            ), "spawn_detached() redirects every standard stream to DEVNULL"
            assert _present(detached.pid)

            process, job = await spawn([sys.executable, "-c", SLEEP_CODE])
            job.terminate()
            assert await job.ended(seconds=5)
            assert not job.alive()
            await asyncio.sleep(0.1)
            assert _present(detached.pid), "a detached process is outside the job and must survive terminate()"
        finally:
            await _cleanup_job(process, job)
            _cleanup_detached(detached)

    asyncio.run(scenario())


def test_terminate_and_close_are_safe_after_exit():
    """killpg on a reaped process group raises ProcessLookupError; terminate()/close() must swallow it."""
    async def scenario():
        process, job = await spawn([sys.executable, "-c", "pass"])
        assert await process.wait() == 0
        assert not job.alive()

        started = time.monotonic()
        job.terminate()   # the group is already gone
        job.terminate()
        assert await job.ended(seconds=1)
        job.close()
        job.close()
        assert not job.alive()
        assert time.monotonic() - started < 1.0

    asyncio.run(scenario())


def test_close_does_not_end_a_running_posix_job():
    """close() only releases Windows job handles; on POSIX a running tree is ended by terminate(), not close()."""
    async def scenario():
        process = job = None
        try:
            process, job = await spawn([sys.executable, "-c", SLEEP_CODE])
            job.close()
            assert job.alive(), "close() must not end a running POSIX job"
            assert not await job.ended(seconds=0.1)
            assert process.returncode is None and _present(process.pid)
            job.terminate()
            assert await job.ended(seconds=5)
            assert not job.alive()
        finally:
            await _cleanup_job(process, job)

    asyncio.run(scenario())


def test_stop_lets_the_resource_tracker_unlink_what_the_tree_registered():
    """stop() SIGTERMs the tree first: the multiprocessing resource tracker survives the signal, sees EOF and
    unlinks the names the children registered. SIGKILL (terminate) would kill the tracker too and macOS keeps the
    names until reboot, which is what exhausts kern.posix.sem.max over repeated chart test runs."""
    _posixshmem = pytest.importorskip("_posixshmem")
    code = (
        "import time\n"
        "from multiprocessing import shared_memory\n"
        "memory = shared_memory.SharedMemory(create=True, size=4096)\n"
        "print(memory.name, flush=True)\n"
        "time.sleep(30)\n"
    )
    def canonical(name: str) -> str:
        """macOS's SharedMemory.name carries no leading slash; shm_open needs one."""
        return name if name.startswith("/") else "/" + name

    def exists(name: str) -> bool:
        """Whether the name is still registered with the shared-memory namespace."""
        try:
            descriptor = _posixshmem.shm_open(canonical(name), os.O_RDONLY, 0o600)
        except FileNotFoundError:
            return False
        os.close(descriptor)
        return True

    async def scenario():
        process = job = None
        name = None
        try:
            process, job = await spawn([sys.executable, "-c", code], stdout=asyncio.subprocess.PIPE)
            name = (await asyncio.wait_for(process.stdout.readline(), timeout=5)).decode().strip()
            assert name and exists(name), "the child must have registered the segment before the stop"
            await job.stop(seconds=5)
            assert await job.ended(seconds=1)
            assert not exists(name), "soft stop must leave the resource tracker able to unlink the segment"
        finally:
            await _cleanup_job(process, job)
            if name is not None and exists(name):
                _posixshmem.shm_unlink(canonical(name))

    asyncio.run(scenario())


def test_stop_escalates_to_sigkill_when_the_tree_ignores_sigterm():
    """stop() ends a tree that ignores SIGTERM with SIGKILL once its grace period runs out."""
    code = (
        "import signal, time\n"
        "signal.signal(signal.SIGTERM, lambda *_: None)\n"
        "print('up', flush=True)\n"
        "time.sleep(30)\n"
    )

    async def scenario():
        process = job = None
        try:
            process, job = await spawn([sys.executable, "-c", code], stdout=asyncio.subprocess.PIPE)
            await asyncio.wait_for(process.stdout.readline(), timeout=5)
            started = time.monotonic()
            await job.stop(seconds=0.3)
            assert await asyncio.wait_for(process.wait(), timeout=5) == -signal.SIGKILL
            assert time.monotonic() - started >= 0.3, "the grace period must pass before the SIGKILL"
        finally:
            await _cleanup_job(process, job)

    asyncio.run(scenario())


def test_stop_is_safe_after_the_tree_exited():
    """stop() on a reaped process group is a no-op, like terminate()."""
    async def scenario():
        process, job = await spawn([sys.executable, "-c", "pass"])
        assert await process.wait() == 0
        await job.stop(seconds=0.5)
        assert not job.alive()
        assert await job.ended(seconds=1)
        job.close()

    asyncio.run(scenario())



def test_stop_tolerates_a_group_member_exiting_while_it_polls(monkeypatch):
    """killpg(pid, 0) can answer EPERM for a moment while a member of the group exits; stop must keep waiting
    instead of failing the shutdown (this raced in the chart request tests)."""
    class FakeProcess:
        pid = 424242

        async def wait(self):
            return 0

    calls = []

    def flaky_killpg(pgid, number):
        calls.append(number)
        if number != 0:
            return None
        if calls.count(0) < 3:
            raise PermissionError(1, "Operation not permitted")
        raise ProcessLookupError

    monkeypatch.setattr("talyx_sdk.jobs.os.killpg", flaky_killpg)
    asyncio.run(Job(FakeProcess()).stop(seconds=1))
    assert calls[0] == signal.SIGTERM
    assert calls.count(0) == 3

