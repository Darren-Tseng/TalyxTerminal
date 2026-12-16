"""Build TALYX for macOS: the .app bundle, the update archive and the DMG.

The bundle is self-contained: an embedded CPython distribution lives in the bundle itself
("Contents/MacOS/python" with its standard library and every installed package under "Contents/lib"), and the
program is the same committed tree the Windows installer stages ("git archive"), with the compiled frontend, the
locked dependencies from "uv.lock". Nothing outside the bundle is needed at
runtime, so the app can be moved anywhere and the update archive can replace it as a whole.

Layout::

    TALYX.app/Contents/
      Info.plist                    CFBundleIdentifier, version, icon, minimum macOS
      PkgInfo
      MacOS/TALYX                   small launcher: execs MacOS/python with Resources/launch.py
      MacOS/python                  the embedded interpreter
      MacOS/uv, MacOS/basedpyright-langserver, ...   the environment's console scripts (portable shims)
      lib/python3.13/               standard library and site-packages
      Frameworks/libomp.dylib       Homebrew OpenMP runtime LightGBM/XGBoost link, embedded and relinked
      Resources/AppIcon.icns
      Resources/launch.py
      Resources/host, Resources/modules, Resources/web/dist, Resources/sdk, Resources/pyproject.toml, ...
      Resources/build.json          what this build is (version, commit, interpreter)

Why embedded rather than a venv: the running process must be an executable inside "Contents/MacOS" for macOS to
resolve the app bundle ("NSBundle.mainBundle"), which is what notification permission and the app's identity are
based on. A venv's interpreter is reached through a symlink, so its main bundle resolves to the runtime's
directory instead of TALYX.app. The console scripts are rewritten as portable shims that exec the sibling
"python".

Outputs in "output/installer":

- "TALYX.app" (signed as far as the signing identity allows)
- "TALYX-Update-macOS-arm64.zip": exactly that bundle, for the in-app updater (host/updates.py,
  host/desktop/install.py)
- "TALYX-Setup-macOS-arm64.dmg": drag to Applications, for new installations

Signing: ad-hoc ("--identity -", the default) is enough to launch locally; distribution needs an Apple Developer ID
("--identity 'Developer ID Application: ...'") and notarization ("--notarize", needs a notarytool keychain profile
or an Apple ID/team/app password). Without an account both stay available but are reported as skipped.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import tarfile
import tempfile
import tomllib
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output/installer"
APP = "TALYX.app"
BUNDLE_ID = "com.talyx.terminal"
MINIMUM_MACOS = "12.0"   # pyarrow's arm64 wheel
UPDATE_ZIP = "TALYX-Update-macOS-arm64.zip"
INSTALLER = "TALYX-Setup-macOS-arm64.dmg"
# The same uv build the Windows installer ships (pinned by URL and SHA-256 like everything else).
UV_WHEEL = (
    "https://files.pythonhosted.org/packages/66/72/389b430ec12bd15547d4d3641622479cbf7a5c94af0ffb14fee2ed58f891/"
    "uv-0.12.21-py3-none-macosx_11_0_arm64.whl"
)
UV_SHA256 = "eb4f75e8ed770e1f142e03a134b9507e7f4710c4b2cec385d4bf8c5810a91094"
# The staged program: the same tracked paths the Windows installer stages (installer/build.py ARCHIVE_PATHS).
ARCHIVE = ("host", "kernel", "modules", "sdk", "vocabulary", "contracts", "scripts/contracts",
           "docs/developer-guide.md", "web", "examples", "LICENSE", "README.md", "pyproject.toml", "uv.lock",
           ".python-version")
# Entitlements a notarized build needs: CPython's ctypes/objc use executable memory, and modules installed later carry
# their own native code that is not signed as part of this bundle.
ENTITLEMENTS = {
    "com.apple.security.cs.allow-unsigned-executable-memory": True,
    "com.apple.security.cs.disable-library-validation": True,
}
# The OpenMP runtime LightGBM and XGBoost link as `@rpath/libomp.dylib`. A clean Mac has no Homebrew, so the app
# embeds Homebrew's libomp.dylib and points the wheels at the copy inside the bundle.
LIBOMP = "libomp.dylib"
LIBOMP_SOURCE_CANDIDATES = (
    Path("/opt/homebrew/opt/libomp/lib/libomp.dylib"),   # Homebrew on Apple Silicon
    Path("/usr/local/opt/libomp/lib/libomp.dylib"),      # Homebrew on Intel
)
LIBOMP_BUNDLE_PATH = "Contents/Frameworks/libomp.dylib"
# Relative to Contents/MacOS/python (the launcher execs it), so it holds wherever the app is moved.
LIBOMP_INSTALL_NAME = "@executable_path/../Frameworks/libomp.dylib"
# install_name_tool -change rewrites each of these in any image that names it. The Homebrew LC_RPATH directories
# (/opt/homebrew/opt/libomp/lib, /usr/local/opt/libomp/lib) are not dependencies and do not match these full paths.
LIBOMP_REFERENCES = (
    "@rpath/libomp.dylib",
    "/opt/homebrew/opt/libomp/lib/libomp.dylib",
    "/usr/local/opt/libomp/lib/libomp.dylib",
)


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def output(*args, **kwargs):
    return subprocess.check_output(args, **kwargs)


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def version() -> str:
    return tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf8"))["project"]["version"]


def uv_binary() -> str:
    """The checkout-local uv when PATH has none (the macOS development setup keeps it in .tools/bin)."""
    found = shutil.which("uv")
    if found:
        return found
    local = ROOT / ".tools/bin/uv"
    if local.is_file():
        return str(local)
    raise SystemExit("uv is needed to build the bundle")


def managed_python() -> Path:
    """The uv managed Python the bundle embeds, from the checkout's own cache when it is there."""
    environment = {**os.environ, "UV_CACHE_DIR": str(ROOT / ".cache/uv"),
                   "UV_PYTHON_INSTALL_DIR": str(ROOT / ".cache/uv-python")}
    found = output(uv_binary(), "python", "find", "--system", "--managed-python", "--no-project", "3.13",
                   text=True, env=environment).strip()
    base = Path(found).parent.parent
    if not (base / "lib" / "python3.13" / "os.py").is_file():
        raise SystemExit(f"The managed Python {base} does not look like an installation")
    return base


def info_plist(build_version: str) -> bytes:
    """The bundle's Info.plist. LSUIElement stays false: TALYX keeps its Dock icon (pywebview sets a regular
    activation policy anyway); the menu bar item is an accessory, not the app's mode."""
    return plistlib.dumps({
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleName": "TALYX",
        "CFBundleDisplayName": "TALYX",
        "CFBundleExecutable": "TALYX",
        "CFBundleIconFile": "AppIcon",
        "CFBundlePackageType": "APPL",
        "CFBundleSignature": "????",
        "CFBundleShortVersionString": build_version,
        "CFBundleVersion": build_version,
        "CFBundleDevelopmentRegion": "en",
        "NSHumanReadableCopyright": "Copyright 2026 the TalyxTerminal authors",
        "LSMinimumSystemVersion": MINIMUM_MACOS,
        "LSApplicationCategoryType": "public.app-category.finance",
        "LSUIElement": False,
        "NSHighResolutionCapable": True,
        "NSSupportsAutomaticGraphicsSwitching": True,
        "NSAppTransportSecurity": {"NSAllowsArbitraryLoads": True, "NSAllowsLocalNetworking": True},
    }, fmt=plistlib.FMT_XML)


def icon_sizes() -> list[tuple[int, int]]:
    """The iconset entries iconutil needs: (points, scale); the PNG is points * scale pixels."""
    return [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)]


def write_icns(png: Path, destination: Path, work: Path) -> None:
    """AppIcon.icns from the macOS icon artwork the Dock already uses (host/desktop/talyx-macos.png)."""
    from PIL import Image

    iconset = work / "AppIcon.iconset"
    shutil.rmtree(iconset, ignore_errors=True)
    iconset.mkdir()
    with Image.open(png) as source:
        artwork = source.convert("RGBA")
        if artwork.size != (1024, 1024):
            artwork = artwork.resize((1024, 1024), Image.LANCZOS)
        for points, scale in icon_sizes():
            size = points * scale
            name = f"icon_{points}x{points}" + ("@2x" if scale == 2 else "") + ".png"
            artwork.resize((size, size), Image.LANCZOS).save(iconset / name, format="PNG")
    run("iconutil", "-c", "icns", "-o", str(destination), str(iconset))


def launcher_source() -> str:
    """The small C launcher: a Mach-O main executable that runs the embedded Python on launch.py.

    It links nothing, so macOS starts it and it execs the interpreter beside it. Both live in Contents/MacOS, which is
    what makes NSBundle.mainBundle the app bundle (notifications and the app identity depend on that)."""
    return r"""
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    char exe[PATH_MAX];
    uint32_t size = sizeof exe;
    if (_NSGetExecutablePath(exe, &size) != 0) {
        fprintf(stderr, "TALYX: cannot locate its own bundle\n");
        return 1;
    }
    char *slash = strrchr(exe, '/');
    if (slash == NULL) return 1;
    *slash = '\0';

    char resources[PATH_MAX], python[PATH_MAX], launcher[PATH_MAX];
    if (snprintf(resources, sizeof resources, "%s/../Resources", exe) >= (int)sizeof resources) return 1;
    if (snprintf(python, sizeof python, "%s/python", exe) >= (int)sizeof python) return 1;
    if (snprintf(launcher, sizeof launcher, "%s/launch.py", resources) >= (int)sizeof launcher) return 1;

    char **args = calloc((size_t)argc + 6, sizeof(char *));
    if (args == NULL) return 1;
    int i = 0;
    args[i++] = python;
    args[i++] = "-B";
    args[i++] = "-X";
    args[i++] = "utf8";
    args[i++] = launcher;
    for (int j = 1; j < argc; j++) args[i++] = argv[j];
    args[i] = NULL;
    execv(python, args);
    fprintf(stderr, "TALYX: cannot start %s: %s\n", python, strerror(errno));
    return 1;
}
"""


def compile_launcher(destination: Path, work: Path) -> None:
    """Compile the launcher with the toolchain's clang."""
    source = work / "launcher.c"
    source.write_text(launcher_source(), encoding="utf8")
    build = work / "launcher.build"
    run("clang", "-O2", "-Wall", "-Wextra", "-o", str(build), str(source))
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(build, destination)


def portable_shim(text: str, python: str = "python") -> str | None:
    """A venv console script with its absolute interpreter shebang, rewritten to run next to its interpreter.

    The returned script is the same Python file behind a two-line /bin/sh prologue, so it still works after the app
    is moved (an absolute shebang under the build folder would not). None when text is not a console script."""
    if not text.startswith("#!"):
        return None
    first, _, rest = text.partition("\n")
    if "python" not in first.lower():
        return None
    return (
        "#!/bin/sh\n"
        f"""'''exec' "$(dirname "$0")/{python}" "$0" "$@"\n"""
        "' '''\n"
        + rest
    )


def macho(path: Path) -> bool:
    """Whether a file is a Mach-O image that codesign has to see separately."""
    try:
        with path.open("rb") as stream:
            magic = stream.read(4)
    except OSError:
        return False
    return magic in {b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
                     b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca", b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca"}


def libomp_source(*, environ: Mapping[str, str] | None = None,
                  candidates: Iterable[Path] | None = None) -> Path:
    """The libomp.dylib to embed: TALYX_LIBOMP when set, else the Homebrew keg (brew install libomp)."""
    environment = os.environ if environ is None else environ
    override = environment.get("TALYX_LIBOMP", "")
    if override:
        path = Path(override).expanduser()
        if not path.is_file():
            raise SystemExit(f"TALYX_LIBOMP={override} is not a libomp.dylib file "
                             "(install it with `brew install libomp`, or fix the path)")
        return path
    standard = candidates is None
    for candidate in LIBOMP_SOURCE_CANDIDATES if standard else candidates:
        path = Path(candidate)
        if path.is_file():
            return path
    if standard:
        # Homebrew under a custom prefix: ask it when it is on PATH (not reached on a clean Mac).
        brew = shutil.which("brew")
        if brew:
            try:
                prefix = output(brew, "--prefix", "libomp", text=True, stderr=subprocess.DEVNULL).strip()
            except (OSError, subprocess.CalledProcessError):
                prefix = ""
            if prefix and (Path(prefix) / "lib" / LIBOMP).is_file():
                return Path(prefix) / "lib" / LIBOMP
    raise SystemExit(
        "libomp.dylib is needed to embed the OpenMP runtime LightGBM and XGBoost link: "
        "install it with `brew install libomp`, or set TALYX_LIBOMP to a libomp.dylib"
    )


def libomp_references(path: Path) -> list[str]:
    """The libomp references in a file's bytes (streamed: wheel dylibs can be large)."""
    needles = [(reference, reference.encode()) for reference in LIBOMP_REFERENCES]
    keep = max(len(encoded) for _, encoded in needles) - 1
    found: set[str] = set()
    tail = b""
    with path.open("rb") as stream:
        while chunk := stream.read(1 << 20):
            window = tail + chunk
            found.update(reference for reference, encoded in needles if encoded in window)
            if len(found) == len(needles):
                break
            tail = window[-keep:] if keep else b""
    return [reference for reference in LIBOMP_REFERENCES if reference in found]


def libomp_images(bundle: Path) -> list[tuple[Path, list[str]]]:
    """The Mach-O images in the bundle that name libomp, with the references to redirect to the embedded copy."""
    found = []
    for path in sorted(bundle.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        if path.relative_to(bundle).as_posix() == LIBOMP_BUNDLE_PATH:
            continue
        if not macho(path):
            continue
        references = libomp_references(path)
        if references:
            found.append((path, references))
    return found


def libomp_command(image: Path, references: Sequence[str],
                   install_name: str = LIBOMP_INSTALL_NAME) -> list[str]:
    """The install_name_tool call redirecting every libomp reference in image to the embedded dylib."""
    changes = [argument for old in references for argument in ("-change", old, install_name)]
    return ["install_name_tool", *changes, str(image)]


def bundle_libomp(bundle: Path, source: Path, *, runner: Callable[..., object] | None = None) -> list[Path]:
    """Embed libomp.dylib in Contents/Frameworks and relink every image that names it (sign() runs afterwards).

    install_name_tool invalidates the wheels' code signatures, so the relink must happen before sign() and each
    relinked image is re-signed ad hoc right away: a --no-sign build then still loads it on Apple Silicon, while
    sign() replaces the signature with the chosen identity (ad hoc or Developer ID) in the normal build."""
    execute = run if runner is None else runner
    target = bundle / LIBOMP_BUNDLE_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(Path(source).resolve(), target)  # resolve symlinks to the real dylib
    relinked = []
    for image, references in libomp_images(bundle):
        execute(*libomp_command(image, references))
        execute("codesign", "--force", "--sign", "-", str(image))
        relinked.append(image)
    return relinked


def copy_python(payload: Path, bundle: Path) -> None:
    """Embed the managed interpreter: Contents/MacOS/python and Contents/lib/python3.13 (stdlib, extensions, dylibs)."""
    base = payload / "python"
    contents = bundle / "Contents"
    macos, lib = contents / "MacOS", contents / "lib"
    macos.mkdir(parents=True, exist_ok=True)
    lib.mkdir(parents=True, exist_ok=True)
    shutil.copy2(base / "bin/python3.13", macos / "python")
    shutil.copytree(base / "lib/python3.13", lib / "python3.13", symlinks=True)
    for name in ("libpython3.13.dylib",):
        if (base / "lib" / name).is_file():
            shutil.copy2(base / "lib" / name, lib / name)


def move_packages(payload: Path, bundle: Path) -> None:
    """Move the synced environment into the embedded interpreter and turn its console scripts into portable shims."""
    contents = bundle / "Contents"
    site = payload / ".venv" / "lib" / "python3.13" / "site-packages"
    destination = contents / "lib" / "python3.13" / "site-packages"
    shutil.copytree(site, destination, symlinks=True, dirs_exist_ok=True)
    # Not Contents/MacOS: macOS treats every file there as code, and codesign would have to sign the scripts too.
    scripts = contents / "Resources" / "bin"
    scripts.mkdir(parents=True, exist_ok=True)
    for script in sorted((payload / ".venv" / "bin").iterdir()):
        if not script.is_file() or script.name.startswith("python") or script.name.startswith("activate"):
            continue
        if script.name.endswith(".bat") or script.name in {"deactivate.bat", "activate_this.py"}:
            continue
        try:
            text = script.read_text(encoding="utf8")
        except (UnicodeDecodeError, OSError):
            shutil.copy2(script, scripts / script.name)
            continue
        shim = portable_shim(text)
        if shim is None:
            shutil.copy2(script, scripts / script.name)
            continue
        (scripts / script.name).write_text(shim, encoding="utf8")
        (scripts / script.name).chmod(script.stat().st_mode | 0o111)


def strip_bytecode(root: Path) -> None:
    """No precompiled bytecode: the app runs with -B anyway, and stale .pyc files only add weight."""
    for directory in list(root.rglob("__pycache__")):
        shutil.rmtree(directory, ignore_errors=True)
    for compiled in list(root.rglob("*.pyc")):
        compiled.unlink(missing_ok=True)


def frontend(payload: Path) -> None:
    """The compiled frontend, exactly as the Windows installer builds it (without the build-only node_modules)."""
    web = payload / "web"
    npm = shutil.which("npm")
    node = shutil.which("node")
    if npm is None or node is None:
        raise SystemExit("Node.js and npm are needed to build the frontend")
    environment = {**os.environ, "npm_config_cache": str(ROOT / ".cache/npm")}
    run(npm, "ci", "--no-audit", "--no-fund", cwd=web, env=environment)
    run(node, "scripts/typecheck.mjs", cwd=web, env=environment)
    shutil.copy2(ROOT / "installer/frontend.mjs", web)
    run(node, "--max-old-space-size=4096", "frontend.mjs", cwd=web, env=environment)
    (web / "frontend.mjs").unlink()
    shutil.rmtree(web / "node_modules")


def stage(work: Path, *, web: bool = True) -> Path:
    """The program and the environment it runs on, built from the committed checkout."""
    payload = work / "payload"
    payload.mkdir()
    commit = output("git", "rev-parse", "HEAD", cwd=ROOT, text=True).strip()
    print(f"Packaging {commit}", flush=True)
    archive = work / "source.tar"
    run("git", "archive", "-o", archive, commit, "--", *ARCHIVE, cwd=ROOT)
    with tarfile.open(archive) as source:
        source.extractall(payload, filter="data")

    base = managed_python()
    shutil.copytree(base, payload / "python", symlinks=True,
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "share", "include", "tcl9", "tcl9.0",
                                                  "tk9.0", "itcl4.3.5", "thread3.0.4", "idlelib", "idle3",
                                                  "idle3.13", "pip", "pip3", "pip3.13", "pydoc3", "pydoc3.13",
                                                  "python3-config", "2to3", "2to3-3.13", "activate",
                                                  "activate_this.py", "activate.csh", "activate.fish", "activate.nu",
                                                  "activate.ps1", "activate.xsh", "activate.bat"))
    environment = {**os.environ, "UV_PROJECT_ENVIRONMENT": str(payload / ".venv"), "UV_LINK_MODE": "copy",
                   "UV_CACHE_DIR": str(ROOT / ".cache/uv"), "UV_PYTHON_INSTALL_DIR": str(ROOT / ".cache/uv-python")}
    run(uv_binary(), "venv", "--relocatable", "--python", str(payload / "python/bin/python3.13"), str(payload / ".venv"),
        env=environment, cwd=payload)
    run(uv_binary(), "sync", "--locked", "--no-dev", "--no-editable", env=environment, cwd=payload)
    python = payload / ".venv/bin/python"
    run(python, "-I", "-c", "import pathlib, sys; assert pathlib.Path(sys.prefix).is_dir()", cwd=payload)
    wheel = uv_wheel(work)
    run(uv_binary(), "pip", "install", "--no-deps", "--python", str(python), str(wheel), env=environment, cwd=payload)
    if not (payload / ".venv/bin/uv").is_file():
        raise SystemExit("The uv wheel did not install its console script")

    if web:
        frontend(payload)
    else:
        dist = ROOT / "web/dist"
        if not (dist / "index.html").is_file():
            raise SystemExit("--skip-web needs a built web/dist in the checkout")
        shutil.copytree(dist, payload / "web/dist", dirs_exist_ok=True)
    strip_bytecode(payload / "python")
    strip_bytecode(payload / ".venv")
    shutil.copy2(ROOT / "installer/launch.py", payload / "launch.py")
    (payload / "build.json").write_text(json.dumps({
        "version": version(),
        "commit": commit,
        "platform": "macosx_11_0_arm64",
        "python": output(payload / "python/bin/python3.13", "-I", "-c",
                         "import platform; print(platform.python_version())", text=True).strip(),
    }, indent=1), encoding="utf8")
    return payload


def directory_bytes(path: Path) -> int:
    """What a directory holds (the .app bundle's files), for the build's summary."""
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file() and not item.is_symlink())


def uv_wheel(work: Path) -> Path:
    """The pinned uv wheel, downloaded once; TALYX_UV_WHEEL may name an already downloaded copy (slow or offline hosts)."""
    local = os.environ.get("TALYX_UV_WHEEL")
    # Keep the pinned wheel's real filename: uv pip install rejects a wheel whose name has no version.
    path = Path(local) if local else work / PurePosixPath(UV_WHEEL).name
    if not path.is_file():
        urllib_download(UV_WHEEL, path)
    if sha256(path) != UV_SHA256:
        raise SystemExit("The uv wheel does not match its pinned SHA-256")
    return path


def urllib_download(url: str, destination: Path) -> None:
    """Download a pinned build tool through the system proxy, as the Windows build does."""
    import urllib.request

    request = urllib.request.Request(url, headers={"User-Agent": "TALYX-build"})
    with urllib.request.urlopen(request, timeout=120) as response, destination.open("wb") as out:
        shutil.copyfileobj(response, out, 1 << 20)


def assemble(payload: Path, bundle: Path, work: Path) -> None:
    """Everything from the payload, plus the embedded interpreter, into the .app layout."""
    contents = bundle / "Contents"
    resources = contents / "Resources"
    resources.mkdir(parents=True)
    for item in sorted(payload.iterdir()):
        if item.name in {"python", ".venv"}:
            continue
        shutil.move(str(item), str(resources / item.name))
    copy_python(payload, bundle)
    move_packages(payload, bundle)
    # Relink before anything is signed: install_name_tool breaks the wheels' signatures, and signables() then
    # sees Contents/Frameworks/libomp.dylib as one more Mach-O to sign with the rest of the bundle.
    bundle_libomp(bundle, libomp_source())
    compile_launcher(contents / "MacOS/TALYX", work)
    write_icns(ROOT / "host/desktop/talyx-macos.png", resources / "AppIcon.icns", work)
    (contents / "Info.plist").write_bytes(info_plist(version()))
    (contents / "PkgInfo").write_text("APPL????", encoding="ascii")


def signables(bundle: Path) -> list[Path]:
    """Everything codesign has to see separately: Mach-O images and the executable scripts beside them.

    codesign signs a script by storing the signature in extended attributes, and the bundle's main executable is
    only accepted once every such object next to it in Contents/MacOS is signed."""
    found = []
    for path in bundle.rglob("*"):
        if not path.is_file() or path.is_symlink():
            continue
        if macho(path):
            found.append(path)
            continue
        if not os.access(path, os.X_OK):
            continue
        try:
            with path.open("rb") as stream:
                if stream.read(2) == b"#!":
                    found.append(path)
        except OSError:
            continue
    return found


def sign(bundle: Path, identity: str, work: Path, *, timestamp: bool = True) -> None:
    """Sign every Mach-O image, then the launcher, then the bundle (an unsigned nested image invalidates the seal)."""
    entitlements = work / "entitlements.plist"
    entitlements.write_bytes(plistlib.dumps(ENTITLEMENTS))
    main = bundle / "Contents/MacOS/TALYX"
    options = ["--force", "--sign", identity]
    if identity != "-":
        options += ["--options", "runtime", "--entitlements", str(entitlements)]
        if timestamp:
            options += ["--timestamp"]
    images = [path for path in signables(bundle) if path != main]
    for start in range(0, len(images), 64):
        run("codesign", *options, *map(str, images[start:start + 64]))
    run("codesign", *options, str(main))
    run("codesign", *options, str(bundle))
    run("codesign", "--verify", "--deep", "--strict", "--verbose=2", str(bundle))


def notarize(dmg: Path, bundle: Path) -> None:
    """Notarize and staple the DMG (the app inside it is notarized with it)."""
    profile = os.environ.get("TALYX_NOTARY_PROFILE")
    if profile:
        credentials = ["--keychain-profile", profile]
        label = f"keychain profile {profile}"
    else:
        apple_id, team, password = (os.environ.get(name) for name in
                                    ("TALYX_NOTARY_APPLE_ID", "TALYX_NOTARY_TEAM_ID", "TALYX_NOTARY_PASSWORD"))
        if not (apple_id and team and password):
            raise SystemExit("Notarizing needs TALYX_NOTARY_PROFILE, or TALYX_NOTARY_APPLE_ID, TALYX_NOTARY_TEAM_ID "
                             "and TALYX_NOTARY_PASSWORD (an app-specific password)")
        credentials = ["--apple-id", apple_id, "--team-id", team, "--password", password]
        label = f"Apple ID {apple_id}"
    print(f"Notarizing with {label} (this can take several minutes)", flush=True)
    run("xcrun", "notarytool", "submit", str(dmg), *credentials, "--wait")
    run("xcrun", "stapler", "staple", str(dmg))
    run("xcrun", "stapler", "validate", str(dmg))
    run("spctl", "--assess", "--type", "open", "--verbose=2", str(bundle))


def archive(bundle: Path, destination: Path) -> None:
    """The update archive: the whole app bundle, so replacing it keeps it signed for the next launch."""
    destination.unlink(missing_ok=True)
    run("ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", str(bundle), str(destination))


def disk_image(bundle: Path, destination: Path, work: Path) -> None:
    """The DMG: TALYX.app beside an Applications symlink, so it is dragged into place."""
    stage = work / "dmg"
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir()
    run("cp", "-R", "-c", str(bundle), str(stage / bundle.name))   # an APFS clone: cheap, and the build keeps the app
    (stage / "Applications").symlink_to("/Applications", target_is_directory=True)
    destination.unlink(missing_ok=True)
    run("hdiutil", "create", "-volname", "TALYX", "-srcfolder", str(stage), "-ov", "-format", "UDZO", str(destination))


def build(work: Path, out: Path, *, identity: str = "-", notarize_dmg: bool = False, web: bool = True) -> dict:
    """The bundle, the update archive and the DMG into out; returns what was written."""
    payload = stage(work, web=web)
    bundle = work / APP
    bundle.mkdir()
    assemble(payload, bundle, work)
    if identity:
        sign(bundle, identity, work, timestamp=identity != "-")
    else:
        print("Not signing (--no-sign)", flush=True)
    written = {"bundle": out / APP, "update": out / UPDATE_ZIP, "dmg": out / INSTALLER,
               "version": version(), "signed": identity or None}
    if written["bundle"].exists():
        shutil.rmtree(written["bundle"])
    shutil.move(str(bundle), str(written["bundle"]))
    archive(written["bundle"], written["update"])
    disk_image(written["bundle"], written["dmg"], work)
    if identity and identity != "-":
        run("codesign", "--force", "--sign", identity, "--timestamp", str(written["dmg"]))
    if notarize_dmg:
        notarize(written["dmg"], written["bundle"])
    for name in ("bundle", "update", "dmg"):
        path = written[name]
        size = directory_bytes(path) if path.is_dir() else path.stat().st_size
        written[f"{name}Sha256"] = sha256(path) if path.is_file() else None
        written[f"{name}Bytes"] = size
        print(f"{path} ({size:,} bytes)", flush=True)
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--identity", default="-", help='codesign identity; "-" is ad-hoc (default), "" skips signing')
    parser.add_argument("--no-sign", action="store_true", help="leave the bundle unsigned")
    parser.add_argument("--notarize", action="store_true", help="notarize the DMG (needs notary credentials)")
    parser.add_argument("--skip-web", action="store_true", help="reuse the checkout's web/dist (development only)")
    args = parser.parse_args(argv)
    if args.no_sign:
        args.identity = ""
    if args.notarize and args.identity in ("", "-"):
        raise SystemExit("Notarizing needs a Developer ID signature (--identity 'Developer ID Application: ...')")
    args.out.mkdir(parents=True, exist_ok=True)
    temp = ROOT / "output/tmp"
    temp.mkdir(parents=True, exist_ok=True)
    os.environ.update(TMPDIR=str(temp), TMP=str(temp),
                      UV_CACHE_DIR=str(ROOT / ".cache/uv"), UV_PYTHON_INSTALL_DIR=str(ROOT / ".cache/uv-python"),
                      npm_config_cache=str(ROOT / ".cache/npm"))
    with tempfile.TemporaryDirectory(prefix="build-macos-", dir=ROOT / "output") as scratch:
        build(Path(scratch), args.out, identity=args.identity, notarize_dmg=args.notarize, web=not args.skip_web)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
