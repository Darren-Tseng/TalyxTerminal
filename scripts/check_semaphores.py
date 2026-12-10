"""How many POSIX semaphore names this machine still has free.

macOS limits named semaphores system-wide (kern.posix.sem.max, 10,000 by default). Python's multiprocessing
uses them for the events, locks and conditions PyneCore's request.security children share, and a process tree
killed with SIGKILL dies together with CPython's resource_tracker - the process that unlinks those names when
the tree ends - so the names stay until the next reboot. Enough interrupted chart test runs then make later ones
fail with "OSError: [Errno 28] No space left on device". Kill a tree with talyx_sdk.jobs.Job.stop (SIGTERM first)
instead.

Run this before and after a test run to see whether the run left names behind. Do not run it while tests run:
it creates names of its own to count them.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys

O_CREAT = 0x0200   # fcntl.h on macOS and Linux


def free_semaphores(limit: int = 10_000) -> int:
    """Create and unlink names until sem_open refuses; returns how many were free."""
    libc = ctypes.CDLL(None, use_errno=True)
    libc.sem_open.restype = ctypes.c_void_p
    libc.sem_open.argtypes = (ctypes.c_char_p, ctypes.c_int, ctypes.c_uint, ctypes.c_uint)
    libc.sem_close.argtypes = (ctypes.c_void_p,)
    libc.sem_unlink.argtypes = (ctypes.c_char_p,)
    failed = ctypes.c_void_p(-1).value
    names: list[bytes] = []
    handles: list[int] = []
    try:
        for index in range(limit):
            name = f"/talyx-sem-probe-{os.getpid()}-{index}".encode()
            handle = libc.sem_open(name, O_CREAT, 0o600, 1)
            if handle == failed or handle is None:
                return index
            names.append(name)
            handles.append(handle)
        return limit
    finally:
        for name in names:
            libc.sem_unlink(name)
        for handle in handles:
            libc.sem_close(handle)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--minimum", type=int, default=100,
                        help="exit non-zero when fewer than this many are free (default 100)")
    parser.add_argument("--json", action="store_true", help="print one JSON object")
    args = parser.parse_args()
    if sys.platform == "win32":
        print("not applicable on Windows: semaphores are handles, not a system-wide name space")
        return 0
    free = free_semaphores()
    if args.json:
        print(json.dumps({"free": free, "minimum": args.minimum}))
    else:
        print(f"{free:,} POSIX semaphore names free")
    if free < args.minimum:
        print(f"fewer than {args.minimum:,} free: reboot (or raise kern.posix.sem.max) before running the chart tests",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
