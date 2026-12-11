"""Generate the deep-learning locks: a platform's research lock plus one PyTorch build.

Run from the repository root:  python modules/quant/runtime/build_deep_locks.py [--platform macos|windows] [cpu cuda]

The platform installs with `uv --no-config pip sync --require-hashes`, which only knows PyPI, so the
locks carry no index lines; packages PyPI lacks are written as one direct wheel URL with one hash.

Each lock is named after the platform's research lock: the unsuffixed `deep-<variant>.lock` are the
Windows ones and `deep-<variant>-macos.lock` the macOS ones. macOS has no CUDA build (there is no
NVIDIA driver) and its PyPI torch 2.15.0 wheel is the CPU build itself, tagged cp312 macosx_14_0
arm64, so the macOS lock is resolved for deployment target 14.0 like the macOS research lock.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
IDENTITY = HERE / "deep.identity.json"
# Per platform: the wheel tag its research identity is recorded under, what uv resolves for, the binary tags a wheel
# downloaded from the PyTorch index may carry, the lock-name suffix (the convention the research locks use), the
# variants that exist there, where a scratch interpreter lives, and the PyTorch index each variant comes from
# (None: PyPI).
PLATFORMS = {
    "windows": {"tag": "win_amd64", "resolve": "windows", "bin": ("Scripts", "python.exe"),
                "tokens": ("cp312-cp312-win_amd64", "none-win_amd64", "none-any"),
                "suffix": "", "variants": ("cpu", "cuda"),
                "indexes": {"cpu": "https://download.pytorch.org/whl/cpu", "cuda": "https://download.pytorch.org/whl/cu132"}},
    "macos": {"tag": "macosx_11_0_arm64", "resolve": "aarch64-apple-darwin", "bin": ("bin", "python"),
              "tokens": ("cp312-cp312-macosx_14_0_arm64", "cp312-cp312-macosx_11_0_arm64", "none-macosx_14_0_arm64", "none-any"),
              "suffix": "-macos", "variants": ("cpu",), "indexes": {"cpu": None}, "target": "14.0"},
}
DEFAULT_PLATFORM = "macos" if sys.platform == "darwin" else "windows"
SCOPE = "Deep learning models: the research environment's packages plus one PyTorch build, chosen from the devices the machine has."
RULE = ("Each lock is its platform's research lock plus one PyTorch build. Windows keeps the unsuffixed locks, resolved "
        "from the PyTorch CPU and CUDA 13.2 indexes; macOS has only the CPU build, because its PyPI torch 2.15.0 wheel is "
        "that build, and writes deep-cpu-macos.lock. Regenerate with modules/quant/runtime/build_deep_locks.py --platform "
        "<platform> whenever that platform's research pins change; the locks carry no index lines, and packages PyPI lacks "
        "are written as one direct wheel URL with one hash.")
# Scratch environments a dry-run sync needs; kept alive until the process ends so TemporaryDirectory can clean them.
SCRATCH = []


def run(command, env=None):
    return subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=ROOT, env=env)


def names(platform):
    """The variants a platform has: the .in file that pins the build and the .lock generated from it."""
    return {name: (HERE / f"deep-{name}{platform['suffix']}.in", HERE / f"deep-{name}{platform['suffix']}.lock")
            for name in platform["variants"]}


def torch_version(source):
    for line in source.read_text(encoding="utf-8").splitlines():
        if line.strip().lower().startswith("torch=="):
            return line.strip().split("==", 1)[1]
    raise SystemExit(f"{source.name} pins no torch build")


def strip_indexes(text):
    return "".join(line for line in text.splitlines(True) if not line.startswith(("--index-url", "--extra-index-url", "--find-links")))


def scratch_python(uv, platform):
    """A throwaway interpreter for the dry-run sync that checks the lock: only PyTorch-index generations need one."""
    scratch = tempfile.TemporaryDirectory(prefix="deep-locks-")
    SCRATCH.append(scratch)
    venv = Path(scratch.name) / "venv"
    made = run([uv, "venv", "--python", "3.12", str(venv)])
    if made.returncode:
        raise SystemExit(made.stderr[-1000:])
    return venv.joinpath(*platform["bin"])


def direct(uv, lock, index, python, tokens):
    """Rewrite packages PyPI lacks as direct wheel URLs until a dry-run sync resolves."""
    for _ in range(40):
        out = run([uv, "--no-config", "pip", "sync", "--dry-run", "--python", python, "--require-hashes", str(lock)])
        text = out.stdout + out.stderr
        found = re.search(r"there is no version of ([A-Za-z0-9_.\-]+)==(\S+?)(?: and|,)", text)
        if not found:
            if out.returncode:
                raise SystemExit(f"{lock.name}: dry-run still fails\n{text[-1500:]}")
            return
        name, version = found.group(1), found.group(2)
        page = urllib.request.urlopen(f"{index}/{name.lower().replace('_', '-')}/", timeout=60).read().decode()
        stem = re.sub(r"[-.]", "_", name)
        files = re.findall(r'href="([^"#]*?/(' + re.escape(stem) + "-" + re.escape(version.replace("+", "%2B")) + r'-[^"#]*?\.whl))#sha256=([0-9a-f]+)', page, re.I)
        picks = [f for f in files if any(tag in f[1] for tag in tokens)]
        if not picks:
            raise SystemExit(f"no {tokens[0]} wheel for {name} {version} at {index}")
        href, _, digest = picks[0]
        url = href if href.startswith("http") else "https://download.pytorch.org" + href
        body = lock.read_text(encoding="utf-8")
        block = re.search(r"(?ms)^" + re.escape(name) + "==" + re.escape(version) + r" \\\n((?:    --hash=\S+(?: \\)?\n)+)", body)
        if not block:
            raise SystemExit(f"{name}=={version} not found in {lock.name}")
        body = body.replace(block.group(0), f"{name} @ {url} \\\n    --hash=sha256:{digest}\n")
        lock.write_text(body, encoding="utf-8", newline="\n")
        print("direct:", name, version, flush=True)


def build(uv, platform, name):
    source, lock = names(platform)[name]
    if not source.is_file():
        raise SystemExit(f"{source.name} does not exist; write the input that pins this platform's research lock plus torch")
    index = platform["indexes"][name]
    command = [uv, "pip", "compile", source.relative_to(ROOT).as_posix(), "--python-version", "3.12",
               "--python-platform", platform["resolve"], "--generate-hashes"]
    if index:
        command += ["--index", index, "--index-strategy", "unsafe-best-match"]
    command += ["-o", lock.relative_to(ROOT).as_posix()]
    env = {**os.environ, "MACOSX_DEPLOYMENT_TARGET": platform["target"]} if "target" in platform else None
    done = run(command, env=env)
    if done.returncode:
        raise SystemExit(done.stderr[-2000:])
    body = strip_indexes(lock.read_text(encoding="utf-8"))
    lock.write_text(body, encoding="utf-8", newline="\n")
    if index:
        direct(uv, lock, index, scratch_python(uv, platform), platform["tokens"])
    if not re.search(r"(?m)^torch(?:==| @ )", body):
        raise SystemExit(f"{lock.name} resolved no torch build")
    print(f"{lock.name}: {lock.stat().st_size} bytes, torch {torch_version(source)}", flush=True)


def write_identity():
    """Record the locks that exist, per platform: what to install and which torch build it is."""
    platforms = {}
    for platform in PLATFORMS.values():
        builds = {}
        for name, (source, lock) in names(platform).items():
            if lock.is_file() and source.is_file():
                builds[name] = {"lock": lock.name, "torch": torch_version(source)}
        if builds:
            platforms[platform["tag"]] = builds
    IDENTITY.write_text(json.dumps({"python": "3.12", "scope": SCOPE, "platforms": platforms, "rule": RULE}, indent=2) + "\n",
                        encoding="utf-8", newline="\n")


def main():
    parser = argparse.ArgumentParser(description="Generate the deep-learning locks of a platform.")
    parser.add_argument("--platform", choices=sorted(PLATFORMS), default=DEFAULT_PLATFORM,
                        help="Which platform's locks to generate and record (default: this checkout's)")
    parser.add_argument("--uv", default=None, help="uv binary (the workspace's .tools/bin/uv)")
    parser.add_argument("variants", nargs="*", help="Variants to regenerate (default: the platform's own)")
    args = parser.parse_args()
    uv = args.uv or shutil.which("uv")
    if uv is None:
        raise SystemExit("uv is not on PATH; pass --uv")
    platform = PLATFORMS[args.platform]
    chosen = args.variants or list(platform["variants"])
    unknown = [name for name in chosen if name not in platform["variants"]]
    if unknown:
        raise SystemExit(f"{args.platform} has no {'/'.join(unknown)} PyTorch build; it has {', '.join(platform['variants'])}")
    for name in chosen:
        build(uv, platform, name)
    write_identity()
    print(IDENTITY.name, "written", flush=True)


if __name__ == "__main__":
    main()
