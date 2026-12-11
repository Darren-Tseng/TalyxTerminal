"""Republish the two macOS wheels that cannot find their OpenMP runtime.

lightgbm 4.6.0 and xgboost 3.4.1 link `@rpath/libomp.dylib` and name only Homebrew's libomp
(`/opt/homebrew/opt/libomp/lib`, `/opt/local/lib/libomp`) in their rpaths, so importing them on a Mac without
Homebrew fails `Library not loaded: @rpath/libomp.dylib`. A packaged app cannot install Homebrew, so both wheels
are republished as build `1talyx` with the LLVM OpenMP runtime that scikit-learn's wheel already bundles:
`libomp.dylib` at the wheel root (installed as `site-packages/libomp.dylib`), and the `@loader_path/../..`
rpath that names it. The dylibs are re-signed ad hoc because install_name_tool changes their signature.

The versions stay the same, so `research-macos.pins.txt` names the local wheel by URL and the dependency graph
does not move; Windows keeps the official wheels. Re-run whenever either upstream wheel changes.

Run from the repository root on macOS with Xcode's command line tools:
    python scripts/build_openmp_wheels.py
"""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / "modules" / "quant" / "runtime"
# The dylib the macOS wheels load by rpath travels at the wheel root, which installs it as site-packages/libomp.dylib.
LIBOMP = "libomp.dylib"
# Both wheels sit one folder below site-packages (lightgbm/lib, xgboost/lib), so the same relative rpath names it.
RPATH = "@loader_path/../.."
OPENMP = {"license": "licenses/llvm-openmp-LICENSE.txt",
          "wheel": "scikit_learn-1.9.1-cp312-cp312-macosx_12_0_arm64.whl",
          "sha256": "8c14ce41d561f7749f990b41d6703fe02c4669fbc485e598e069e0a1967b488e",
          "member": "sklearn/.dylibs/libomp.dylib"}
WHEELS = {
    "lightgbm": {"project": "lightgbm", "version": "4.6.0", "filename": "lightgbm-4.6.0-py3-none-macosx_12_0_arm64.whl",
                 "sha256": "2dafd98d4e02b844ceb0b61450a660681076b1ea6c7adb8c566dfd66832aafad", "dylib": "lightgbm/lib/lib_lightgbm.dylib"},
    "xgboost": {"project": "xgboost", "version": "3.4.1", "filename": "xgboost-3.4.1-py3-none-macosx_12_0_arm64.whl",
                "sha256": "a7afd7dbace0951c93aa85ffe046e54bc40893f5b51cd3e7991eb157bf9c7c7c", "dylib": "xgboost/lib/libxgboost.dylib"},
}


def fetch(project, version, filename, sha256):
    """A pinned wheel's bytes from PyPI, the digest checked against the pinned one."""
    metadata = json.load(urllib.request.urlopen(f"https://pypi.org/pypi/{project}/{version}/json", timeout=60))
    artifact = next((item for item in metadata["urls"] if item["filename"] == filename), None)
    if artifact is None:
        raise SystemExit(f"PyPI has no {filename}")
    content = urllib.request.urlopen(artifact["url"], timeout=300).read()
    if hashlib.sha256(content).hexdigest() != sha256:
        raise SystemExit(f"{filename} does not match its pinned digest")
    return content


def signed(payload, member):
    """The dylib with the rpath to the root libomp, re-signed ad hoc: install_name_tool changes its signature."""
    with tempfile.TemporaryDirectory(prefix="openmp-wheel-") as scratch:
        dylib = Path(scratch) / Path(member).name
        dylib.write_bytes(payload[member])
        subprocess.run(["install_name_tool", "-add_rpath", RPATH, str(dylib)], check=True, capture_output=True)
        subprocess.run(["codesign", "--force", "--sign", "-", str(dylib)], check=True, capture_output=True)
        return dylib.read_bytes()


def republish(name, spec, libomp):
    """The official wheel plus one root libomp.dylib and the rpath that names it, under build tag 1talyx."""
    upstream = fetch(spec["project"], spec["version"], spec["filename"], spec["sha256"])
    with zipfile.ZipFile(io.BytesIO(upstream)) as archive:
        payload = {entry: archive.read(entry) for entry in archive.namelist() if not entry.endswith("/")}
    payload[spec["dylib"]] = signed(payload, spec["dylib"])
    payload[LIBOMP] = libomp
    record = next(entry for entry in payload if entry.endswith(".dist-info/RECORD"))
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\n")
    for entry, content in sorted(payload.items()):
        if entry != record:
            writer.writerow([entry, "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(content).digest()).decode().rstrip("="), len(content)])
    writer.writerow([record, "", ""])
    payload[record] = output.getvalue().encode()
    parts = spec["filename"][: -len(".whl")].split("-")
    filename = "-".join([*parts[:2], "1talyx", *parts[2:]]) + ".whl"
    target = RUNTIME / "wheels" / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for entry, content in sorted(payload.items()):
            info = zipfile.ZipInfo(entry, (2026, 12, 11, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, content)
    print(f"{filename}: {target.stat().st_size} bytes", flush=True)
    return {"version": spec["version"], "path": "wheels/" + filename, "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
            "upstream": spec["filename"], "upstreamSha256": spec["sha256"], "libompSha256": hashlib.sha256(libomp).hexdigest()}


def main():
    if sys.platform != "darwin":
        raise SystemExit("These are macOS wheels; run this on macOS with Xcode's command line tools.")
    for tool in ("install_name_tool", "codesign"):
        if shutil.which(tool) is None:
            raise SystemExit(f"{tool} is missing; install Xcode's command line tools (xcode-select --install)")
    with zipfile.ZipFile(io.BytesIO(fetch("scikit-learn", "1.9.1", OPENMP["wheel"], OPENMP["sha256"]))) as archive:
        libomp = archive.read(OPENMP["member"])
    identity = json.loads((RUNTIME / "identity.json").read_text(encoding="utf-8"))
    for name, spec in WHEELS.items():
        identity[name] = republish(name, spec, libomp)
    identity["openmp"] = {"license": OPENMP["license"], "source": {"wheel": OPENMP["wheel"], "sha256": OPENMP["sha256"], "member": OPENMP["member"]},
                          "libompSha256": hashlib.sha256(libomp).hexdigest()}
    (RUNTIME / "identity.json").write_text(json.dumps(identity, indent=2), encoding="utf-8", newline="\n")
    print("identity.json updated", flush=True)


if __name__ == "__main__":
    main()
