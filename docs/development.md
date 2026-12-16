# Development

How to run TalyxTerminal from source, where it keeps its files, and how to check a change. For how the platform is put together, read [architecture.md](architecture.md) first. To build an external module or `market.data_source`, see the [Module Development Guide](developer-guide.md).

## Requirements

Windows x64 with:

- Git, [uv](https://docs.astral.sh/uv/) and Node.js LTS (24 is tested)
- Microsoft Edge WebView2 (present on current Windows; the installer adds it when missing)
- Optional: VS Code with the Python extension and `code` on PATH, for Developer's "Open in VS Code" and breakpoint debugging

For macOS (Apple Silicon) the requirements are listed in the macOS section below instead.

Missing tools can be installed with winget:

```powershell
winget install --id Git.Git -e
winget install --id astral-sh.uv -e
winget install --id OpenJS.NodeJS.LTS -e
```

## Install from source

In a new PowerShell at the repository root:

```powershell
$env:UV_PROJECT_ENVIRONMENT = Join-Path $PWD '.venv'
uv sync --python 3.13 --managed-python --locked --compile-bytecode
npm.cmd --prefix web ci
```

Chart's PyneCore wheel ships in the repository, and Quant's core scientific Python dependencies are locked directly in `pyproject.toml` and `uv.lock` under the unified Python 3.13 `.venv` (no separate wheel download is required). Extra user packages installed inside Quant run in isolated overlay environments managed by the platform.

## macOS (Apple Silicon)

The backend, the browser UI, the desktop shell and Chart's PyneCore engine run on Apple Silicon, and TALYX ships as a self-contained `TALYX.app` with its own Python (macOS 12 or later). Quant runs in the same unified Python 3.13 `.venv` as the rest of the app: its core scientific dependencies are locked directly in `pyproject.toml` and `uv.lock`, and there are no separate research or deep-learning environments and no separate wheel downloads. Credential Manager is the Keychain, the update flow replaces the app bundle, and system notifications depend on how the app is signed (see phase 6 in [design/macos-port.md](design/macos-port.md)). The MT5 trading source is still Windows-only. Work is tracked in [design/macos-port.md](design/macos-port.md).

Requirements: macOS on Apple Silicon, Xcode Command Line Tools, Homebrew, [uv](https://docs.astral.sh/uv/), Node.js LTS, and `libomp` from Homebrew (`brew install libomp`; the LightGBM and XGBoost wheels link `@rpath/libomp.dylib`). On a slow network, point uv at a mirror first (here 5-90 KB/s against PyPI vs ~300 KB/s through the mirror):

```bash
export UV_DEFAULT_INDEX=https://mirrors.aliyun.com/pypi/simple/
export UV_CACHE_DIR="$PWD/.cache/uv"       # keep caches inside the checkout
export UV_PYTHON_INSTALL_DIR="$PWD/.cache/uv-python"   # managed Python 3.13 inside the checkout
```

Install and run in a new terminal at the repository root:

```bash
brew install libomp
uv sync --python 3.13
npm --prefix web ci

python -m host --data-dir output/trial/dev --port 8123   # the backend
npm --prefix web run dev -- --port 5173                  # the frontend; open http://127.0.0.1:5173/
```

The Host checks the browser's Origin against its UI URL (5173 by default in a source checkout). Keep the Vite port at 5173, or pass `--ui-url http://127.0.0.1:<port>/` to the Host.

Known gaps on macOS:

- Chart is supported on Apple Silicon: `pyproject.toml` selects the Talyx-patched `pynesys-pynecore` wheel per platform (Windows, macOS arm64), so Pine indicators work and `tests/unit/chart` passes. Intel Macs have no wheel yet. Alert sounds play through the system `afplay`; see [design/macos-port.md](design/macos-port.md) phase 5.
- Quant runs in the unified Python 3.13 `.venv` on Apple Silicon: its core scientific dependencies (LightGBM, XGBoost, CatBoost, sklearn, skfolio, CVXPY, statsmodels and the rest) resolve from PyPI through `uv.lock`, with no separate research or deep-learning environment or build tree. Signals, Strategy backtesting, Allocation and notebooks are pure Python. LightGBM and XGBoost link `@rpath/libomp.dylib`, so source runs and the test suite need Homebrew `libomp` installed (`brew install libomp`; `tests-macos.yml` installs it too); without it importing either library fails with `Library not loaded: @rpath/libomp.dylib`. The self-contained `.app` carries its own copy: the build embeds Homebrew's `libomp.dylib` as `Contents/Frameworks/libomp.dylib`, rewrites the wheels' `@rpath/libomp.dylib` references to `@executable_path/../Frameworks/libomp.dylib` before signing (`TALYX_LIBOMP` can point the build at a local copy), and codesigns it with the bundle, so LightGBM/XGBoost signals run inside the app on a Mac without Homebrew `libomp`. The `tests/native` smoke tests now cover only the notebook kernel and the `q` API, and run against the repository `.venv` (set `TALYX_NATIVE_SMOKE=1`, see below). MT5 remains Windows-only.
- The desktop shell runs on macOS: `python -m host.desktop` opens a native Cocoa window (WKWebView) with TALYX's menu bar item, keeps its native macOS title bar and traffic lights (the app's top bar no longer draws its own window buttons), applies `layoutScale` as the web view's page zoom, captures panels with WKWebView snapshots, and writes a launchd LaunchAgent when "Start TALYX when you sign in" is turned on (removed when turned off). Closing the window hides it; the menu bar item, a second launch or the Dock icon brings it back. Quit from the menu bar item, Cmd+Q or the Dock stops the backend cleanly. `Ctrl+C` in the terminal does not end a Cocoa app (the AppKit run loop owns the main thread), so use those instead. The packaged `.app` (below) is the installed build: it carries its own Python and the program, keeps its Dock identity, and updates itself by replacing the bundle. Native notifications are requested through UserNotifications; whether macOS allows them for a locally built (ad-hoc signed) app depends on the system (see [design/macos-port.md](design/macos-port.md) phase 6). The Windows lifecycle test is skipped and the Windows-only unit tests are gated with `pytest.mark.skipif`, so `pytest tests/unit` runs on macOS; see [design/macos-port.md](design/macos-port.md) phases 2, 3, 4 and 6.
- Secrets are kept in the macOS Keychain (an unbundled run falls back to memory only when the Keychain refuses access). System notifications are requested through UserNotifications and fall back to the in-app banner when macOS refuses them; a locally built (ad-hoc signed) app is refused with a missing-entitlement error on current macOS, so verifying delivery needs a Developer ID-signed build. macOS reads the system proxy from `scutil --proxy` (manual HTTP/HTTPS/SOCKS proxies plus the exception list); PAC/WPAD is not supported yet and fails with `network_pac_unsupported` instead of silently going direct. Route changes are polled every 3 s.
- Deleting a workspace or a project moves its folder to `~/.Trash`. A folder on another volume is left in place and the failure is reported; TALYX never deletes it permanently.
- Chart's Pine workers are stopped with SIGTERM first (`Job.stop`), so CPython's multiprocessing resource tracker can unlink the named POSIX semaphores the `request.security` children register. A hard kill, a kernel panic or a power loss can still leave names behind; once the system-wide limit (`kern.posix.sem.max`, 10,000) is exhausted, chart runs fail with `OSError: [Errno 28] No space left on device`. `python scripts/check_semaphores.py` reports how many names are free, a reboot clears leaked ones, and `sudo sysctl -w kern.posix.sem.max=50000` buys headroom until then.
- Module subprocesses started with `talyx_sdk.jobs.spawn()` each start a new POSIX session, so a module job's `terminate()` does not end them the way a Windows Job Object does; normal activity stop paths end them explicitly.
- The v0.3.6 native path picker (`host/desktop/picker.py`) works on both desktop platforms: Windows uses COM `IFileOpenDialog`/`IFileSaveDialog` on a dedicated STA thread, and macOS shows `NSOpenPanel` (file/folder) or `NSSavePanel` (save) on the AppKit main thread through `host/desktop/cocoa.py:call_on_main` with a long modal timeout (`PICKER_TIMEOUT` = 600 s). `title`, `initialDir`, `defaultName`, `defaultExtension` and `filters` map onto the panels; on macOS the named filter groups merge into one allowed-extension list (`*.*` means no restriction, and folder mode does not restrict types). The Browse buttons in **Configuration migration**, Community's local module install and Developer's Open folder/New module dialogs therefore open natively on macOS too.
- Retrieval tools: `export DOCSQ_SRC=../docsq` before starting the Host to give the Agent `search_knowledge`/`outline_knowledge`/`read_knowledge` from a docsq checkout.

## Run

The desktop app starts the backend, the frontend and the window, with a tray icon:

```powershell
& .\.venv\Scripts\python.exe -B -m host.desktop
```

Add `--start-in-tray` to start with the window hidden.

On macOS the desktop app starts the same way; TALYX's tray is the menu bar item:

```bash
.venv/bin/python -B -X utf8 -m host.desktop
```

Add `--start-in-tray` to start with the window hidden. Quit from the menu bar item, Cmd+Q or the Dock; `Ctrl+C` does not end a Cocoa app. There is no custom frame on macOS (the native title bar, traffic lights and edge resizing are kept), and the window is hidden rather than closed when its close button is pressed.

For frontend work, run the backend and the Vite dev server separately and open `http://127.0.0.1:5173`:

```powershell
& .\.venv\Scripts\python.exe -B -m host
# in a second terminal
npm --prefix web run dev
```

In development, module frontends under `modules/` are compiled by the dev server, so TypeScript changes reload without a build. Public market data needs a network connection.

## Where files live

| What | Running from source | Installed app |
| --- | --- | --- |
| Data (workspaces, market data, logs) | `data/store` | Windows: `%LOCALAPPDATA%\TALYX\Data`; macOS: `~/Library/Application Support/TALYX/Data` |
| Your files | `user/` | inside the data folder |
| API keys | Windows Credential Manager / macOS Keychain | Windows Credential Manager / macOS Keychain |

Inside your files folder: user indicators in `module-files/chart/indicators/`, global Agent skills in `module-files/agent/skills/<name>/SKILL.md`, workspace folders in `workspaces/` (each with its own `skills/`), and third-party module code in `installed-modules/`. Module data stays in the data folder under `modules/<id>/` when the module is uninstalled.

On macOS the same folders live under `data/store` (or `$TALYX_DATA_DIR`), the installed app uses `~/Library/Application Support/TALYX/Data`, the sign-in item is `~/Library/LaunchAgents/com.talyx.desktop.<hash>.plist` (deleted when the setting is turned off), and API keys are kept in the Keychain.

Set `TALYX_DATA_DIR` to use another folder for both data and your files. Keys with the same name are kept separate per data folder. Uninstalling the app keeps your data.

## A disposable instance

To try a change without touching your everyday data, start an isolated instance with its own data folder, port and modules:

```powershell
& .\.venv\Scripts\python.exe -B -m scripts.dev_host --data-dir output/trial/dev
# in a second terminal
$env:TALYX_DEV_BACKEND = 'http://127.0.0.1:8011'
npm --prefix web run dev -- --port 5174 --strictPort
```

Open `http://127.0.0.1:5174/`. Use `--port` and `--ui-url` to run several instances side by side. To test only the backend and MCP, add `--workspace trial`: the backend opens that workspace and prints its MCP address, with no frontend needed. The data folder is not cleaned up for you; delete it when done.

## Connecting an external AI

Open a workspace and choose **Copy AI connection address** in the workspace menu on the top bar. This gives the workspace's MCP address (`/mcp/workspaces/{contextId}`). For Claude Code:

```powershell
claude mcp add --transport http talyx <address>
```

To inspect MCP calls by hand:

```powershell
& .\.venv\Scripts\python.exe -B -m scripts.dev_ai http://127.0.0.1:8011/mcp/workspaces/<contextId>
```

Then type one JSON request per line: `{"op":"list"}` lists the tools, `{"op":"list","full":true}` prints full declarations, `{"op":"call","name":"platform_read_panel","arguments":{"view":"list"}}` calls a tool, and `{"op":"resource","uri":"talyx://workspace/current-view"}` reads what is on screen.

## Checks

The full set, run from the repository root:

```powershell
& .\.venv\Scripts\python.exe -B -m ruff check .
& .\.venv\Scripts\python.exe -B -m pytest tests -n 4 -m "not timing" --basetemp=output/pt
& .\.venv\Scripts\python.exe -B -m pytest tests -m timing --basetemp=output/pt
& .\.venv\Scripts\python.exe -B scripts/contracts/generate.py --check
npm --prefix web run build
npm --prefix web test
npm --prefix web run test:contracts
& .\.venv\Scripts\python.exe -B scripts/checks/check_i18n.py --strict
```

- The backend suite takes about six minutes with `-n 4`; most of that is tests that start real processes (the multi-process platform, Agent, Developer).
- Tests marked `timing` assert durations, so they run on their own, serially; other processes competing for the CPU would make them fail spuriously.
- A single test that runs longer than 300 seconds stops and prints every thread's stack (the `timeout` setting in `pyproject.toml`).
- Keep `--basetemp` short; deep test paths can exceed the Windows 260-character path limit.
- `pytest tests` includes the dependency boundary check (`tests/governance/test_boundaries.py`); see [scripts/checks](../scripts/checks/README.md) to run it alone.
- Public contracts are generated from code; see [scripts/contracts](../scripts/contracts/README.md).
- Both `pytest` and `npm --prefix web test --` accept specific paths.

The Quant notebook kernel smoke tests run separately from the everyday unit suite:

```powershell
$env:TALYX_NATIVE_SMOKE = '1'
& .\.venv\Scripts\python.exe -B -m pytest tests/native --basetemp=output/pn
Remove-Item Env:TALYX_NATIVE_SMOKE
```

Passing checks do not replace using the change in the real app.

To diagnose a connection, run `.venv\Scripts\python.exe -B scripts/net_check.py` from the repository root. It reports the target, selected route and connection result for each network service. Notification probes only check connectivity.

## Performance

`scripts/perf.py` measures startup, chart loading, interval switching, source-to-screen latency and per-process CPU and memory, against a data folder with a saved workspace. It starts its own backend, frontend and headless Chromium, and stops them when done:

```powershell
& .\.venv\Scripts\python.exe -B -m scripts.perf startup --data-dir output/trial/<name> --workspace <workspace> --out output/startup.txt --close-open
& .\.venv\Scripts\python.exe -B -m scripts.perf load --data-dir output/trial/<name> --workspace <workspace> --out output/load.txt --batch "update all" --seconds 60
```

Both commands change the data folder, so use a disposable one. `scripts/quant_scenario.py` times real Quant scenarios through MCP. Run either with `--help` for the options.

## Building the installer

After installing from source, run:

```powershell
& .\.venv\Scripts\python.exe -B installer/build.py
```

The script builds from the current Git commit, creates the unified Python 3.13 environment, compiles the frontend, and downloads the packaging tools. The result is in `output/installer/` (`TALYX-Setup-x64.exe`, `TALYX-Update-x64-<fingerprint>.exe`, and `dependencies.json`).

### macOS

The same command builds TALYX on Apple Silicon. It stages the same committed tree, embeds the uv managed Python and
the locked environment, compiles the frontend and writes one self-contained app (no Python or Node.js install is
needed on the target Mac):

```bash
PATH="$PWD/.tools/bin:$PATH" .venv/bin/python -B installer/build.py
```

It needs Xcode Command Line Tools (`clang`, `iconutil`), `hdiutil` and Node.js/npm; the Python dependencies come
from the locked unified environment (v0.3.5 installs everything from `uv.lock`, so no extra release
attachments are needed). The result is in `output/installer/`:

- `TALYX.app`: the bundle (embedded Python under `Contents/MacOS/python` and `Contents/lib`, the program under
  `Contents/Resources`, identifier `com.talyx.terminal`, macOS 12 or later).
- `TALYX-Update-macOS-arm64.zip`: the same bundle for the in-app updater, which replaces the whole app.
- `TALYX-Setup-macOS-arm64.dmg`: drag `TALYX.app` to Applications.

The build signs ad-hoc by default, which is enough to launch it locally but is not a distribution signature and does
not let the system grant notification permission. Distributing it needs an Apple Developer account:

```bash
.venv/bin/python -B installer/build.py \
  --identity "Developer ID Application: Your Name (TEAMID)" --notarize
```

Notarization uses `xcrun notarytool`; give it either a keychain profile in `TALYX_NOTARY_PROFILE` or the Apple ID,
team ID and app-specific password in `TALYX_NOTARY_APPLE_ID`, `TALYX_NOTARY_TEAM_ID` and `TALYX_NOTARY_PASSWORD`.
`--identity -` (the default) signs ad-hoc and `--no-sign` leaves the bundle unsigned; `--skip-web` reuses the
checkout's `web/dist` for a quicker iteration.

An ad-hoc signed build is enough to publish on GitHub: users allow it once (System Settings › Privacy & Security ›
Open Anyway, or `xattr -dr com.apple.quarantine /Applications/TALYX.app`), and the in-app updater clears the
quarantine mark from later versions, whose ad-hoc signature always differs, so they open without asking again. A
Developer ID signature plus notarization only removes that first step and keeps Keychain access stable across
versions.

### CI

`.github/workflows/tests-macos.yml` runs on `macos-26` (the current arm64 image; `macos-15` arm64 jobs could not acquire a GitHub-hosted runner on 2026-12-16 and were cancelled after 15 minutes) for pushes to `main`, pull requests and manual runs: locked
`uv sync`, `npm ci`, the Playwright Chromium browser (the frontend tests drive it), the frontend build and tests,
the unit suite, `ruff`, the contract check and the strict translation check. The timing-sensitive tests run
only on a manual dispatch: their performance budgets are calibrated for a quiet machine.

`.github/workflows/release-installers.yml` builds both platforms for a release tag: `build-windows` and
`build-macos` build their own platform's installers and update packages and upload their assets to the draft release
(`scripts/release.py upload`); `publish` checks that both platforms' assets are attached and verified, publishes the
draft and probes every public download URL. There is no separate runtime attachment step: Windows contributes its full
and update installers, and macOS contributes the DMG and the app-update zip. The macOS job is ad-hoc signed unless
these repository secrets are set:

| Secret | What |
| --- | --- |
| `MACOS_CERTIFICATE_P12` | the Developer ID Application certificate, base64 encoded (`.p12`) |
| `MACOS_CERTIFICATE_PASSWORD` | its password |
| `MACOS_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `TALYX_NOTARY_APPLE_ID`, `TALYX_NOTARY_TEAM_ID`, `TALYX_NOTARY_PASSWORD` | notarization (app-specific password) |

With the certificate but without the notary credentials the app is signed and the DMG is not notarized (the job
logs a warning); with neither it is ad-hoc signed.

The workflow checks out the release tag for the build, so the tag must contain `scripts/release.py`; cut release
tags after this workflow is on `main`.
