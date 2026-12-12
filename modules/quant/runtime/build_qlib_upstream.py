"""One isolated Qlib build with the platform's own compiler.

MSVC on Windows (sources pinned by tools/native-build/prepare.py), clang against the installed Xcode SDK on macOS. The
source is the recorded v0.9.8 commit; the upstream wheel it produces is what scripts/build_research_runtime.py patches
into wheels/. Output goes to output/quant-native-build-<platform>/ and is explicitly imported with --handoff.

macOS builds for deployment target 11.0, the tag of the upstream arm64 wheel: the build interpreter's own deployment
target is whatever macOS release it was compiled on (macOS 27 for a current Homebrew Python), so _PYTHON_HOST_PLATFORM
names the wheel tag and the compiler flags name the same minimum. Without them the wheel only installs on the build
machine's release.
"""
import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
RUNTIME = Path(__file__).resolve().parent
MACOS_TARGET = "11.0"


def platform_name():
    """The platform this build runs on, named as in scripts/build_research_runtime.py."""
    return "macos" if sys.platform == "darwin" else "windows"


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "TALYX-handoff"})
    return urllib.request.urlopen(request, timeout=60).read()


def compiler_environment():
    """The native toolchain environment and what to record about it."""
    env = os.environ.copy()
    env.update({"OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"})
    if sys.platform == "darwin":
        machine = platform.machine() or "arm64"
        env.update({
            "_PYTHON_HOST_PLATFORM": f"macosx-{MACOS_TARGET}-{machine}",
            "CC": f"clang -mmacosx-version-min={MACOS_TARGET}",
            "CXX": f"clang++ -mmacosx-version-min={MACOS_TARGET}",
        })
        return env, f"clang (Xcode SDK, -mmacosx-version-min={MACOS_TARGET}, {machine})"
    tool_root = Path(subprocess.check_output(
        [sys.executable, str(ROOT / "tools/native-build/prepare.py")],
        text=True,
    ).strip())
    msvc = next((tool_root / "msvc/VC/Tools/MSVC").iterdir())
    sdk = tool_root / "microsoft.windows.sdk.cpp/c"
    sdk_lib = tool_root / "microsoft.windows.sdk.cpp.x64/c"
    version = "10.0.26100.0"
    compiler = msvc / "bin/Hostx64/x64"
    assert (compiler / "cl.exe").is_file()
    env.update({
        "PATH": os.pathsep.join([str(compiler), str(sdk / "bin" / version / "x64"), env["PATH"]]),
        "INCLUDE": os.pathsep.join(map(str, [msvc / "include", *[sdk / "Include" / version / name for name in ("ucrt", "shared", "um", "winrt")]])),
        "LIB": os.pathsep.join(map(str, [msvc / "lib/x64", sdk_lib / "Lib" / version / "ucrt/x64", sdk_lib / "Lib" / version / "um/x64"])),
        "DISTUTILS_USE_SDK": "1", "MSSdk": "1",
    })
    return env, f"MSVC {msvc.name} Hostx64/x64 (tools/native-build/assets.lock.json)"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--python", default="3.12", help="Interpreter to build with: the research runtime's version")
    parser.add_argument("--uv", default=shutil.which("uv"), help="uv binary (the workspace's .tools/bin/uv)")
    args = parser.parse_args()
    out = ROOT / "output" / f"quant-native-build-{platform_name()}"
    out.mkdir(parents=True, exist_ok=True)
    identity = json.loads((RUNTIME / "identity.json").read_text(encoding="utf-8"))
    commit = identity["qlibCommit"]
    source = out / "source"
    archive = RUNTIME / "upstream" / "qlib-v0.9.8.tar.gz"
    if not archive.exists():
        archive.write_bytes(fetch(f"https://codeload.github.com/microsoft/qlib/tar.gz/{commit}"))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    assert digest == identity["source"]["source_sha256"]
    source.mkdir(exist_ok=True)
    with tarfile.open(archive) as bundle:
        bundle.extractall(source, filter="data")
    project = source / f"qlib-{commit}"
    env, compiler = compiler_environment()
    env["SETUPTOOLS_SCM_PRETEND_VERSION_FOR_PYQLIB"] = "0.9.8"
    started = time.monotonic()
    command = [args.uv, "build", "--wheel", "--python", args.python, "--out-dir", str(out / "wheels"), str(project)]
    with (out / "qlib-build.log").open("w", encoding="utf-8") as log:
        result = subprocess.run(command, cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
    receipt = {"commit": commit, "version": "0.9.8", "source_sha256": digest, "platform": platform_name(),
               "exit_code": result.returncode, "elapsed_seconds": round(time.monotonic() - started, 2), "compiler": compiler, "wheel": []}
    for path in sorted((out / "wheels").glob("*.whl")):
        receipt["wheel"].append({"file": path.name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    (out / "qlib-build.json").write_text(json.dumps(receipt, indent=2), encoding="utf-8")
    print(json.dumps(receipt), flush=True)
    raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
