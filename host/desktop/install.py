"""Installing a downloaded update once the desktop has quit, then opening TALYX again.

On Windows the installer replaces the program's own Python and files (installer/setup.iss) and will not run while
TALYX holds its mutex, so neither it nor what waits for it can be part of TALYX: a hidden Windows PowerShell, started
as the desktop ends, waits for this process to exit, runs the installer silently (Inno Setup still shows its progress
window), writes the installer's name and exit code for the next start (``install.json``, read by host/updates.py: an
update package that refused this installation is followed by the full installer) and opens TALYX the way it was
opened: the installed launcher, or in a checkout the same command line.

On macOS the update is the whole signed app bundle in a zip (installer/macos.py), so it is replaced as a whole: a
detached /bin/sh helper waits for this process to end, verifies the archive's version and signature, moves the old
bundle aside, moves the new one in (restoring the old one if that fails), writes the same result file and opens the
app again. The helper cannot live in the bundle it replaces, so it is written into the update folder and started in
its own session. An app without an Apple-issued signature is also cleared of the browser's quarantine mark: its
signature differs from the installed bundle's, so Gatekeeper would otherwise ask again after every update.
"""

from __future__ import annotations

import base64
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

WAIT_MS = 180_000   # how long the Windows helper waits for the desktop to end before installing anyway (the installer then refuses)
MACOS_WAIT_SECONDS = 300   # how long the macOS helper waits for the desktop to end before giving up
# An installed macOS app's data root when nothing overrides it (installer/launch.py keeps the same path).
MACOS_DATA_ROOT = Path.home() / "Library" / "Application Support" / "TALYX" / "Data"


# --- Windows ---------------------------------------------------------------------------------------------------


def relaunch() -> tuple[list[str], str]:
    """The command that opens TALYX again, and its working folder."""
    launcher = os.environ.get("TALYX_RELEASE_LAUNCHER")
    if launcher:
        return [str(Path(sys.executable).with_name("pythonw.exe")), "-B", "-X", "utf8", launcher], str(Path(launcher).parent)
    return [sys.executable, *sys.orig_argv[1:]], os.getcwd()


def quoted(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def _install_dir_for(command: list[str], folder: str) -> Path | None:
    launcher = os.environ.get("TALYX_RELEASE_LAUNCHER")
    if launcher:
        return Path(launcher).resolve().parent
    exe = Path(command[0]).resolve() if command else None
    if exe is not None and exe.parent.name.lower() == "scripts" and exe.parent.parent.name.lower() == ".venv":
        return exe.parent.parent.parent
    return Path(folder).resolve() if folder else None


def script(
    pid: int,
    installer: Path,
    version: str,
    result: Path,
    command: list[str],
    folder: str,
    install_dir: Path | None = None,
) -> str:
    target_dir = install_dir if install_dir is not None else _install_dir_for(command, folder)
    wait_line = f"try {{ (Get-Process -Id {pid} -ErrorAction Stop).WaitForExit({WAIT_MS}) | Out-Null }} catch {{}}"
    if target_dir is not None:
        prefix = str(target_dir).rstrip("\\") + "\\"
        wait_line += (
            f"; $installPrefix = {quoted(prefix)}"
            f"; $deadline = [DateTime]::UtcNow.AddMilliseconds({WAIT_MS})"
            "; while ([DateTime]::UtcNow -lt $deadline) {"
            " $alive = @();"
            " try {"
            " $alive = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {"
            " $_.ProcessId -ne $PID -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)"
            " })"
            " } catch {"
            " $alive = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {"
            " if ($_.Id -eq $PID) { return $false };"
            " try { $p = $_.Path } catch { $p = $null };"
            " $p -and $p.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)"
            " })"
            " };"
            " if ($alive.Count -eq 0) { break }; Start-Sleep -Milliseconds 250 }"
        )
    log_path = result.parent / "install.log"
    installer_args = f'/SILENT /SUPPRESSMSGBOXES /NORESTART /LOG="{log_path}"'
    version_json = json.dumps(version).replace("'", "''")
    installer_json = json.dumps(installer.name).replace("'", "''")
    return "\n".join([
        "$ErrorActionPreference = 'Continue'",
        wait_line,
        "$code = -1; $err = $null",
        f"try {{ $proc = Start-Process -FilePath {quoted(str(installer))} -ArgumentList {quoted(installer_args)} -PassThru -Wait; if ($null -ne $proc -and $null -ne $proc.ExitCode) {{ $code = $proc.ExitCode }} }} catch {{ $err = if ($_.Exception -and $_.Exception.Message) {{ $_.Exception.Message }} else {{ \"$_\" }} }}",
        f"$errPart = if ($err) {{ ', \"error\": ' + ($err | ConvertTo-Json -Compress) }} else {{ '' }}; [IO.File]::WriteAllText({quoted(str(result))}, '{{\"version\": {version_json}, \"installer\": {installer_json}, \"code\": ' + $code + $errPart + '}}')",
        f"Start-Process -FilePath {quoted(command[0])} -ArgumentList {quoted(subprocess.list2cmdline(command[1:]))} -WorkingDirectory {quoted(folder)}",
    ])


def start_windows(installer: Path, version: str, folder: Path) -> None:
    """Leave the Windows helper running; this process is about to end."""
    command, working = relaunch()
    text = script(os.getpid(), installer, version, folder / "install.json", command, working)
    powershell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    args = [str(powershell), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
            base64.b64encode(text.encode("utf-16-le")).decode("ascii")]
    flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    try:
        # Out of any job this process is in, so closing it does not end the helper.
        subprocess.Popen(args, creationflags=flags | subprocess.CREATE_BREAKAWAY_FROM_JOB, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
    except OSError:   # a job that allows no breakaway; one that kills on close would end the helper too, as before
        subprocess.Popen(args, creationflags=flags, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


# --- macOS -----------------------------------------------------------------------------------------------------


def app_bundle() -> Path | None:
    """The .app this process runs from, when it is a packaged build."""
    launcher = os.environ.get("TALYX_RELEASE_LAUNCHER")
    if not launcher:
        return None
    path = Path(launcher).resolve()
    if path.parent.name != "Resources" or path.parent.parent.name != "Contents":
        return None
    app = path.parent.parent.parent
    return app if app.suffix == ".app" and app.is_dir() else None


def macos_script(pid: int, installer: Path, version: str, result: Path, app: Path, data_root: str = "") -> str:
    """The detached helper: wait for TALYX to end, check the archive, swap the bundle, record the result, reopen.

    Every value is quoted for /bin/sh; the error messages it can record are its own (no quotes or backslashes).
    A bundle that is only ad hoc signed is cleared of the quarantine mark before it is put in place (see the
    module docstring)."""
    quote = shlex.quote
    return f"""#!/bin/sh
# TALYX update helper, written by host/desktop/install.py.
set -u
APP={quote(str(app))}
ARCHIVE={quote(str(installer))}
RESULT={quote(str(result))}
VERSION={quote(version)}
DATA_ROOT={quote(data_root)}
LOG={quote(str(result.parent / "install.log"))}
exec >>"$LOG" 2>&1

write_result() {{
    code=$1
    error=${{2-}}
    if [ -n "$error" ]; then
        printf '{{\"version\": \"%s\", \"installer\": \"%s\", \"code\": %s, \"error\": \"%s\"}}\n' "$VERSION" "${{ARCHIVE##*/}}" "$code" "$error" > "$RESULT.tmp"
    else
        printf '{{\"version\": \"%s\", \"installer\": \"%s\", \"code\": %s}}\n' "$VERSION" "${{ARCHIVE##*/}}" "$code" > "$RESULT.tmp"
    fi
    /bin/mv "$RESULT.tmp" "$RESULT"
}}

fail() {{
    write_result "$1" "${{2-}}"
    exit "$1"
}}

deadline=$(( $(/bin/date +%s) + {MACOS_WAIT_SECONDS} ))
while kill -0 {pid} 2>/dev/null; do
    [ "$(/bin/date +%s)" -lt "$deadline" ] || fail 1 "TALYX did not quit before the update could be installed"
    /bin/sleep 0.2
done

work=$(/usr/bin/mktemp -d "${{APP%/*}}/.talyx-update.XXXXXX") || fail 1 "The update could not find a writable folder next to TALYX"
trap '/bin/rm -rf "$work"' EXIT
/usr/bin/ditto -x -k "$ARCHIVE" "$work" || fail 1 "The update archive could not be unpacked"
new="$work/TALYX.app"
[ -d "$new/Contents" ] || fail 1 "The update archive does not contain the TALYX app"
found=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$new/Contents/Info.plist" 2>/dev/null || true)
[ "$found" = "$VERSION" ] || fail 1 "The update archive holds version ${{found:-unknown}}, expected $VERSION"
if /usr/bin/codesign -dvv "$new" 2>&1 | /usr/bin/grep -q 'Signature=adhoc'; then
    # No Apple-issued signature, so no Gatekeeper pass: a browser-added quarantine mark would be asked about
    # again on every update (each ad hoc signature differs). The archive is verified below before it is used.
    /usr/bin/xattr -dr com.apple.quarantine "$new" 2>/dev/null || true
fi
/usr/bin/codesign --verify --deep --strict "$new" >/dev/null 2>&1 || fail 1 "The update archive's app is not correctly signed"
backup="${{APP}}.old-$$"
/bin/mv "$APP" "$backup" || fail 1 "TALYX could not be moved out of the way; download the update from the release page"
if ! /bin/mv "$new" "$APP"; then
    /bin/mv "$backup" "$APP"
    fail 1 "The update could not be put in place; TALYX was left as it was"
fi
/bin/rm -rf "$backup"
write_result 0
if [ -n "$DATA_ROOT" ]; then
    /usr/bin/open -n "$APP" --args --data-root "$DATA_ROOT"
else
    /usr/bin/open -n "$APP"
fi
"""


def start_macos(installer: Path, version: str, folder: Path) -> None:
    """Leave the macOS helper running; this process is about to end."""
    app = app_bundle()
    if app is None:
        raise RuntimeError("TALYX is not installed as an app bundle; download the update from the release page")
    folder.mkdir(parents=True, exist_ok=True)
    data_root = folder.parents[1] if len(folder.parents) > 1 else None
    override = "" if data_root is None or data_root.resolve() == MACOS_DATA_ROOT.resolve() else str(data_root)
    helper = folder / "install-macos.sh"
    helper.write_text(macos_script(os.getpid(), Path(installer), version, folder / "install.json", app, override),
                      encoding="utf8")
    helper.chmod(0o700)
    try:
        with (folder / "install.log").open("a", encoding="utf8") as log:
            subprocess.Popen(["/bin/sh", str(helper)], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                             start_new_session=True, close_fds=True)
    except OSError as exc:
        (folder / "install.json").write_text(json.dumps({
            "version": version, "installer": Path(installer).name, "code": -1, "error": str(exc),
        }), encoding="utf8")


def start(installer: Path, version: str, folder: Path) -> None:
    """Quit (the desktop does that after this returns) and let a helper replace TALYX; it opens the new version."""
    if sys.platform == "darwin":
        start_macos(Path(installer), version, Path(folder))
    else:
        start_windows(Path(installer), version, Path(folder))
