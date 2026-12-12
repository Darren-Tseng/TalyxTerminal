"""Apply the two approved presentation/calendar patches to fixed native wheels.

The Qlib wheel is built from the recorded v0.9.8 commit by `modules/quant/runtime/build_qlib_upstream.py` with the
platform's own compiler (MSVC on Windows, clang on macOS); this recipe reuses that wheel, patches it and retains
upstream metadata. The research locks are resolved per platform: the unsuffixed `research.pins.txt` / `research.lock`
are the Windows ones, and `--platform macos` writes `research-macos.*` from the same pinned dependency set minus the
Windows-only packages, pointing lightgbm and xgboost at the builds `scripts/build_openmp_wheels.py` republished with
the OpenMP runtime their macOS wheels expect.
"""
from __future__ import annotations

import argparse
import base64
import csv
import difflib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / "modules/quant/runtime"

# Per platform: the binary tag that selects the upstream/patched wheel, the uv resolution platform, and the research
# pins/lock names. The unsuffixed names stay the Windows ones so an existing checkout keeps resolving.
PLATFORMS = {
    "windows": {"tag": "win_amd64", "uv": "windows", "pins": "research.pins.txt", "lock": "research.lock"},
    # The macOS floor comes from the pinned research packages: Open Source Risk Engine 1.8.16.0 ships its cp312 arm64
    # wheel as macosx_14_0 and uv resolves aarch64-apple-darwin for macOS 13.0, so the lock asks for 14.0 explicitly.
    "macos": {"tag": "macosx_11_0_arm64", "uv": "aarch64-apple-darwin", "pins": "research-macos.pins.txt", "lock": "research-macos.lock", "target": "14.0"},
}
# Pinned dependencies that only exist on Windows (the platform's own IPC/console/colouring packages).
WINDOWS_ONLY = {"pywin32", "pywinpty", "win32-setctime"}


def current_platform():
    """The platform this checkout is running on, named as in PLATFORMS."""
    return "macos" if sys.platform == "darwin" else "windows"


def bundled_uri(path):
    """Repository-relative wheel reference; Quant resolves it against the checkout."""
    return "file:./" + quote(Path(path).resolve().relative_to(ROOT).as_posix(), safe="/")


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError(f"The fixed upstream patch context differs: {old!r}")
    return source.replace(old, new)


def qlib_patch(source):
    source = replace_once(source, "def _calculate_report_data(df: pd.DataFrame) -> pd.DataFrame:", "def _calculate_report_data(df: pd.DataFrame, time_format='%Y-%m-%d') -> pd.DataFrame:")
    source = replace_once(source, 'df.index.strftime("%Y-%m-%d")', "df.index.strftime(time_format)")
    source = replace_once(source, "def _report_figure(df: pd.DataFrame) -> [list, tuple]:", "def _report_figure(df: pd.DataFrame, time_format='%Y-%m-%d') -> [list, tuple]:")
    source = replace_once(source, "report_df = _calculate_report_data(df)", "report_df = _calculate_report_data(df, time_format=time_format)")
    source = replace_once(source, "def report_graph(report_df: pd.DataFrame, show_notebook: bool = True) -> [list, tuple]:", "def report_graph(report_df: pd.DataFrame, show_notebook: bool = True, time_format='%Y-%m-%d') -> [list, tuple]:")
    return replace_once(source, "fig_list = _report_figure(report_df)", "fig_list = _report_figure(report_df, time_format=time_format)")


def qlib_tcts_patch(source):
    source = replace_once(
        source,
        'self.device = torch.device("cuda:%d" % (GPU) if torch.cuda.is_available() else "cpu")',
        'self.device = torch.device("cuda:%d" % (GPU) if torch.cuda.is_available() and GPU >= 0 else "cpu")',
    )
    return replace_once(
        source,
        "self.use_gpu = torch.cuda.is_available()",
        "self.use_gpu = torch.cuda.is_available() and GPU >= 0",
    )


def qlib_adarnn_patch(source):
    source = replace_once(source, '        os.environ["CUDA_VISIBLE_DEVICES"] = str(GPU)\n', "")
    return replace_once(
        source,
        'res["mse"] = -(pred["label"] - pred["score"]).mean()',
        'res["mse"] = -((pred["label"] - pred["score"]) ** 2).mean()',
    )


def qlib_tra_patch(source):
    source = replace_once(
        source,
        '        memory_mode="sample",\n    ):',
        '        memory_mode="sample",\n        GPU=None,\n    ):',
    )
    source = replace_once(
        source,
        "        self.transport_fn = transport_daily if self.use_daily_transport else transport_sample\n",
        '        self.transport_fn = transport_daily if self.use_daily_transport else transport_sample\n        self.device = torch.device("cuda:%d" % GPU if torch.cuda.is_available() and GPU >= 0 else "cpu") if GPU is not None else torch.device(device)\n',
    )
    source = replace_once(source, "self.model = model_class(**self.model_config).to(device)", "self.model = model_class(**self.model_config).to(self.device)")
    source = replace_once(source, "self.tra = TRA(self.model.output_size, **self.tra_config).to(device)", "self.tra = TRA(self.model.output_size, **self.tra_config).to(self.device)")
    old_batch = 'data, state, label, count = batch["data"], batch["state"], batch["label"], batch["daily_count"]'
    new_batch = 'data, state, label, count = batch["data"].to(self.device), batch["state"].to(self.device), batch["label"].to(self.device), batch["daily_count"]'
    if source.count(old_batch) != 2:
        raise ValueError(f"Expected 2 TRA batch extractions, found {source.count(old_batch)}")
    return source.replace(old_batch, new_batch)


def qlib_dataset_patch(source):
    source = replace_once(source, "def _to_tensor(x):", "def _to_tensor(x, target_device=None):")
    source = replace_once(
        source,
        "return torch.tensor(x, dtype=torch.float, device=device)  # pylint: disable=E1101",
        "return torch.tensor(x, dtype=torch.float, device=device if target_device is None else target_device)  # pylint: disable=E1101",
    )
    source = replace_once(
        source,
        "        input_size=None,\n        **kwargs,",
        "        input_size=None,\n        device=None,\n        **kwargs,",
    )
    source = replace_once(
        source,
        "        self.input_size = input_size\n",
        "        self.input_size = input_size\n        self.device = device\n",
    )
    source = replace_once(source, "data = _to_tensor(np.stack(data))", 'data = _to_tensor(np.stack(data), getattr(self, "device", None))')
    source = replace_once(source, "state = _to_tensor(np.stack(state))", 'state = _to_tensor(np.stack(state), getattr(self, "device", None))')
    return replace_once(source, "label = _to_tensor(np.stack(label))", 'label = _to_tensor(np.stack(label), getattr(self, "device", None))')


def qlib_add_patch(source):
    return replace_once(
        source,
        "        for k in keys:\n            vs = [m[k] for m in metrics_list]\n            metrics[k] = sum(vs) / len(vs)\n",
        '        for k in keys:\n            vs = [m[k] for m in metrics_list if np.isfinite(m[k])]\n            metrics[k] = float(np.mean(vs)) if vs else float("nan")\n',
    )


def alphalens_performance(source):
    source = replace_once(source, "def factor_alpha_beta(\n    factor_data,\n    returns=None,\n    demeaned=True,\n    group_adjust=False,\n    equal_weight=False,\n):", "def factor_alpha_beta(\n    factor_data,\n    returns=None,\n    demeaned=True,\n    group_adjust=False,\n    equal_weight=False,\n    annualization=252,\n):")
    return replace_once(source, 'pd.Timedelta("252Days") / pd.Timedelta(period)', 'pd.Timedelta(days=annualization) / pd.Timedelta(period)')


def alphalens_tears(source):
    source = replace_once(source, "def create_summary_tear_sheet(factor_data, long_short=True, group_neutral=False):", "def create_summary_tear_sheet(factor_data, long_short=True, group_neutral=False, annualization=252):")
    for name in ("returns", "full"):
        source = replace_once(source, f"def create_{name}_tear_sheet(\n    factor_data, long_short=True, group_neutral=False, by_group=False\n):", f"def create_{name}_tear_sheet(\n    factor_data, long_short=True, group_neutral=False, by_group=False, annualization=252\n):")
    source = replace_once(source, "factor_data, demeaned=long_short, group_adjust=group_neutral\n    )", "factor_data, demeaned=long_short, group_adjust=group_neutral, annualization=annualization\n    )")
    source = replace_once(source, "factor_data, factor_returns, long_short, group_neutral\n    )", "factor_data, factor_returns, long_short, group_neutral, annualization=annualization\n    )")
    return replace_once(source, "factor_data, long_short, group_neutral, by_group, set_context=False\n    )", "factor_data, long_short, group_neutral, by_group, annualization=annualization, set_context=False\n    )")


def patched_wheel(upstream, modifications):
    with zipfile.ZipFile(upstream) as archive:
        payload = {name: archive.read(name) for name in archive.namelist() if not name.endswith("/")}
    patches = []
    for name, transform in modifications.items():
        original = payload[name].decode("utf-8").replace("\r\n", "\n")
        changed = transform(original)
        compile(changed, name, "exec")
        payload[name] = changed.encode()
        patches.extend(difflib.unified_diff(original.splitlines(True), changed.splitlines(True), fromfile="a/" + name, tofile="b/" + name))
    record = next(name for name in payload if name.endswith(".dist-info/RECORD"))
    output = io.StringIO(newline="")
    writer = csv.writer(output, lineterminator="\n")
    for name, content in sorted(payload.items()):
        if name != record:
            writer.writerow([name, "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(content).digest()).decode().rstrip("="), len(content)])
    writer.writerow([record, "", ""])
    payload[record] = output.getvalue().encode()
    parts = upstream.name.split("-")
    filename = "-".join([*parts[:2], "1talyx", *parts[2:]])
    target = RUNTIME / "wheels" / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in sorted(payload.items()):
            entry = zipfile.ZipInfo(name, (2026, 10, 11, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o644 << 16
            archive.writestr(entry, content)
    (RUNTIME / "patches").mkdir(exist_ok=True)
    record = RUNTIME / "patches" / (parts[0] + ".patch")
    text = "".join(patches)
    # Keep the committed file when only its line endings would change (the Windows-era record used CRLF).
    if not record.is_file() or record.read_text(encoding="utf-8").replace("\r\n", "\n") != text:
        record.write_text(text, encoding="utf-8", newline="\n")
    return {"path": "wheels/" + filename, "sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "upstreamSha256": hashlib.sha256(upstream.read_bytes()).hexdigest()}


def platform_identity(previous):
    """The identity with a per-platform Qlib wheel and build record, adopting the flat single-platform record of the
    Windows-only era instead of dropping the identity of the wheels that are already committed."""
    if "platforms" in previous.get("qlib", {}):
        return previous
    for key in ("qlib", "source"):
        if key not in previous:
            previous[key] = {}
    identity = {**previous, "qlib": {"platforms": {}}, "source": {"builds": {}}}
    if "path" in previous["qlib"]:
        identity["qlib"]["platforms"]["win_amd64"] = {key: previous["qlib"][key] for key in ("path", "sha256", "upstreamSha256") if key in previous["qlib"]}
        record = {key: value for key, value in previous["source"].items() if key not in {"commit", "version", "source_sha256"}}
        if record:
            identity["source"]["builds"]["win_amd64"] = record
    for key in ("commit", "version", "source_sha256"):
        if key in previous["source"]:
            identity["source"][key] = previous["source"][key]
    return identity


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--handoff", type=Path, help="Optional explicit import directory for new upstream materials")
    parser.add_argument("--platform", choices=sorted(PLATFORMS), default=current_platform(), help="Which platform's wheel to publish and which research lock to resolve")
    args = parser.parse_args()
    chosen = PLATFORMS[args.platform]
    handoff = args.handoff.resolve() if args.handoff else RUNTIME
    upstream = RUNTIME / "upstream"
    upstream.mkdir(parents=True, exist_ok=True)
    recorded = json.loads((RUNTIME / "identity.json").read_text())
    qlib_wheel = next(upstream.glob(f"pyqlib*-{chosen['tag']}.whl"), None)
    if args.handoff:
        # The handoff is the build that was just made: it replaces the imported upstream wheel of that platform.
        imported = next((handoff / "wheels").glob(f"pyqlib*-{chosen['tag']}.whl"))
        for stale in upstream.glob(f"pyqlib*-{chosen['tag']}.whl"):
            if stale.name != imported.name:
                stale.unlink()
        shutil.copy2(imported, upstream / imported.name)
        qlib_wheel = upstream / imported.name
    elif qlib_wheel is None:
        raise RuntimeError("Missing upstream Qlib wheel; rebuild with modules/quant/runtime/build_qlib_upstream.py and explicitly import its output with --handoff.")
    alphalens_wheel = upstream / "alphalens_reloaded-0.5.1-py3-none-any.whl"
    if not alphalens_wheel.exists():
        metadata = json.load(urllib.request.urlopen("https://pypi.org/pypi/alphalens-reloaded/0.5.1/json"))
        artifact = next(item for item in metadata["urls"] if item["filename"] == alphalens_wheel.name)
        content = urllib.request.urlopen(artifact["url"]).read()
        assert hashlib.sha256(content).hexdigest() == "1455c630a8a5822bcbc605c08d6ddab37360f27a317c8b64e936be6bc1d50c66"
        alphalens_wheel.write_bytes(content)
    qlib = patched_wheel(
        upstream / qlib_wheel.name,
        {
            "qlib/contrib/report/analysis_position/report.py": qlib_patch,
            "qlib/contrib/model/pytorch_tcts.py": qlib_tcts_patch,
            "qlib/contrib/model/pytorch_adarnn.py": qlib_adarnn_patch,
            "qlib/contrib/model/pytorch_tra.py": qlib_tra_patch,
            "qlib/contrib/data/dataset.py": qlib_dataset_patch,
            "qlib/contrib/model/pytorch_add.py": qlib_add_patch,
        },
    )
    # The Alphalens patch is platform-independent: a platform whose committed wheel still matches its identity reuses
    # it instead of rewriting bytes the other platforms' locks pin.
    recorded_alphalens = recorded.get("alphalens", {})
    committed = RUNTIME / recorded_alphalens["path"] if recorded_alphalens.get("path") else None
    if committed is not None and committed.is_file() and hashlib.sha256(committed.read_bytes()).hexdigest() == recorded_alphalens.get("sha256"):
        alphalens = recorded_alphalens
    else:
        alphalens = patched_wheel(alphalens_wheel, {"alphalens/performance.py": alphalens_performance, "alphalens/tears.py": alphalens_tears})
    if not (upstream / "qlib-v0.9.8.tar.gz").exists():
        shutil.copy2(handoff / "qlib-v0.9.8.tar.gz", upstream / "qlib-v0.9.8.tar.gz")
    # The other engines' entries (skfolio, QuantLib, ORE) are kept as recorded.
    identity = platform_identity(recorded)
    identity.update({"python": "3.12", "qlibCommit": "54355232463878d2eebb91fe0ee5fa7fa1f5976c", "alphalens": alphalens})
    identity["qlib"]["platforms"][chosen["tag"]] = qlib
    receipt = handoff / "qlib-build.json"
    if receipt.is_file():
        built = json.loads(receipt.read_text(encoding="utf-8"))
        identity["source"]["builds"][chosen["tag"]] = {key: value for key, value in built.items() if key not in {"commit", "version", "source_sha256"}}
    (RUNTIME / "identity.json").write_text(json.dumps(identity, indent=2), encoding="utf-8")
    if chosen["pins"] == "research.pins.txt":
        base = (handoff / "research-dependencies.txt").read_text(encoding="utf-8") if (handoff / "research-dependencies.txt").is_file() else (RUNTIME / "research.pins.txt").read_text(encoding="utf-8")
    else:
        # The same pinned dependency set as the Windows lock, minus the packages that only exist there.
        base = (RUNTIME / "research.pins.txt").read_text(encoding="utf-8")
        base = "".join(line for line in base.splitlines(True) if line.split("==")[0].strip() not in WINDOWS_ONLY)
    requirements = [line for line in base.splitlines() if not line.startswith(("pyqlib @", "alphalens-reloaded @"))]
    requirements.append("alphalens-reloaded @ " + bundled_uri(RUNTIME / alphalens["path"]))
    requirements.append("pyqlib @ " + bundled_uri(RUNTIME / qlib["path"]))
    if chosen["tag"] == "macosx_11_0_arm64":
        # lightgbm's and xgboost's macOS wheels look for Homebrew's libomp; scripts/build_openmp_wheels.py republishes
        # them with that runtime inside, and this lock installs those builds (same versions, so nothing else moves).
        for name in ("lightgbm", "xgboost"):
            requirements = [line for line in requirements if line.split("==")[0].strip().lower() != name]
            requirements.append(f"{name} @ " + bundled_uri(RUNTIME / identity[name]["path"]))
    pins = RUNTIME / chosen["pins"]
    pins.write_text("\n".join(requirements) + "\n", encoding="utf-8")
    environment = {**os.environ, "MACOSX_DEPLOYMENT_TARGET": chosen["target"]} if "target" in chosen else None
    # Run from the repository root: file:./ references and the lock header stay relative.
    subprocess.run([shutil.which("uv"), "pip", "compile", pins.relative_to(ROOT).as_posix(), "--python-version", "3.12", "--python-platform", chosen["uv"], "--generate-hashes", "--no-deps", "--output-file", (RUNTIME / chosen["lock"]).relative_to(ROOT).as_posix()], cwd=ROOT, env=environment, check=True)
    print(json.dumps(identity))


if __name__ == "__main__":
    main()
