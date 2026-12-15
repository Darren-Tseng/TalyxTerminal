# macOS 移植計畫

> 狀態（2026-12-15 更新）：**2026-12-15 併入 v0.3.5：Quant 已改為單一 Python 3.13 .venv（pyproject/uv.lock），本文件階段 5-2～5-4 的 Qlib/Nautilus/deep 獨立 runtime、modules/quant/runtime 建置樹與 Phase 7 的 Nautilus 附件 fetch 均已移除/作廢；Chart PyneCore、桌面殼、SDK、Keychain/通知/更新、.app/DMG 與 CI 仍保留**，MT5 仍未移植。以下為歷史狀態（2026-12-10～12-12）：階段 0、1、2 已在 macOS 驗證通過（2026-12-10）；Chart 的 PyneCore 引擎與警示音已在 Apple Silicon 落地（階段 5-1）；Quant 的 Qlib 與研究環境已於 macOS（arm64）可執行（階段 5-2，2026-12-11），深度學習環境（PyTorch 2.15 CPU，含 lightgbm／xgboost 的 OpenMP runtime 修復）亦已可執行（階段 5-3，2026-12-11）；桌面殼階段 3a／3b／3c 完成（Cocoa 視窗、托盤、原生標題列、page zoom、截圖、LaunchAgent、單一實例喚醒，Dock 圖示為 macOS 圓角＋玻璃光澤）；階段 4 完成（Keychain、macOS 原生通知 backend、代理設定讀寫；未打包時系統通知被 macOS 拒絕，走 in-app banner）；階段 5-4 完成（NautilusTrader `+talyx.21` 已以 macOS arm64 重建並通過原生策略測試，策略 runtime 可在 macOS 使用）；階段 6 完成（TALYX.app／DMG／更新用 app zip、ad-hoc 或 Developer ID 簽章與 notarytool 流程、macOS 更新機制；DMG 安裝與啟動已驗收，系統通知仍待 Developer ID／Apple 授權；2026-12-12 另重建含 quarantine 修正的產物）；階段 7 完成（release workflow 拆成 Windows／macOS 建置＋publish job、`macos-15` 測試 workflow、`scripts/release.py`；2026-12-12 首次在 GitHub Actions 實跑，macOS job 通過）
> 分支：`feat/macos-integration` ＝ `feat/macos-chart`（階段 5-1）＋`feat/macos-sdk`（階段 2）＋`fix/macos-pine-soft-kill`（Pine worker 軟停止）；三條都基於 `feat/macos-port`（基底為 upstream `v0.3.3`（`ce81b0d`）＋本地 commit：macOS 計畫、docsq、階段 0/1 環境與驗證）
> 目標：讓 TalyxTerminal 在 macOS（Apple Silicon）上以同等功能執行，並能打包成可安裝的 `.app` / DMG。

TalyxTerminal 原本只支援 Windows x64（macOS arm64 的進度見下方階段）。本文盤點 Windows 綁定、列出移植風險，並把工作切成可獨立驗收的階段。每個階段都能單獨合併，不必等整個移植完成。

> **驗證基準**：2026-12-09 於 `feat/macos-port`（`v0.3.3` 基底＋本地 commits）重跑本盤點；行數用 `wc -l`／python 逐檔計算，Win32 綁定用 grep 樣式統計（樣式與總數見 §1.6），native wheel 的 macOS 可用性查 PyPI JSON。舊版以 0.3.1 為基底，其基底、檔案清單與行數已全部作廢。
>
> **2026-12-15 併入 v0.3.5 註記：** Quant 已改為單一 Python 3.13 `.venv`（`pyproject.toml`／`uv.lock`），本文件階段 5-2～5-4 的 Qlib／Nautilus／deep 獨立 runtime、`modules/quant/runtime` 建置樹與階段 7 的 Nautilus 附件 fetch 均已移除／作廢；Chart PyneCore、桌面殼、SDK、Keychain／通知／更新、`.app`／DMG 與 CI 仍保留。§1、§2 與階段 5-2～5-4 的相關盤點、驗收與限制保留為歷史紀錄。

---

## 1. 現況盤點

專案是「Python 後端 + React 前端 + pywebview 桌面殼」。前端（web/、modules/*/frontend）與平台無關，主要綁定在桌面殼、SDK 的系統呼叫與原生引擎。

### 1.1 桌面殼（host/desktop，11 個 .py 共 2,011 行）

| 檔案 | 行數 | 現在的 Windows 綁定 | macOS 替代方案 |
| --- | --- | --- | --- |
| `frame.py` | 268 | 全部 Win32：`user32` 16 個函式（`LoadImageW`、`DestroyIcon`、`SetWindowLongPtrW`、`CallWindowProcW`、`SendMessageW`、`SetWindowPos`、`IsZoomed`、`IsIconic`、`IsWindowVisible`、`GetWindowRect`、`ShowWindow`、`SetForegroundWindow`、`GetDpiForWindow`、`GetSystemMetricsForDpi`、`GetCursorPos`、`ReleaseCapture`）、11 個 `WM_*`、`NCCALCSIZE_PARAMS`/`MINMAXINFO`。**模組層就執行 `ctypes.windll.user32`（:16），macOS import 即 `AttributeError`** | 以 Cocoa（pyobjc）NSWindow/NSView 重寫：full-size content view、自繪標題列、保留 traffic lights；不需要 WndProc |
| `app.py` | 744 | `pywebview gui="edgechromium"`（:698）、pythonnet/WinForms + `CoreWebView2`（:124/:386/:482/:539、`native.Invoke(Action)` :568）、`pystray` 托盤（:20、:682-691）、`uxtheme` 序號 135/136（:79-82）、`shell32` AUMID（:666）、`kernel32` Mutex（:670/:727）、`CREATE_NO_WINDOW`（:337）、`os.startfile`（:174）、`python.exe`（:334） | `gui="cocoa"` + WKWebView（`native` 物件完全不同，COM 呼叫全部要換）；NSStatusItem（或 `rumps`）托盤；`NSWorkspace` 開檔；AUMID/mutex 移除（改 `instance.py`） |
| `instance.py` | 211 | `kernel32`：`CreateMutexW`/`OpenMutexW`/`ReleaseMutex`/`CreateEventW`/`OpenEventW`/`SetEvent`/`WaitForSingleObject`/`CloseHandle`；`user32.AllowSetForegroundWindow`（:204）。模組層 `ctypes.WinDLL("kernel32")`（:25） | `fcntl.flock` 檔案鎖 + UNIX socket/pipe 喚醒（或 `NSDistributedLock` + DistributedNotificationCenter） |
| `settings.py` | 97 | `import winreg`（:14，macOS 直接 `ModuleNotFoundError`）、Run key 開機啟動（:24、:47-57）、`kernel32.SetThreadExecutionState`（:63-66）、`pythonw.exe`（:35） | `~/Library/LaunchAgents/*.plist`；`IOPMAssertionCreateWithName`（或 `caffeinate`） |
| `dpi.py` | 35 | 僅 `sys.platform == "win32"` 時動作（:14 早退） | 不需修改 |
| `capture.py` | 196 | `user32`：`GetWindowLongPtrW`/`SetWindowLongPtrW`/`IsIconic`/`ShowWindow`/`SetLayeredWindowAttributes`（:31-43）；`CoreWebView2.CapturePreviewAsync`（:167-168） | WKWebView `takeSnapshot`（或 CGWindowListCreateImage）；視窗隱藏/還原只為 Windows 的 layered window 行為 |
| `install.py` | 103 | 更新安裝 helper：PowerShell `-EncodedCommand`（:94-96）、`Get-CimInstance Win32_Process`（:64）、`CREATE_NO_WINDOW`/`CREATE_NEW_PROCESS_GROUP`/`CREATE_BREAKAWAY_FROM_JOB`（:97-101）、`pythonw.exe`（:27）、Inno `/SILENT`（:77） | **已完成（階段 6）**：macOS 走 detached `/bin/sh` helper——等 desktop 結束、`ditto` 解開 app zip、檢查 `CFBundleShortVersionString` 與 codesign、把舊 bundle 移開、換上新 bundle（失敗時還原）、寫 `install.json`、`open` 新版本；Windows 路徑未改 |
| `login.py` | 48 | 無直接 Win32；docstring 仍假設 Windows 啟動工作目錄；需要 `--node` | 可沿用，僅改註解與啟動參數 |
| `bridge.py` | 192 | 無（`/ws/bridge` websockets 二進位框架） | 直接沿用 |
| `__main__.py` | 116 | `CREATE_NO_WINDOW` 啟動 Vite（:88）；其餘平台中立 | 去掉 `creationflags`；node 路徑由 --node 傳入 |
| `__init__.py` | 1 | 無 | - |

**重點：桌面殼在 macOS 連 import 都會失敗**，有三個獨立原因：pyproject 把 `pywebview`/`pystray` 標成 win32-only；`frame.py:16` 在模組層使用 `ctypes.windll`（macOS 沒有）；`settings.py:14` import `winreg`（macOS 沒有）。因此「先跑後端、不碰桌面殼」（階段 1）是唯一低風險起點。

### 1.2 SDK（sdk/talyx_sdk）

| 檔案 | 行數 | 現在的平台分支 |
| --- | --- | --- |
| `jobs.py` | 206 | Win32 Job Object（`CreateJobObjectW`/`AssignProcessToJobObject`/`TerminateJobObject`/`QueryInformationJobObject`/`OpenProcess`/`WaitForSingleObject`）+ `ntdll.NtResumeProcess`（:18-53）；`CREATE_SUSPENDED` 建立程序（:173-181）。**POSIX 分支已存在**：`start_new_session=True`、`os.killpg(pgid, SIGKILL)`（:123-127）、detached 用 `start_new_session`（:200-205）；但 suspend/resume 只有 Win32 實作，POSIX 沒有 `SIGSTOP/SIGCONT` |
| `atomic.py` | 277 | 非 win32 走 `os.replace`（:148）；win32 才用 `msvcrt`、`CreateFileW`、`SetFileInformationByHandle`（POSIX rename 語意，:39-128）、`FILE_SHARE_DELETE` 讀取（:242-266）。**macOS 應已可直接用** |
| `process.py` | 895 | 只有 `WindowsProactorEventLoopPolicy`（:893-894）；其餘平台中立 |
| `uv.py` | 396 | win32 用 `OpenProcess`/`GetExitCodeProcess` 判斷 pid 存活（:72-98）、`Scripts/python.exe`（:158/:347）；非 nt 用 `os.kill(pid, 0)`、`bin/python` |
| `rest_queue.py` | 388 | 同一組 win32 pid 存活檢查（:53-79），非 win32 有 `os.kill(pid, 0)` fallback |
| `network.py` | 793 | `_windows_proxy_settings()` 讀 winreg Internet Settings + `DefaultConnectionSettings` 二進位旗標（:49-85）；**非 win32 回空 dict，等於 macOS 沒有系統代理設定**。PAC 才 import `proxy_windows`（:353） |
| `network_changes.py` | 85 | `iphlpapi.dll` 的 `NotifyRouteChange2`/`NotifyIpInterfaceChange`/`NotifyUnicastIpAddressChange`（:21-39）；**非 win32 直接 return，observation = "unavailable"，沒有路由變更偵測** |
| `recycle.py` | 247 | Windows Shell `IFileOperation`（ole32/shell32，:160-223）。**非 Windows 直接拋 `OSError("... requires Windows")`（:160-161、:227-228）——macOS Trash 尚未實作**（舊版文件說「已有非 Windows 分支，需確認」是錯的） |
| `proxy_windows.py` | 110 | 純 WinHTTP PAC resolver（`WinHttpOpen`/`WinHttpCreateProxyResolver`/`WinHttpGetProxyForUrlEx`…，:35-50）；僅 Windows；macOS 需自己的 PAC 解析或只支援直連 |

**POSIX 路徑，階段 2 已完成**：`atomic.py`（`os.replace`，並行讀者不會看到半份檔案）、`uv.py`／`rest_queue.py`（`os.kill(pid, 0)` fallback，含殭屍行程的已知限制）、`process.py`（事件迴圈設定本來就只在 win32 套用）、`jobs.py` 的「結束整棵樹」路徑（`start_new_session` ＋ `killpg`；POSIX 不需要 Windows 那種「先 suspended 建立再指派 Job」的窗口，因此沒有 suspend/resume API）。**階段 2 新寫**：`recycle.py` 的 macOS Trash（同磁碟 `os.rename`，跨磁碟寧可失敗也絕不永久刪除）、`network.py` 讀 `scutil --proxy` 的系統代理（手動代理＋例外清單）、`network_changes.py` 以 3 秒輪詢 `getifaddrs` 偵測路由變化。**仍待後續**：macOS 的 PAC/WPAD resolver（目前 fail closed，回 `network_pac_unsupported`）。

### 1.3 Host 系統整合

| 檔案／目錄 | 行數 | Windows 限定的部分 | macOS 做法 |
| --- | --- | --- | --- |
| `host/secrets.py` | 227 | `Advapi32` Credential Manager（`CredWriteW`/`CredReadW`/`CredDeleteW`/`CredFree`）；`sys.platform == "win32"` 用，darwin 現在用 Keychain，其他平台／取用被拒時才 `MemorySecrets` | **已完成（階段 4）**：`KeychainSecrets`（Security framework generic-password，service `TALYX`、account＝`Secrets.target()`、UTF-8、1..2560 bytes；update→add→update 處理競爭）；darwin 啟動時探測 Keychain，不可用才 warning＋`MemorySecrets`；Windows 路徑逐位元組未改（`tests/unit/test_secrets_keychain.py` 22 個測試，含真 Keychain 跨實例持久化） |
| `host/notifications/` | 79+573+61+499+146+418 = 1,776 | 只有兩個檔是 Windows：`toast.py`（`windows_toasts.InteractableWindowsToaster`）、`aumid.py`（HKCU `AppUserModelId`）。`adapters.py`（Telegram/Feishu/Discord/DingTalk/Webhook）與 `service.py`（持久化投遞）平台中立。**v0.3.1 這裡是單一檔 `host/notifications.py`（469 行），v0.3.3 才拆成套件** | **已完成（階段 4）**：`host/notifications/macos.py` 的 `MacToasts`（UserNotifications／pyobjc：授權檢查與請求、`UNMutableNotificationContent`＋`UNNotificationRequest`、點擊 delegate、所有等待 5 秒上限）；`Toasts` 在 darwin 轉給它，Windows 路徑未改。未打包的 Python.app 沒有 LaunchServices 身分，macOS 直接拒絕授權 → 明確回 `ContractError("unavailable")`，`host/app.py` 的 in-app banner fallback 接手（`tests/unit/test_notifications_macos.py` 21 個測試，全部 fake framework） |
| `host/updates.py` | 412 | 整個更新流程綁 Windows installer：`TALYX-Setup-x64.exe`（:46）、`TALYX-Update-x64-<fp>.exe`（:48）、`.part` 檔名（:50）、下載到 `TALYX-{kind}-{version}.exe`（:344）、讀 `install.json` 與 Inno 退出碼；`platform.updates.*` 的宣告也以「有 Windows installer」為前提（`host/platform/declarations.py`:787） | **已完成（階段 6）**：darwin 選擇 release 的 `TALYX-Update-macOS-arm64.zip`（整個已簽章 bundle），沿用同一套下載、續傳、SHA-256 校驗與筆記流程，下載為 `.zip`；Windows 的 update package／full installer 分流未改。宣告與產生的 contract／SDK 型別改為平台中立 |
| `host/settings.py` | 139 | 無 Windows 呼叫（module/workspace 設定的儲存與驗證） | 直接沿用 |
| `host/platform/` | 0+1,349+3 | 本身無 Win32；但 `declarations.py` 是整個 platform 的 public actions/streams（視窗、panel、workspace、settings、secrets、updates、notifications），其中 updates/installer/toast 的語意是 Windows 的 | 行為改寫，非綁定改寫 |
| `host/desktop_effects.py` | 56 | 無 Win32；把 General settings（開機啟動、保持清醒）套到桌面 | 改接 LaunchAgent / 電源 assertion |
| `host/__main__.py` | 66 | `WindowsProactorEventLoopPolicy`（:46-47）；main 只在 win32 建立 `HostInstance`（:50-54） | 移除事件迴圈設定；HostInstance 換平台單例 |
| `host/app.py`、`host/supervisor.py` | 1,271 / 317 | 平台中立（只有 Windows 檔案鎖註解與 toast fallback） | 直接沿用 |

### 1.4 原生引擎與平台限定模組

| 項目 | 位置與證據 | v0.3.3 現況 | macOS 風險 |
| --- | --- | --- | --- |
| Python 依賴解析 | `pyproject.toml`：`pywebview`/`pystray`/`Pillow`/`windows-toasts`/`MetaTrader5` 全標 win32；`[tool.uv] environments = ["sys_platform == 'win32' and python_version == '3.13'"]`；`[tool.uv.sources]` 的 pynesys-pynecore 指到 win_amd64 wheel | `uv.lock`（3,222 行、208 packages）有 257 處 `win_amd64`、**0 處 `darwin`**、僅 7 行 `sys_platform` marker（本分支重新 lock 後已加入 darwin 解析，見階段 0）；`installer/build.py` 另外下載 win_amd64 的 `uv-0.12.21` wheel | 加 darwin environment 與平台 markers、pynesys 改依平台選 wheel，再重新 `uv lock`——這是階段 0 的硬門檻 |
| PyneCore（Chart 的 Pine 引擎） | 兩顆客製 wheel：`...win_amd64.whl`（1,982,976 B）與 `...macosx_11_0_arm64.whl`（1,979,896 B），位於 `modules/chart/backend/engine_materials/` | `scripts/build_chart_engine.py` 對 **PyPI 上游 wheel** 套用同一組客製 patch（只改 `.py` 與 `WHEEL`/`RECORD`，平台原生 `.pyd`/`.so` 原樣保留）；`identity.json` 以 `platforms` 分組記錄兩顆 wheel 的雜湊與上游來源 | **已解決（arm64）**：`uv.sources` 依 `sys_platform == 'win32'` 或 `darwin and platform_machine == 'arm64'` 選 wheel，`uv.lock` 同時含兩個平台解析；Intel macOS 暫無 wheel |
| Qlib（Quant research；**v0.3.5 已移除**） | `modules/quant/runtime/wheels/pyqlib-0.9.8-1talyx-cp312-cp312-win_amd64.whl`（698,446 B）＋ `upstream/qlib-v0.9.8.tar.gz` | research 環境固定 Python 3.12（`modules/quant/runtime/README.md`），所以 **cp312 是刻意的、不是與 3.13 不相容**（舊版文件寫錯）。建置腳本 `build_qlib_upstream.py` 用 MSVC + Windows SDK（`microsoft.windows.sdk.cpp`、`cl.exe`） | 需從 vendored sdist 以 clang/Cython 重建（PyPI 查無 pyqlib 0.9.8）；另需驗證研究環境的原生相依（SCIP、QuantLib 等）在 arm64 可編 |
| NautilusTrader（Quant strategy；**v0.3.5 已移除**） | `modules/quant/runtime/strategy.identity.json`：`nautilus_trader-2.0.0rc8+talyx.21-cp313-cp313-win_amd64.whl`（76,008,199 B）＋ source archive（13,107,894 B） | 上游 rc8 有 `cp313-macosx_11_0_arm64` wheel，但 `+talyx.21` 客製（dYdX 移除、fee/交易條件 patch）必須自行重建；`modules/quant/runtime/build/nautilus.py` 硬編 MSVC/Windows SDK、`cmake.exe`/`nasm.exe`/`cargo.exe`/`maturin.exe`，Rust 1.99.1 + CMake + NASM + maturin | **已解決（階段 5-4）**：`build/nautilus.py` 依主機選 `tools.json`／`tools-macos.json`，以固定 Rust／CMake／maturin 與 Xcode clang 重建同一棵 patched 樹，產出 `cp313-macosx_11_0_arm64` 輪並以 `strategy-macos.lock` 跑原生驗收 |
| Deep learning runtimes（**v0.3.5 已移除**） | `modules/quant/runtime/deep-cpu.lock`、`deep-cuda.lock`（各 4,765 行，0 個 `macosx`；`build_deep_locks.py` 直接找 Windows wheel） | 只有 Windows cp312 的 lock | **已解決（階段 5-3）**：`deep-cpu-macos.lock`（223 packages，PyTorch 2.15.0 的 PyPI arm64 wheel；macOS 沒有 CUDA 變體）；`build_deep_locks.py` 改為 `--platform`；另修掉 lightgbm／xgboost 對 Homebrew `libomp` 的依賴 |
| MT5 交易源 | `modules/market/backend/sources/mt5_worker.py`（473 行，`ctypes.wintypes`/`kernel32`）；pyproject 的 `MetaTrader5` 已標 win32-only | Windows 限定 | 功能旗標隱藏（或遠端 Windows 連線） |
| Notebook kernel 中斷（原 Qlib） | `modules/quant/backend/kernels.py`（699 行，:38-51）、`modules/quant/native/kernel_launch.py`（92 行，:24-32/:58） | Windows named event（`SetEvent`/`WaitForSingleObject`）中斷 notebook cell | macOS 需 signal/IPC 方案 |
| Screener worker pool | `modules/market/backend/screener_parts/worker_pool.py`（第 3-4 行自述 Windows Job Object） | 透過 `talyx_sdk.jobs`；POSIX 走 `killpg`，**可用** | 低（確認 tree kill 行為即可） |
| 程序記憶體回報 | `modules/quant/native/process_memory.py` | Windows `K32GetProcessMemoryInfo`，但有 `psutil` / `resource.getrusage` fallback（:29-43） | 低 |
| Chart 警示音 | `modules/chart/backend/alert_sound.py`（約 700 行） | 播放前先渲染成 16-bit PCM；Windows 走 `winmm.waveOut*`，macOS 走系統內建 `afplay`（`afplay_play`：寫暫存 WAV、`stop_event` 15 ms 內中止並刪檔）；其他平台明確靜音（`silent_play`） | **已完成**：零額外依賴；若之後要更低延遲或裝置選擇，再換 CoreAudio/AVAudioPlayer |
| Quant 套件解析 | `modules/quant/backend/packages.py:422` | `uv pip compile --python-platform windows` | 改成目前平台（或每平台各一份 lock）；2026-12-15 併入 v0.3.5 後已改寫為 `.venv`＋`ctx.environments` overlay，獨立 lock 移除 |
| Quant 程序環境（v0.3.5 已移除） | `modules/quant/backend/native_environment.py:113`、`research_process.py`、`object_runs.py` | 只挑 Windows 環境變數（`SystemRoot`/`LOCALAPPDATA`…） | 改挑 macOS 的（`HOME`/`TMPDIR`/`PATH`），確認子程序可啟動 |
| Agent／Developer 檔案整合 | `modules/agent/backend/files.py:106`、`bots/api.py:471-473`（`explorer.exe /select`）、`settings_pages.py`（`os.startfile`）；`experience_md.py` 有 msvcrt/fcntl 雙分支；`modules/developer/backend/projects/service.py` 走 Windows Recycle Bin | Windows 檔案總管／資源回收筒 | `open`/`NSWorkspace`、Finder reveal、macOS Trash（搭配 `recycle.py`） |
| futu-api | pyproject `futu-api>=10,<11` | 純 Python client，但需 OpenD gateway | 需確認 macOS OpenD 版本與 arm64 可用性 |

### 1.5 建置與打包

| 項目 | 現況 | macOS |
| --- | --- | --- |
| `installer/setup.iss`（205 行） | Inno Setup：`AppMutex=TALYX.Desktop`（:7-8）、`{localappdata}`（:9）、`pythonw.exe`/`launch.py` 捷徑（:53-60）、WebView2 bootstrap（:49、:190-191）、更新包依賴指紋檢查 | **已完成（階段 6）**：由 `installer/macos.py` 產生 `TALYX.app`（`Info.plist`：`com.talyx.terminal`、macOS 12 下限、`AppIcon.icns`、`LSUIElement` false——pywebview 會把 activation policy 設回 regular，托盤是 accessory 而非 app 模式）、`TALYX-Update-macOS-arm64.zip` 與拖曳安裝的 DMG（app＋Applications 連結） |
| `installer/build.py`（229 行） | `git archive` → 複製 managed python 成 `app/python/python.exe`（:98/:126-132）、`uv sync --locked`（:133）、`nodejs_wheel/node.exe`（:139）、`npm.cmd`/`node`（:142-145）、下載 win_amd64 `uv-0.12.21` wheel（:36-39）、下載 Inno（:33）與 WebView2（:35/:175-181），輸出兩顆 `.exe`＋Nautilus 附件（v0.3.5 已移除 Nautilus 附件） | **已完成（階段 6）**：darwin 交給 `installer/macos.py`（自製 bundle 腳本，不用 py2app／PyInstaller）。同一份 `git archive`＋`uv.lock`＋前端編譯；managed Python 直接嵌入 bundle（`Contents/MacOS/python`、stdlib 與 site-packages 在 `Contents/lib`），console scripts 變成 portable shim 放在 `Contents/Resources/bin`，（原本 Nautilus macOS 輪與 source 依 identity 驗 SHA-256，2026-12-15 併入 v0.3.5 後已移除），uv 0.12.21 的 arm64 wheel 也釘 URL／SHA-256 |
| `installer/launch.py`（167 行） | `LOCALAPPDATA`（:20）、`node.exe`（:12）、`pythonw.exe`（:95）、`user32.MessageBoxW`（:56/:58） | **已完成（階段 6）**：偵測 bundle 佈局，預設 data root 為 `~/Library/Application Support/TALYX/Data`，PATH 加 `Contents/Resources/bin` 與 `nodejs_wheel/bin`，從 Finder 啟動（非 TTY）時把 stdout/stderr 導到 `desktop.log`；Windows 路徑保留 |
| `installer/frontend.mjs`（35 行） | 平台中立（web bundle） | 沿用 |
| CI `.github/workflows/release-installers.yml` | **已有**（v0.3.2 起）：`runs-on: windows-latest`、45 分鐘、managed Python 3.13.14、pwsh 抓 Nautilus 附件（v0.3.5 已移除）、`installer/build.py`、上傳並驗 SHA-256 後發布 | 舊版文件「CI：無 GitHub Actions」已過時；需加 `macos-15`（arm64）job 與 `macos` 發佈流程（階段 7 已完成；2026-12-15 併入 v0.3.5 後保留多 job 但移除 Nautilus 附件 fetch） |
| `scripts/` 建置工具 | `build_chart_engine.py`（147 行，硬編 win_amd64 上游 URL/wheel 名）、`build_research_runtime.py`（215 行，`--python-platform windows`）、`build_qlib_upstream.py`、`build/nautilus.py`、`build_deep_locks.py` 全部 Windows 工具鏈；`scripts/perf*.py` 讀 Windows 程序事實（`perf.py:788-789` 非 win32 直接結束） | macOS 版：改 URL/平台參數、以 clang/Cargo 重建（階段 5-1／5-2／5-3／5-4 已完成 Chart、Qlib／研究環境、deep learning locks、Nautilus；2026-12-15 併入 v0.3.5 後只剩 Chart PyneCore 的 `scripts/build_chart_engine.py`，其餘 Quant runtime 建置工具已移除） |
| `docs/development.md`（193 行） | 全部 PowerShell／Windows（WebView2、winget、`.venv\Scripts`、`npm.cmd`、260 字元路徑限制） | **已完成（階段 0／1／6）**：macOS（zsh）章節、套件建置與簽章／公證說明 |

### 1.6 統計基準（本次重算）

以兩個 grep 樣式統計「含 Win32 呼叫／綁定」的 Python 行數，排除 `.venv`、`.tools`、`node_modules`、`output`：

- **嚴格樣式**（`ctypes.windll|WinDLL|oledll`、`winreg.*`、`msvcrt.`、`wintypes`、`windows_toasts`、`CoreWebView2`）：產品程式（host/、sdk/、modules/、installer/、scripts/）**27 檔 / 199 行**；含 tests/ 為 31 檔 / 228 行。
- **較寬樣式**（再加 `CREATE_NO_WINDOW`、`CREATE_BREAKAWAY_FROM_JOB`、`os.startfile`、`SetThreadExecutionState`、`CreateFileW`、`WinHttp`、`iphlpapi`、`SetWindowLongPtr`、`GetDpiForWindow`、`MessageBoxW`、`pythonw.exe`、`powershell.exe`）：產品程式 **33 檔 / 261 行**；含 tests/ 為 39 檔 / 304 行。
- 分佈（嚴格）：host/ 9 檔 87 行、sdk/ 8 檔 64 行、installer/ 1 檔 2 行、scripts/ 2 檔 21 行、modules/ 7 檔 25 行、tests/ 4 檔 29 行。
- `host/desktop` 11 個 `.py` 共 **2,011 行**，其中嚴格樣式 70 行（frame 32、instance 19、settings 6、app 5、dpi 4、capture 4）。

---

## 2. 主要風險

1. **NautilusTrader 客製 wheel 重建（歷史；階段 5-4 曾解決，2026-12-15 併入 v0.3.5 後 Nautilus 已自 Quant 移除，本項作廢）。** 原本 `+talyx.21` 只有 win_amd64、76 MB；上游雖有 macOS arm64 wheel，但客製 patch 必須自行重建，而 `build/nautilus.py` 寫死 Windows 工具鏈。階段 5-4 把建置平台化（`build/tools-macos.json`：Rust 1.99.1 aarch64-apple-darwin、CMake 3.31.9、maturin 1.15.0；clang 來自 Xcode），以同一棵 patched 樹產出 `cp313-macosx_11_0_arm64` 輪，`strategy-macos.lock` 與 `strategy.identity.json` 的 `platforms` 各自記錄兩平台。
2. **桌面殼不是「換一行」而是重寫。** `frame.py`（268 行）是完整的 Win32 WndProc 無邊框視窗；`app.py`（744 行）直接依賴 pythonnet/WinForms 與 `CoreWebView2` COM。pywebview 在 macOS 的 cocoa backend 物件模型完全不同，沒有可共用的 native 層。
3. **桌面殼在 macOS 連 import 都會失敗。** 三個獨立原因（pyproject markers、`frame.py` 模組層 `ctypes.windll`、`settings.py` import winreg）。任何測試若 import `host.desktop.app`（例如 `tests/unit/platform/test_desktop_lifecycle.py`）在 macOS 會直接 collection error，需先補 skip。
4. **憑證儲存（階段 4 已補）。** 非 Windows 原本是 `MemorySecrets`（API key 重啟就消失）；階段 4 的 `KeychainSecrets` 讓 darwin 的 Agent／Market／代理密碼／通知憑證跨重啟保留（實測跨 process 與 Host 重開都讀得回來）。Windows Credential Manager 路徑未動。
5. **更新機制（階段 6 已補）。** Windows 仍是 Inno Setup + PowerShell helper；macOS 改成「整個已簽章 app bundle 的 zip」：`host/updates.py` 依平台選檔、沿用下載／續傳／SHA-256，`host/desktop/install.py` 的 detached `/bin/sh` helper 等在跑的程序結束後用 `ditto` 解開、檢查版本與 codesign、換掉 bundle（失敗還原）、寫 `install.json` 並 `open` 新版本。兩邊共用 `install.json` 的結果語意與 release notes 流程。
6. **網路語意（階段 2 已補一半）。** macOS 現在會讀 `scutil --proxy` 的系統代理與例外清單，路由變更改成 3 秒輪詢 `getifaddrs`；但 PAC/WPAD 仍沒有 macOS resolver（目前 fail closed，回 `network_pac_unsupported`），而且輪詢偵測不到「介面與位址不變、只有路由表／閘道改變」的變化。
7. **原生 runtime 供應鏈（歷史；2026-12-15 併入 v0.3.5 後作廢）。** Qlib 從 sdist 重建（MSVC-only 腳本）、Deep 學習 locks 全部 Windows、Quant 套件解析寫死 `--python-platform windows`；這些不影響「後端先跑起來」，但會卡住階段 5。v0.3.5 已把 Quant 改成單一 Python 3.13 `.venv`（`pyproject.toml`／`uv.lock`），整個獨立 runtime 建置樹移除。
8. **測試覆蓋。** `tests/platform/` 22 個 test 檔＋harness、98 個 test；其中 `test_desktop.py` 整個模組（7 個 test）已 win32-gated。另有 WinHTTP 6、Windows 回收筒 4、COM 1、named-event 1 個 test 已 gate，但 `test_desktop_lifecycle.py` 沒有 gate（見風險 3）。
9. **環境頻寬。** 開發機 PyPI 實測每連線約 50–90 KB/s；`uv.lock` 有 208 個 package，全量 `uv sync` 可能數小時，需 mirror 或分批。
10. **POSIX 程序樹語意（階段 2 帶出的新限制）。** POSIX 的 `jobs.spawn()` 一律開新 session，外層 Job 的 `terminate()` 不會像 Windows Job Object 那樣連帶結束模組再 spawn 的子樹；正常 Activity 停止會逐一 terminate 已追蹤的 Job，但 Host 強制重啟模組時，模組自己 spawn 的 session 可能留在執行中。另外 PyneCore 的 `request.security` context 會在 macOS 配置 POSIX semaphore（每個 context 數個 `multiprocessing` 的 Event/Lock/Condition；對 PyneCore 來說 semaphore 是必要的跨程序同步，除非重寫它的 security IPC，否則無法移除）。這些名字由 CPython 的 `multiprocessing.resource_tracker` 在整棵程序樹結束時 unlink；原本 Pine worker 用 `killpg(SIGKILL)` 收尾，會連 tracker 一起殺，名字就留到重開機，重複中斷的 Chart 測試會耗盡 `kern.posix.sem.max`（10,000）而出現 `Errno 28`。已改為 `Job.stop()`：先 SIGTERM（tracker 忽略 SIGTERM、看到 EOF 就 unlink），整組清空才結束，逾時才 SIGKILL；`scripts/check_semaphores.py` 可量測剩餘可用數。斷電、kernel panic 或外部硬 SIGKILL 仍可能漏。**驗證（2026-12-10，重開機後）**：`pytest tests/unit/chart -m 'not timing'` 連跑兩輪都是 223 passed，每輪前後 `check_semaphores.py` 同為 9,892 可用；先前未修好 group 輪詢 EPERM race 的幾輪所留下的名字仍在，需重開機才會消失。

---

## 3. 分階段工作

### 階段 0：環境與依賴（2026-12-09 完成）

- [x] 安裝 uv：**工作區本地** `.tools/bin/uv`（0.13.13，aarch64-apple-darwin，由 PyPI wheel 解出，不動系統 PATH）；PyPI 設阿里雲 mirror（`UV_DEFAULT_INDEX=https://mirrors.aliyun.com/pypi/simple/`）。實測 mirror 約 300 KB/s，預設線路只有 5–90 KB/s，13 秒 vs 數小時
- [x] `pyproject.toml`：`[tool.uv] environments` 加入 `sys_platform == 'darwin' and python_version == '3.13'`
- [x] `Pillow` 改為 `win32 or darwin`（Agent 模組需要 PIL；未改前 agent 模組起不來）；`pywebview`/`pystray`/`windows-toasts`/`MetaTrader5` 維持 win32（階段 3 再處理）
- [x] `pynesys-pynecore` 依平台：`sys_platform == 'win32'` 或 `darwin and platform_machine == 'arm64'`；macOS 的 arm64 客製 wheel 已於階段 5-1 建好並納入 `uv.lock`
- [x] `uv lock` 成功（209 packages，含 darwin 解析 fork）＋ `uv sync` 完成：`.venv` 使用 Homebrew Python 3.13.2，`import host` 與 agent 依賴（langchain 1.8.3、deepagents）都可載入
- [x] `.gitignore` 加入 `/.tools/`、`/.cache/`（本地 uv、pip/npm cache）
- [x] `docs/development.md` 增加 macOS 章節（安裝、mirror、執行、已知限制）

**驗收：** 已達成——`uv sync` 在 macOS 完成，`python -c "import host"` 不因平台錯誤失敗，`uv.lock` 含 darwin 解析結果。

> darwin 的 `pyobjc` 依賴與 `pywebview`／`pystray` marker 已在階段 3a 放寬（`uv.lock` 帶進 pyobjc 13.1），桌面殼在 macOS 可 import 並開窗。

### 階段 1：後端先跑起來（最高價值，2026-12-09 主要路徑通過）

目標是**不碰桌面殼**，用瀏覽器驗證核心功能。

- [x] `python -m host` 在 macOS 啟動（`host/__main__.py` 的 win32 分支已有 guard，不會碰桌面模組）：5 個模組全部 ready
- [x] `npm --prefix web ci && npm --prefix web run dev`：Node 23.10.0 / npm 11.19.0，`vite build` 1.04s 成功
- [x] 瀏覽器開啟 UI：Home 畫面完整渲染（時鐘、時區、Workspaces、Community「5 installed」）；截圖 `output/evidence/talyx-macos-home.png`
- [ ] 實際開一個 workspace 操作 Market / Chart / Agent（尚未做；下面「下一步」）
- [x] `pytest tests -n 4 -m "not timing"` 跑完並記錄失敗清單：97 failed / 2653 passed / 444 skipped / 1 error，20m40s（分類見下）
- [ ] `scripts/dev_host.py` 可用（尚未測）

**驗收：** 後端與前端在 macOS 可執行、瀏覽器可開 UI、測試失敗清單已分類——已達成前半；「實際操作 workspace」尚未驗收。

#### 階段 1 驗證結果（2026-12-09）

環境：macOS arm64、Homebrew Python 3.13.2（`.venv`）、uv 0.13.13（工作區本地）、阿里雲 PyPI mirror。指令：`python -m pytest tests -n 4 -m "not timing"`。

| 類別 | 數量 | 證據／原因 | 處置 |
| --- | --- | --- | --- |
| Chart：PyneCore 未安裝 | **81** | 49 個 `JSONDecodeError`（chart 模組子行程起不來，回應為空）＋16 個模組 `TimeoutError`／pytest 300s timeout＋6 個 `ModuleNotFoundError: pynecore`；集中在 test_pine_engine(20)、test_chart_flow(12)、test_pine_requests(8)、test_pine_resilience(8)、test_visible_range(7) 等 | **已修復（階段 5-1）**：arm64 客製 wheel 進 `uv.sources` 後，`tests/unit/chart` 全部通過（223 passed） |
| Windows-only 路徑 | 5 | `ctypes.WinDLL`（2）、`winreg`（desktop settings）、`ntpath._getfinalpathname`、AUMID；`test_desktop_lifecycle.py` 整個 collection error | 階段 2/3 gating 或 macOS 分支 |
| 開發工具不在 PATH | 2 | `test_proxy_transports` 直接呼叫 `uv`；本機 uv 在工作區 `.tools/bin` | 測試前 `PATH="$PWD/.tools/bin:$PATH"`，或在 macOS 章節說明 |
| Quant／Qlib 未安裝 | 2+ | `test_every_qlib_operator_is_offered`、factor run 失敗（Qlib 只有 win_amd64 wheel） | **已修復（階段 5-2；歷史）**：macOS arm64 的 Qlib wheel 與 `research-macos.lock` 落地後，Qlib operator 測試與 factor native 測試全部通過；2026-12-15 併入 v0.3.5 後 Qlib 與整個獨立 runtime 已移除 |
| 其他待查（可能平台相關） | ~7 | job object／process tree（test_foundation、test_workspaces）、market 日期（test_market_read_benchmark）、updates 安裝 helper、notifications aumid、agent 資料夾競態 | **已 triage**：job object 由階段 2 改成平台中立；其餘是 Windows-only 路徑，暫以 `skipif` gate，見階段 2 驗收的清單 |

> 這階段決定「核心邏輯是否真的跨平台」，風險最低、資訊量最大，建議先做。

### 階段 2：SDK 可攜性（2026-12-10 完成，`feat/macos-sdk`）

- [x] `atomic.py`：macOS 走 POSIX `os.replace`；`write_atomic`／`read_*_shared` 補測試，並驗證並行讀者只會看到舊檔或新檔（`tests/unit/test_sdk_posix_files.py`）
- [x] `jobs.py`：POSIX 以 `start_new_session` ＋ `killpg` 結束整棵樹；用真實子程序樹驗證父程序、孫程序、detached 程序與重複 terminate/close（`tests/unit/test_sdk_jobs_posix.py`）。**不補** `SIGSTOP/SIGCONT`：Windows 的 suspended 建立只是「指派進 Job 前不讓子程序逃逸」的窗口，POSIX 的 `start_new_session` 已保證同一件事，而且沒有任何呼叫端需要暫停一棵執行中的樹
- [x] `process.py`：事件迴圈政策原本就只在 `sys.platform == "win32"` 時設定，macOS 不需改動
- [x] `uv.py`、`rest_queue.py`：`os.kill(pid, 0)` fallback 驗證（本行程、已回收的 PID、EPERM 視為存活、非數字識別碼；殭屍在父程序回收前仍算存活，已寫成文件化測試）
- [x] `recycle.py`：**macOS Trash**——同磁碟以 `os.rename` 移到 `~/.Trash`、Finder 式 `"name 2"` 命名、沿用身分驗證；跨磁碟（EXDEV）明確報錯且**絕不永久刪除**；Windows IFileOperation 路徑未動（`tests/unit/test_sdk_recycle_macos.py`）
- [x] `network.py`：macOS 讀 `/usr/sbin/scutil --proxy`（HTTP/HTTPS/SOCKS、例外清單、PAC/WPAD 旗標），映射成與 Windows 相同的設定字典形狀；失敗一律 `NetworkConfigurationError`，不會靜默直連；PAC 在 macOS 明確回 `network_pac_unsupported`（`tests/unit/test_sdk_network_macos.py`）
- [x] `network_changes.py`：macOS 用 `ctypes` 的 `getifaddrs(3)` 每 3 秒取介面／位址／連結層簽章，變化時遞增 `epoch`；`observation = "macos_network_poll"`。Windows iphlpapi 路徑未動
- [x] `tests/unit/platform/test_foundation.py`：把 Windows Job Object 嵌套語意的測試明確 gate／改成平台中立（POSIX `spawn()` 一律開新 session）

**驗收（2026-12-10，`feat/macos-integration`）：** 完整 `pytest tests/unit` 在 macOS 全綠——收集 2,738 個測試、2,673 passed、65 skipped、0 failed（含 Chart 223 個與階段 2 新增的 60 個 SDK 測試）；`scripts/check_semaphores.py` 在跑前跑後都是 9,892 個可用名字（沒有洩漏）；`uv lock --check` 通過。先前只跑到 SDK 子集，是因為 semaphore 被舊版 `killpg(SIGKILL)` 收尾耗盡，重開機後才能跑完整輪。

**已明確 gate 的 Windows-only 測試（共 7 處）：** `test_agent_runtime`（`ntpath._getfinalpathname`）、`test_market_read_benchmark` ×2（`scripts.perf_proc` 讀 kernel32）、`test_notifications_toast`（AUMID／`winreg`）、`test_updates`（PowerShell 安裝 helper）、`test_quant_factor_formula`（Qlib operator）、`test_quant_factor_names`（POSIX 路徑遮蔽）、`tests/unit/platform/test_desktop_lifecycle.py`（整個模組 import `host.desktop`）。前四項由階段 3／4 的桌面與系統整合處理，後兩項屬階段 5。（2026-12-15 註記：本清單為階段 2 當時狀態；Qlib 相關測試與 Quant 獨立 runtime 已隨 v0.3.5 移除。）

**已知限制（POSIX 與 Windows Job Object 的語意差）：** POSIX 的 `spawn()` 一律開新 session（否則 `killpg` 會殺到模組自己），所以外層 Job 的 terminate 不會連帶結束模組再 spawn 的子樹；正常停止走 `Activity.stop()` 會逐一 terminate 已追蹤的 Job，但 Host 強制重啟模組時，模組自己 spawn 的 session 可能留在執行中。這是後續（階段 3 桌面殼／supervisor）要處理的項目。

### 階段 3：桌面外殼（3a／3b／3c 完成，2026-12-10）

- [x] `instance.py`：POSIX 單一實例改成 advisory file lock（`<data>/desktop.lock`、`<data>/host/instance.lock`），喚醒改成 unix socket（`/tmp/talyx-desktop-<hash>.sock`）；`host/__main__.py` 在所有平台都寫 `instance.json`（desktop bridge 用它拿 `desktopToken`）
- [x] `app.py`：macOS 走 `gui="cocoa"` 與 pywebview 的 Cocoa 事件（原生 `NSWindow`），跳過 AUMID／AppMutex／托盤／uxtheme；`os.startfile` → `open`；後端與 Vite 各自一個 process group（POSIX 以 `killpg` 收尾）
- [x] `frame.py`：Win32 setup 收進平台分支，macOS 不建立自訂框（保留原生標題列）
- [x] `dpi.py`：非 win32 早已早退
- [x] `cocoa.py`（新，3b）：AppKit 小工具層——`apply_titlebar`（標題文字隱藏、標題列背景透明，traffic lights 與拖曳／雙擊縮放／邊緣調整都留給 macOS）、`set_page_zoom`／`page_zoom`（WKWebView `pageZoom`）、`toggle_zoom`／`is_zoomed`（`NSWindow.zoom:`，標準視窗框不會蓋到選單列）、`install_app_delegate`（Cmd+Q／Dock Quit 走桌面自己的 exit preview、按 Dock 圖示叫回視窗）、`icon_png`／`nsimage`（選單列徽章與 Dock 備援）、`APP_ICON`、`call_on_main`
- [x] 標題列（3b）：**不自繪 Cocoa frame**。保留 macOS 原生標題列與 traffic lights，只隱藏標題文字並把標題列背景設為透明（`titlebarAppearsTransparent`），讓視窗背景色與 App 頂欄連成一片；Windows 的 `frame.py` 在 macOS 不建立（給 stub）。自繪會失去雙擊縮放、邊緣調整、全螢幕與輔助使用行為，不值得為外觀重做；前端在 `platform === "darwin"` 時也不再畫自己的 minimize／maximize／close，也不從頂欄拖曳或調整視窗
- [x] 托盤（3b）：`host/desktop/tray.py` 用 pyobjc `NSStatusItem` 直接做「Open TALYX／Quit」，在 `webview.start()` 之前於 AppKit 主執行緒建立（pystray 的 macOS backend 需要同一個主執行緒，與 pywebview runloop 組合反而脆弱，所以不用）。托盤建不起來時視窗不以隱藏模式啟動，關窗即結束
- [x] `--start-in-tray`（3b）：macOS 可用（視窗 `hidden` 建立；托盤 Open、第二次啟動或 Dock 圖示都會叫回）
- [x] `layoutScale` → WKWebView `pageZoom`（3b）：載入後、設定變更與 bridge 重連時各自套用；前端既有的 `setZoom`（layoutScale 的桌面路徑）直接生效
- [x] 最大化（3b）：`window_maximized` 讀 `NSWindow.isZoomed`，toggle 用 `zoom:`；不再用 pywebview 的 `maximize()`（它把視窗放到整個螢幕框，會蓋到選單列）
- [x] 隱藏時停渲染（3b）：不需程式碼——實測 WKWebView 在視窗 `orderOut`（或被完全遮住）時把 `document.visibilityState` 轉為 `hidden`，頁面動畫／計時器依此暫停，視窗回來再轉 `visible`；Windows 要手動隱藏 WebView2 控制項才拿到的行為，macOS 由系統自己給
- [x] `capture.py`（3b）：WKWebView `takeSnapshotWithConfiguration`（AppKit 主執行緒、`AppHelper.callAfter`）→ `NSBitmapImageRep` 記憶體轉 PNG，沿用同一段 panel rect JS 與 `crop_box`；Windows 的 WebView2 路徑保持不變。隱藏視窗快照會回最後一張畫面（不懸掛），整張空白則明確報錯
- [x] `settings.py`／`desktop_effects.py`（3c）：`launchOnLogin` 在 macOS 寫 `~/Library/LaunchAgents/com.talyx.desktop.<identity>.plist`（`RunAtLoad`、`--start-in-tray`、`TALYX_DATA_DIR`、WorkingDirectory、日誌路徑；原子寫入、關閉時刪除）。不在啟用時呼叫 `launchctl bootstrap`，避免立刻多開一個實例（等同 Windows Run key 下次登入才生效）；`caffeinate` 參數收斂為 `-i`（只防系統閒置睡眠，對齊 Windows `SYSTEM_REQUIRED` 不防螢幕睡眠）
- [x] Dock 圖示（3b；形狀與光澤於 3b 追加修正）：選單列項目仍用 `.ico` 的方形徽章（status item 原樣畫圖）；Dock／Cmd+Tab／About 改用依 macOS Big Sur 圖示格線產生的 `host/desktop/talyx-macos.png`——1024 畫布、824 的圓角磚置中、圓角為磚寬的 22.5%、磚下帶系統式陰影，再加上 macOS 圖示的玻璃光澤（頂部柔光、頂端亮帶、磚上方橢圓高光、下半部漸暗、上緣 2 px 反光，以及下緣的向上柔光、磚下方橢圓回光與 2 px 反光，磚的底部也像玻璃一樣受光），由 `scripts/build_app_icon.py` 從 `.github/assets/logo.png` 產生（重跑即可更新；階段 6 的 `AppIcon.icns` 直接由同一張 PNG 出）。`app.py` 的 `_app_icon()` 直接交這張 PNG 給 pywebview（`cocoa.APP_ICON`）；`.ico` 轉方形 PNG 只在缺檔時當備援（`DOCK_ICON_SIZE`）。之前把 `.ico` 直接轉 PNG，Dock 顯示成正方形、與其他 App 不一致
- [ ] `install.py`：新更新流程的 helper（與階段 6 一起）

**3a 驗收（2026-12-10 實測）：** `python -m host.desktop` 在 macOS 開出視窗，Host（:8000）與 Vite（:5173）都起來，WKWebView 載入 UI 後前端已呼叫桌面 JS API（`window_maximized`／`listen_exit`），log 沒有 traceback；`tests/unit/test_desktop_posix.py` 8 個測試通過（host／desktop 單一實例、第二次啟動喚醒、喚醒 socket 清理、`caffeinate` keep-awake、Frame stub、套件在非 win32 可 import）。`pyproject.toml` 的 `pywebview`／`pystray` 改為 `win32 or darwin`，`uv.lock` 帶進 pyobjc 13.1（Cocoa／WebKit／Quartz／Security／UniformTypeIdentifiers）。

**3b／3c 驗收（2026-12-10 實測，`feat/macos-integration`）：** `python -m host.desktop` 開窗時同時建立選單列項目（log「The menu bar item is ready」）、套用原生透明標題列與 WKWebView page zoom（log「Page zoom applied: 1.0」）；把 `layoutScale` 寫成 125 後前端呼叫 `set_zoom`，log 出現「Page zoom set: 1.25」，UI 實際放大。`--start-in-tray` 啟動時 Quartz 視窗列表顯示主視窗 `IsOnscreen = None`（隱藏），第二次啟動 0 秒內以 unix socket 喚醒且視窗變為 onscreen。以程式觸發 `confirmed_exit()`（等同托盤按 Quit 後確認）時 5 秒內結束，Host／Vite／Python 全部收掉、沒有殘留程序；`scripts/check_semaphores.py` 在整段測試前後都是 9,892 個可用名字。WKWebView 截圖另行以真實視窗驗證：200×120 CSS px 的面板截成 400×240（Retina）PNG，邊界、漸層與文字都正確，面板外的內容沒有被截進來。單元測試：`tests/unit/test_desktop_posix.py` 15（含 Dock 圖示幾何與 `NSImage` 可讀取）、`test_desktop_launchagent.py` 10、`test_desktop_capture_posix.py` 26，全部通過；`ruff` 乾淨；完整 `pytest tests/unit` 2,789 collected／2,724 passed／65 skipped／0 failed。

**已知限制（3b／3c）：** 選單列項目維持方形彩色徽章（沒有做 stock template 圖示的模板／深色模式自動反白，點擊區就是那塊 18pt 徽章）。從終端機 `Ctrl+C` 不會讓 Cocoa app 結束（主執行緒被 AppKit runloop 佔住，SIGINT 只會被忽略；強制 SIGTERM 會直接結束行程、留下 Vite 子程序）。正式關閉請用托盤 Quit、Cmd+Q 或視窗的關閉鈕（關窗是隱藏，托盤／Dock 圖示可叫回），這條路徑已驗證乾淨。未打包時 Dock 圖示下方與選單列顯示的是 Python 的名稱（圖示本身已是 TALYX 的），`Info.plist`／`.app` bundle 屬階段 6。自繪標題列沒有做（理由見上）；`frame.py` 的 Cocoa 分支維持 stub。`install.py` 仍是 Windows PowerShell helper，等階段 6 的 macOS 更新流程。

### 階段 4：系統整合（2026-12-11 完成）

- [x] `host/secrets.py`：Keychain——`KeychainSecrets` 以 Security framework 的 generic-password 存取（service `TALYX`、account＝既有的 `Secrets.target()`＝data root hash／module／key，不同 data root 或 key 永不碰撞）；UTF-8、1..2560 bytes、read／write／`write(None)` 刪除；寫入先 update，`errSecItemNotFound` 才 add，add 遇 duplicate 再 update（競爭安全）。darwin 建構時探測一次 Keychain，`Security` 缺失或 OS 拒絕（-25308／-25243／-34018）才 warning＋`MemorySecrets`；之後存取被拒則明確 `ContractError("secret_store_failed")`，不靜默降級。Windows `CredentialSecrets` 逐位元組未改（測試檔 22 個，含真 Keychain 的跨實例 roundtrip；測試後 service `TALYX` 0 筆殘留）
- [x] `host/notifications/`：macOS 原生通知 backend——新檔 `host/notifications/macos.py`（`MacToasts`）用 UserNotifications／pyobjc：`getNotificationSettings` 讀授權、必要時 `requestAuthorization`、`UNMutableNotificationContent`＋`UNNotificationRequest`（無 trigger、silent 可關聲音）、process 級 delegate 把通知 identifier 映射回 `activate` callback（點擊只觸發一次；上限 256 筆）。所有 callback 等待都有 5 秒上限，Host 不會被通知卡住。`Toasts` 在 darwin 轉給 `MacToasts`，Windows 路徑未改；框架缺失或未打包時的拒絕都回 `ContractError("unavailable")`，由 `host/app.py` 既有的 in-app banner fallback 接手（測試檔 21 個，全部注入 fake framework，不碰真的通知服務）
- [x] 代理設定讀寫：`proxyMode／proxyProtocol／proxyHost／proxyPort／proxyUsername` 的讀寫與驗證沿用既有 platform 實作（`tests/unit/platform/test_proxy_policy.py`）；macOS 系統代理仍由 `network.py` 讀 `scutil --proxy`（階段 2）。代理密碼改存 Keychain：實測 `configure_proxy` 寫入後重開 Host，`read_proxy_settings` 的 `passwordConfigured` 仍為 true 且讀回原值，`clearPassword` 後恢復 false
- [x] 開機啟動（3c 完成：LaunchAgent，`desktop_effects.py` 已串接）

**驗收（2026-12-11 實測，`feat/macos-integration`）：**
- **Keychain 跨 process 持久化**：process A 用 `Secrets(<data root>)`（store 實測為 `KeychainSecrets`）寫入代理密碼與 API key（含中文／emoji）→ process B（新 interpreter）讀回相同值 → 清除後兩個 process 都讀到 `None`；`security find-generic-password -s TALYX` 回 not found（0 筆殘留）。
- **代理設定**：真 Host 上 `configure_proxy`（custom、http、127.0.0.1:7890、含密碼）→ **重開一個新的 Host**（同 data root）→ `read_proxy_settings` 仍是 custom／同一 host:port／`passwordConfigured=true`、Keychain 讀回原密碼；`clearPassword` 後再重開為 `None`。系統代理讀取實測回 `{'ProxyOverride': '*.local;169.254/16'}`（本機未設代理，scutil 解析正常）。
- **通知（本機未打包，預期不可用）**：真 Host 的 backend 實測為 `Toasts`／`MacToasts`；`UNUserNotificationCenter` 回報權限已關閉，44 ms 內以 `ContractError("unavailable", "macOS notification permission is turned off for TALYX; allow notifications for TALYX in System Settings > Notifications and try again")` 結束；Host log 出現「System notification unavailable (...); delivered via in-app banner」，banner 實際入列、`toast()` 沒有向外拋。`NSUserNotification`（已棄用）與 AppleScript 都**不用**來假造送達。
- **測試**：`pytest tests/unit -n 4 -m "not timing"` → **2,747 passed／69 skipped／0 failed**；`timing` marker 依規定單獨跑 `pytest tests/unit -m timing` → **20 passed／4 skipped**（`--collect-only` 2,832 tests）。 `ruff check .` 乾淨、`scripts/checks/check_i18n.py --strict` 乾淨（platform：0 shown untranslated、0 missing）、`uv lock --check` 通過、`uv sync` 後環境一致；測試前後 `scripts/check_semaphores.py` 都是 9,892 個可用名字。

**已知限制（階段 4）：** ① 未打包的 `Python.app` 沒有 LaunchServices 身分，macOS 一律拒絕 `UNUserNotificationCenter` 授權（連授權提示都不會出現）——所以 trial 版的系統通知不可用，走 in-app banner；階段 6 的 `.app` 打包後才能真實驗證送達與點擊。② 點擊 callback 需要 process 有 application run loop，Host 是 headless，目前是 best-effort；等桌面殼持有 `.app` 身分後才可能可靠。③ Keychain item 的 ACL 綁定「建立它的 binary」（目前是 `.venv/bin/python`）；換成 `.app` 身分後第一次存取可能跳一次「允許取用鑰匙串」視窗，要完全無提示需要穩定簽章／access group（階段 6）。④ data root 刪除後 Keychain item 不會自動清除（account 含 hash，不會碰撞，但目前沒有清理指令）。⑤ 通知權限若在 Host 啟動時尚未決定且請求被拒，該次會明確報 unavailable；不會在背景重試。⑥ PAC／WPAD 仍只支援 Windows resolver（macOS 回 `network_pac_unsupported`，階段 2 已知）。

### 階段 5：原生引擎（進行中；5-2～5-4 已於 v0.3.5 作廢，5-1 Chart PyneCore 保留）

- [x] PyneCore macOS arm64 客製 wheel：同一組 patch、上游 `cp313-macosx_11_0_arm64` wheel；`scripts/build_chart_engine.py` 已平台化（keep line endings、`identity.json` 以 `platforms` 分組）
- [x] Qlib macOS arm64 wheel 與 macOS 研究環境（階段 5-2，2026-12-11；**已作廢，見下方 2026-12-15 註記**）：`build_qlib_upstream.py` 平台化（Windows 走 `tools/native-build` 的 MSVC；macOS 用 Xcode SDK 的 clang 編 vendored sdist，設 `_PYTHON_HOST_PLATFORM=macosx-11.0-arm64` 與 `-mmacosx-version-min=11.0`——不然 Homebrew 的 Python 會把 wheel 標成建置機的 macOS 版本）；`scripts/build_research_runtime.py --platform macos` 套同一組 patch 出 `pyqlib-0.9.8-1talyx-cp312-cp312-macosx_11_0_arm64.whl`，`identity.json` 改為 `platforms` 分組（`win_amd64`／`macosx_11_0_arm64`），並從同一組釘住版本（去掉 pywin32／pywinpty／win32-setctime）產生 `research-macos.pins.txt`／`research-macos.lock`。macOS 研究環境需要 **macOS 14 以上**：ORE 1.8.16.0 的 cp312 arm64 wheel 標籤是 `macosx_14_0`，而 uv 對 `aarch64-apple-darwin` 預設解析 macOS 13.0，所以解析與安裝時明確指定 `MACOSX_DEPLOYMENT_TARGET=14.0`
- [x] NautilusTrader macOS arm64 runtime（階段 5-4，2026-12-11；**已作廢，見下方 2026-12-15 註記**）：`build/nautilus.py` 平台化（macOS arm64 wheel tag、固定 `tools-macos.json`、Xcode clang 環境、POSIX venv 與 `.so` typing 打包、`platforms` 分組的 build record／identity、平台各自的 lock），以官方 rc8 sdist＋五個既存 patch（`talyx.18` 至 `talyx.21`）重建出與 Windows 同版本的 `2.0.0rc8+talyx.21` 輪
- [x] Deep learning locks（階段 5-3，2026-12-11；**已作廢，見下方 2026-12-15 註記**）：`build_deep_locks.py` 平台化（`--platform macos|windows`、uv 解析 `aarch64-apple-darwin`、暫存 venv 用 `bin/`、PyTorch 索引 wheel 標籤清單、`MACOSX_DEPLOYMENT_TARGET=14.0`），新增 `deep-cpu-macos.in`（`research-macos.pins.txt` ＋ `torch==2.15.0`——macOS 的 PyPI wheel 本身就是 CPU build，沒有 `+cpu` 本地版號，也沒有 CUDA 變體），產生 `deep-cpu-macos.lock`（223 packages、0 行 index、torch 指向 `cp312-macosx_14_0_arm64` wheel）；`deep.identity.json` 改為 `platforms` 分組（`win_amd64` 的 cpu／cuda、`macosx_11_0_arm64` 只有 cpu），由同一支腳本依 `.in` 產生。另外修掉會擋住神經網路的原因：lightgbm 4.6.0 與 xgboost 3.4.1 的 macOS wheel 只找 Homebrew 的 `libomp`，沒有 Homebrew 時 `import qlib.contrib.model` 直接失敗；新增 `scripts/build_openmp_wheels.py`，把 scikit-learn wheel 內附的 LLVM OpenMP runtime（`libomp.dylib`）放進這兩顆 wheel 的根目錄並補 `@loader_path/../..` rpath、ad-hoc 重簽，以 `1talyx` build tag 重新打包（版本不變，因此 `research-macos.pins.txt` 只是把兩行改成 local URL），`research-macos.lock` 只變動這兩個條目。
> **2026-12-15 併入 v0.3.5：** Quant 已改為單一 Python 3.13 `.venv`（`pyproject.toml`／`uv.lock`），以上階段 5-2～5-4 的 Qlib／Nautilus／deep 獨立 runtime、`modules/quant/runtime` 建置樹與 `scripts/build_research_runtime.py`／`scripts/build_openmp_wheels.py` 均已移除／作廢；純 Python 的 signal／strategy engine 直接跑在統一的 `.venv`。Chart PyneCore、桌面殼、SDK、Keychain／通知／更新、`.app`／DMG 與 CI 仍保留。lightgbm／xgboost／catboost／skfolio 的 macOS arm64 wheel（含是否仍依賴 Homebrew `libomp`）改列 **Phase B** 於 M3 實機驗證（`import lightgbm, xgboost, catboost, skfolio`），本文件不宣稱通過。

- [ ] MT5 功能旗標
- [x] Chart 警示音（macOS 走系統 `afplay`，Windows 維持 `winmm`；`afplay` 不可用時明確靜音）
- [x] 價格軸「＋」在 WKWebView 的閃爍修正：按鈕掛在靜止游標下方時，WebKit 會重新 hit-test，canvas 的 `mouseleave`（Lightweight Charts 清除 crosshair）比 `pointerleave` 更早到，binding 誤判「游標離開圖表」→ 清 `pricePointer` → 卸載 → 又命中 canvas，形成約 200 ms 的固定頻率掛載／卸載循環（Chromium 不重算 hover，故只在桌面殼出現）。改在 `.chart-canvas` 的 **capture 階段**用 `pointerout`／`pointerover` 維護 `pointerInside`（一定早於 LWC 的 bubble handler），游標移到「＋」上不再算離開圖表；離開按鈕由 `PricePlus` 自己的 `onMouseLeave` 清 pointer。以真實 WKWebView ＋ Quartz 注入的滑鼠事件驗證：靜止停留 6 秒 add 1／remove 0，±1 px 抖動不卸載，移開正常消失（`tests/unit/chart` 223 passed，前端 chart 268 passed）

**驗收（階段 5-2，2026-12-11 實測；歷史紀錄，2026-12-15 併入 v0.3.5 後此獨立研究環境已作廢）：** `research-macos.lock` 從 pins 解析成功（214 packages，`uv` 全程沒有版本衝突），以它裝出的 Python 3.12 環境裡 `import qlib` 為 0.9.8、`qlib.data._libs.rolling`／`expanding` 兩個原生 extension 可載入（`OpsList` 50 個 operator）；`tests/unit/test_quant_factor_formula.py` 的 `test_every_qlib_operator_is_offered` 不再 skip 並通過，`tests/unit/test_quant_factor_names.py` 的「失敗時不洩漏路徑」也通過（新增 `backend/redaction.py`，同時處理 Windows 與 POSIX 絕對路徑）；`tests/native/test_quant_factor_work.py`＋`test_quant_factor_names_run.py` 以 macOS 研究環境跑 **23 passed**。執行期改由 `native_environment.runtime_lock()` 依平台選鎖（darwin 用 `*-macos.lock`，Windows 維持原檔名），尚未重建的 runtime（strategy、deep）在 macOS 明確回 unavailable。

**已知限制（階段 5-2；歷史，已作廢）：** ① macOS 研究環境的下限是 macOS 14（ORE wheel 標籤所致），比應用程式其他部分高。② 策略回測的 Nautilus runtime 已於階段 5-4 重建（`strategy-macos.lock`）。③ Qlib 的 macOS wheel 只做 arm64、目標 macOS 11；Intel Mac 沒有 wheel。④ MT5 仍是 win32-only。

**驗收（階段 5-3，2026-12-11 實測；歷史紀錄，2026-12-15 併入 v0.3.5 後此獨立深度學習環境已作廢）：** `deep-cpu-macos.in`（`research-macos.pins.txt` ＋ `torch==2.15.0`）解析成功，`deep-cpu-macos.lock` 有 **223 packages**、0 行 index、torch 條目指向 PyPI 的 `cp312-macosx_14_0_arm64` wheel，`uv pip check` 回報 223 個套件全部相容；以它裝出的 Python 3.12 環境裡 `import torch` 為 **2.15.0**（`torch.backends.mps.is_available()` 為 True）、`import qlib` 為 0.9.8、`qlib.contrib.model` 的 `LGBModel`／`XGBModel` 可載入——這一步在原本的 macOS 研究環境會失敗（lightgbm／xgboost 只找 Homebrew 的 `libomp`），現由 republished wheel 把 `libomp.dylib` 帶進 `site-packages`、以 `@loader_path/../..` rpath 指向它。`tests/native/test_quant_model_deep.py`（40 個）＋`test_model_gats_days.py`（1 個）以 macOS deep 環境跑 **41 passed**：每個序列／交叉網路都在 CPU 上訓練與預測、QLib 原生 fit 網路（ADD／ADARNN／TRA／TCTS／HIST）、importance 與 epoch 曲線、resume、概念表都可跑；研究環境的 `tests/native/test_quant_factor_work.py`＋`test_quant_factor_names_run.py` 仍 **23 passed**。單元測試 `tests/unit/test_quant_model_deep_host.py` 的 deep lock 不變量（原本在 macOS skip）現在會跑，`pytest tests/unit -n 4 -m "not timing"` 為 **2,740 passed／60 skipped／5 failed**，5 個失敗全部是沙箱限制（`test_sdk_jobs_posix` 4 個需要 `ps`、Keychain 1 個需要系統鑰匙串權限），與本次改動無關；`ruff`、`scripts/checks/check_i18n.py --strict` 乾淨。

**已知限制（階段 5-3；歷史，已作廢）：** ① macOS 只有 CPU 變體（沒有 CUDA；這個 torch wheel 的 MPS backend 可用，但 Quant 的 `device` 選項目前只有 CPU／CUDA，還沒接 MPS）。② 深度學習環境約 1.9 GB（研究環境約 1.3 GB ＋ torch 及其相依）。③ `libomp.dylib` 隨 lightgbm／xgboost 的 republished wheel 發佈，授權是 Apache-2.0 WITH LLVM-exception（`licenses/llvm-openmp-LICENSE.txt`）。

**驗收（階段 5-4，2026-12-11 實測；歷史紀錄，2026-12-15 併入 v0.3.5 後此 Nautilus runtime 已作廢）：** `build/nautilus.py` 已平台化，macOS 以 `build/tools-macos.json` 的固定工具鏈編譯：Rust 1.99.1（aarch64-apple-darwin 的 rustc／cargo／rust-std）、CMake 3.31.9（macOS universal）、maturin 1.15.0（universal2 wheel），編譯器是 Xcode 27.2 的 clang，`MACOSX_DEPLOYMENT_TARGET=11.0`（上游 arm64 wheel 的 tag）。工具與下載檔都以 SHA-256 驗證；macOS 保護 `.app` 目錄（App Management）會讓解出的 CMake 無法加執行權限，因此 CMake 解壓時把 `CMake.app` 改名為 `CMake-bundle`。來源是官方 rc8 sdist（`b5a1caff…`）＋tag overlay（`cc38922d…`）＋五個既存 patch（talyx.18 official-base／cash-fees、talyx.20 stock-conditions／reference-prices、talyx.21 stock-short-scale），準備出的樹 4,201 檔、tree digest `a70059ef…`（與 Windows 記錄的 4,201 個來源檔一致）；8 核 release 編譯 13 分 47 秒，產出 `nautilus_trader-2.0.0rc8+talyx.21-cp313-cp313-macosx_11_0_arm64.whl`（81,575,035 B、SHA-256 `b9840c5f…`），原生 `_libnautilus.cpython-313-darwin.so`（`3217c204…`），含 40 個由同一份 inventory 產生的 `.pyi`、dYdX 已移除。`publish --lock strategy` 把 macOS 輪與完整 patch 鏈寫入 `patches/nautilus-trader-2.0.0rc8+talyx.21-build.json` 的 `platforms.macosx_11_0_arm64`（Windows 舊記錄原封不動搬進 `platforms.win_amd64`），`sources.json` 仍只有一份版本來源；`strategy-macos.in`／`strategy-macos.lock`（9 packages，`uv pip compile --python-platform aarch64-apple-darwin`、`MACOSX_DEPLOYMENT_TARGET=12.0`）指向新輪，`strategy.identity.json` 改成 `platforms` 分組並記錄兩平台的輪、原生檔與驗收狀態。實測：scratch 環境可 `import nautilus_trader`（2.0.0rc8+talyx.21），現金帳戶費用拒絕情境回 `OrderDenied`；`TALYX_NATIVE_SMOKE=1 pytest tests/native` 的 15 個策略相關檔 **184 passed／0 failed／0 skipped**（194.6 秒），涵蓋費用回歸、股票執行與 A 股／港股／美股交易時段、參考價觸發、價格步進、指數現金、presets、帳戶、報告、sweep 與 library data。原生測試的 `PYTHONPATH` 分隔字元由硬編 `;` 改為 `os.pathsep`，macOS 的 `uv` managed Python（3.13.13）安裝在 checkout 內（`UV_PYTHON_INSTALL_DIR`）。單元測試：`pytest tests/unit -n 4 -m 'not timing'` 為 2,747 passed／63 skipped（5 個 Keychain／POSIX process-tree 測試在受限的代理環境需要 host 權限，單獨以完整權限重跑 31 passed），`-m timing` 為 20 passed／4 skipped；`ruff check .`、`scripts/checks/check_i18n.py --strict`、`uv lock --check` 全部乾淨，測試前後 `scripts/check_semaphores.py` 同為 9,892 個可用名稱。

**已知限制（階段 5-4；歷史，已作廢）：** ① macOS 策略環境需要 macOS 12 以上（pyarrow 25.0.1 的 arm64 輪是 `macosx_12_0`；Nautilus 輪本身是 11.0）。② 建置機需要 Xcode Command Line Tools（clang；沒有固定編譯器 archive）與約 4 GB 的 Cargo target／快取，首次 `cargo fetch` 需網路。③ 產出的 `.so` 沒有簽章／公證，屬階段 6。④ Intel Mac 沒有輪；MT5 仍只在 Windows。⑤ 既有的 `strategy.identity.json` 是單一平台格式，`installer/build.py` 已改讀 `platforms.win_amd64`；其他仍假設 flat 格式的舊工具需同步。

### 階段 6：打包與發佈（2026-12-11 完成）

- [x] `.app` bundle：新增 `installer/macos.py`（`installer/build.py` 在 darwin 時轉交），用與 Windows 相同的 `git archive`、`uv sync --locked`、前端編譯，組成 `TALYX.app`（原本另需 Nautilus 附件驗 SHA-256，2026-12-15 併入 v0.3.5 後已移除）：
  - 自帶 Python：managed CPython 3.13.13 嵌在 `Contents/MacOS/python`，stdlib／擴充／site-packages 在 `Contents/lib/python3.13`；程式、`web/dist`、`pyproject.toml`、`uv.lock` 在 `Contents/Resources`。目標 Mac 不需要 Python 或 Node。
  - 啟動器是 `Contents/MacOS/TALYX`（C 編譯，Mach-O）：從自己的路徑找同層的 `python` 與 `Resources/launch.py` 後 exec。macOS 由「`Contents/MacOS` 裡的執行檔」解析 `NSBundle.mainBundle`，這正是 App 身分（Dock、LaunchServices、通知）的來源；venv 的 symlink 會解析到 runtime 目錄，所以不用 venv。
  - `Info.plist`：`com.talyx.terminal`、`CFBundleExecutable=TALYX`、macOS 12 下限（pyarrow arm64 輪）、`AppIcon.icns`、`LSUIElement=false`（pywebview 會把 activation policy 設成 regular，托盤只是 accessory）、ATS 允許 loopback。
  - `AppIcon.icns` 由 `host/desktop/talyx-macos.png` 產生十個 iconset 尺寸後用 `iconutil` 打包。
  - venv 的 console scripts（`uv`、`uvx`、`basedpyright-langserver`、`debugpy`…）改寫成 portable shim 放 `Contents/Resources/bin`；不放在 `Contents/MacOS`，因為 macOS 把該目錄每個檔案都當 code，codesign 會要求逐一簽章。`launch.py` 把該目錄放進 PATH，basedpyright 的啟動路徑也支援 PATH 查找。
  - 簽章：先簽所有 Mach-O 與可執行 script（codesign 對 script 會存 xattr 簽章），再簽主執行檔與 bundle；`--identity` 給 ad-hoc（預設）或 Developer ID（含 hardened runtime 與 entitlements：allow-unsigned-executable-memory、disable-library-validation）。`--notarize` 以 `xcrun notarytool submit --wait`＋`stapler` 實作，憑證從 `TALYX_NOTARY_PROFILE` 或 Apple ID／Team／app-specific password 讀取。
  - 產物：`TALYX.app`、`TALYX-Update-macOS-arm64.zip`（給 app 內更新，整包替換才能保持簽章）、`TALYX-Setup-macOS-arm64.dmg`（app＋Applications 連結，拖曳安裝）。
- [x] 打包後驗證 Keychain ACL 與系統通知。Keychain 以 packaged app 身分跨 process 寫入／讀回／刪除（含中文與 emoji），測試後 `security find-generic-password -s TALYX` 0 筆殘留；通知見下方已知限制。
- [x] DMG 打包：`hdiutil create -srcfolder`（UDZO，APFS），內含 `TALYX.app` 與 `Applications` symlink；`hdiutil attach`、複製到 `/Applications`、`codesign --verify --deep --strict`、`open` 啟動都以實機驗收。
- [x] `codesign` + `notarytool` 公證流程已實作並寫入文件；建置機沒有 Apple Developer 身分（`security find-identity -v -p codesigning` 0 個），所以實際只產生 ad-hoc 簽章，公證與 Gatekeeper 放行未執行。
- [x] 更新機制（取代 Inno 更新包）：darwin 的 `host/updates.py` 選 release 的 `TALYX-Update-macOS-arm64.zip`，下載／續傳／SHA-256 與 Windows 相同；`host/desktop/install.py` 寫出 detached `/bin/sh` helper，等 desktop 結束後用 `ditto` 解開、核對 `CFBundleShortVersionString` 與 codesign、把舊 bundle 移到 backup、換上新 bundle（失敗時還原）、寫 `install.json`、再以 `open -n` 開新版本（自訂 data root 會用 `--args --data-root` 帶回）。Windows 的 update package／full installer 分流逐位元組未改。
- [x] `installer/build.py` 平台分派與 `installer/launch.py` 的 macOS 版：bundle 的 data root 預設 `~/Library/Application Support/TALYX/Data`、PATH 加 `Resources/bin` 與 bundled node、Finder 啟動時把 stdout/stderr 導到 `desktop.log`、`--uninstall` 只移除 LaunchAgent；開機啟動的 LaunchAgent 改為啟動 `Contents/MacOS/TALYX`（保留 App 身分），不再直接叫內嵌 Python。

**驗收（階段 6，2026-12-11 實測，`feat/macos-integration`，commit `cd3fc3b0`）：** `PATH="$PWD/.tools/bin:$PATH" .venv/bin/python -B installer/build.py` 從該 commit 完成全量建置（含 `npm ci`、typecheck 與前端 bundle），產出 `TALYX.app`（1,195,115,311 B）、`TALYX-Update-macOS-arm64.zip`（452,175,427 B，SHA-256 `a1f4c2a05989…`）與 `TALYX-Setup-macOS-arm64.dmg`（632,927,635 B，SHA-256 `34cb2f8c5d2d…`）；`codesign --verify --deep --strict` 通過（ad-hoc），`build.json` 記錄 version 0.3.3／commit `cd3fc3b0`／Python 3.13.13。以 LaunchServices 啟動 bundle：`lsappinfo` 顯示 `bundleID=com.talyx.terminal`、Version 0.3.3、`originalExecutablePath=…/Contents/MacOS/TALYX`，視窗為 TALYX、backend `http://127.0.0.1:8751/` 回 200、`desktop.log` 有托盤／原生標題列／page zoom 訊息（`output/evidence/macos-final-launch.log`）。DMG 掛載後複製到 `/Applications` 再啟動，同樣的 bundle 身分、backend 200 與 log 成立（`output/evidence/macos-final-dmg.log`）。Keychain 以 packaged 身分跨 process roundtrip 成功且無殘留。更新 helper 以真實的 `TALYX.app`＋自己的 update zip 實測：`install.json` 為 `{"version": "0.3.3", "installer": "TALYX-Update-macOS-arm64.zip", "code": 0}`，替換後 `codesign` 仍有效，新版本以自訂 data root 重新啟動。單元測試：`pytest tests/unit -n 4 -m "not timing"` 為 **2,754 passed／92 skipped／0 failed**（2,862 collected，xdist `-n 4` 約 5 分鐘；Windows 的 `test_updates.py` 依平台 skip，macOS 的更新／打包測試另計），`-m timing` 單獨跑 **20 passed／4 skipped**；`ruff check .`、`scripts/contracts/generate.py --check`、`scripts/checks/check_i18n.py --strict` 乾淨；`scripts/check_semaphores.py` 前後同為 9,892。

**重建（2026-12-12，含 ad-hoc 更新的 quarantine 修正，commit `4a8b206`）：** 在合入「更新時清除 ad-hoc bundle 的 quarantine」與 README／使用指南的 macOS 安裝說明後，用同一條命令從 HEAD 重建：`TALYX.app` 1,195,117,291 B、`TALYX-Update-macOS-arm64.zip` 452,176,253 B（SHA-256 `dec2e0aa9e84…`）、`TALYX-Setup-macOS-arm64.dmg` 637,275,440 B（SHA-256 `430c96073f25…`）；`build.json` 記錄 version 0.3.3／commit `4a8b206`／Python 3.13.13。`codesign --verify --deep --strict` 通過，bundle 內的 `host/desktop/install.py` 已含 `Signature=adhoc` 的 quarantine 處理。以 `--data-root` 從 `output/installer` 啟動：`lsappinfo` 為 `com.talyx.terminal`、Version 0.3.3、`originalExecutablePath=…/Contents/MacOS/TALYX`，backend 200；DMG 掛載→複製到 `/Applications`→驗簽→啟動同樣成立；再以真實 update zip 走一次 helper 自更新：`install.json` code 0、替換後簽章有效、新版本以自訂 data root 重新啟動且 backend 200（`output/evidence/macos-build-phase6b.log`、`output/evidence/macos-rebuild-phase6b.log`）。此重建取代了階段 6 原本的 `cd3fc3b` 產物（上段雜湊保留為歷史）。

**已知限制（階段 6）：** ① 簽章是 ad-hoc（建置機沒有 Apple Developer 身分），可用於本機啟動但不是散布簽章，也沒有公證；從網路下載的 DMG 在別的 Mac 上會帶 quarantine，第一次開啟需手動放行。② **系統通知未能驗證**：macOS 27.2 的 `usernotificationsd` 對本機 ad-hoc bundle 回 `Entitlement 'com.apple.private.usernotifications.bundle-identifiers' required to request user notifications`，`requestAuthorization` 以 `UNErrorDomain Code=1` 失敗（`output/evidence/macos-final-notifications.log`）；bundle 身分本身正確（`NSBundle.mainBundle` 為 TALYX.app、identifier `com.talyx.terminal`）。要驗證送達與點擊需要 Developer ID／Apple 授權的簽章，目前仍走 in-app banner。③ Keychain item 的 ACL 綁定「建立它的 binary」：同一版 build 的跨 process 存取無提示（已驗收），換版後第一次存取可能跳「允許取用鑰匙串」；要免提示需穩定的 Developer ID 簽章／access group。④ 更新是整包 .app（452 MB），沒有 delta；helper 需要 `/Applications/TALYX.app` 可寫，否則寫入 `install.json` 的錯誤並保留舊版。⑤ DMG 以 `hdiutil` 建立（macOS 27 標示 deprecated 但仍可用；`diskutil image create from` 沒有等價的 `-srcfolder`／`-volname` 相容性，暫不更換）。⑥ 建置機需要完整 Xcode Command Line Tools（clang／iconutil）、hdiutil、Node/npm（2026-12-15 併入 v0.3.5 後不再需要 Nautilus 的 macOS 輪與 source 發布附件）。⑦ Intel Mac 仍無 wheel，MT5 仍只在 Windows。

**發佈到 GitHub（不經 App Store）：** 不需要 Apple Developer 帳號，階段 7 的 macOS job 用預設 ad-hoc 簽章就能上傳 release assets；代價只是使用者第一次開啟要自行放行（macOS 15 起右鍵「打開」的捷徑已移除，得在「系統設定 › 隱私權與安全性」按「仍要開啟」，或先執行 `xattr -dr com.apple.quarantine /Applications/TALYX.app`）。因為 ad-hoc 簽章每次都不同，更新 helper 在解開的 bundle 只帶 ad-hoc 簽章時，換裝前先執行 `xattr -dr com.apple.quarantine`，讓更新後的新版本不必再放行一次；Developer ID 簽章的更新不碰 quarantine，交給 Gatekeeper／公證（`host/desktop/install.py`；2026-12-11 實測：標記在 app 與內部檔案上都會被清除、helper exit 0，`output/evidence/macos-quarantine-strip.log`）。README（含六種語言）的 Quick start 已列出 Windows 與 macOS 的安裝與首次放行步驟。

### 階段 7：CI（2026-12-12 完成，已於 PR #8 實跑；2026-12-15 併入 v0.3.5 後保留多 job 與 `tests-macos.yml`，Nautilus 附件 fetch 移除）

- [x] `.github/workflows/release-installers.yml` 拆成三個 job：`build-windows`（windows-latest）、`build-macos`（macos-15，arm64）與 `publish`（ubuntu-latest，`needs` 兩個建置 job）。兩個建置 job 各自只上傳自己平台的 assets，`publish` 驗證兩邊都在、逐一確認 `state=uploaded` 與 `sha256:` digest，才發布 draft 並對每個 `browser_download_url` 做 Range 下載探測。
- [x] 新增 `macos-15`（arm64）測試 job：`.github/workflows/tests-macos.yml` 在 push 到 `main`、PR 與手動觸發時跑 `uv sync --locked`、`npm ci`、`npm run build`（typecheck＋vite）、`npm test`、`pytest tests/unit -n 4 -m "not timing"`、`ruff check .`、contracts `--check` 與 i18n `--strict`；timing 測試只在手動觸發時跑（共享 runner 的效能預算見下）。
- [x] macOS 發佈 job：`installer/build.py`（managed Python 3.13.13 安裝到 `.cache/uv-python`，與 `installer/macos.py` 的 `UV_PYTHON_INSTALL_DIR` 一致）＋ `codesign`／`notarytool`＋上傳 `TALYX-Setup-macOS-arm64.dmg`、`TALYX-Update-macOS-arm64.zip`（原先另上傳 macOS 的 Nautilus 輪；2026-12-15 併入 v0.3.5 後已移除）。沒有簽章 secrets 時以 ad-hoc 建置並在 log 印 warning；有 secrets 時簽 Developer ID，notary 憑證齊備才加 `--notarize`。
- [x] `scripts/release.py`（僅標準函式庫）：`upload`（串流上傳、逐一驗 digest，draft 內不符就換掉）、`publish`（兩平台 asset 集合必須與預期清單一致、只允許一個 `TALYX-Update-x64-<fingerprint>.exe`，發布後探測公開下載）。**2026-12-15 併入 v0.3.5：** `fetch-attachments`、identity／attachments 與 Nautilus 相關 asset 已移除，asset 集合＝Windows 兩顆（`TALYX-Setup-x64.exe`、更新包）＋macOS DMG／zip，`publish` 不再要求 Nautilus 附件。歷史：原本 `fetch-attachments` 依 `sys.platform` 從 `strategy.identity.json` 選平台，從 release assets 下載 Nautilus 輪與 source 並驗 size／SHA-256（已存在就跳過），並順帶修掉舊 Windows workflow 直接讀 `identity["wheel"]` 的問題（identity 已改成 `platforms.<platform>.wheel`）。
- [x] 首次在 GitHub Actions 實跑（2026-12-12，PR #8）：`tests-macos.yml` 在 PR 上自動觸發並通過（詳見下段）。`release-installers.yml` 仍需在 repo 設定 secrets 後手動 `workflow_dispatch` 驗證簽章／公證／上傳。

**本機驗證（2026-12-12）：** 兩個 workflow 以 PyYAML 驗證語法；`scripts/release.py` 有 9 個單元測試（平台選擇、各平台 asset 清單、release asset 集合、publish 對缺失／多餘 asset 與 digest 的檢查、draft 發布），`ruff check .` 乾淨，`fetch-attachments` 在附件已備妥的 checkout 上實跑（正確跳過下載；此子命令已於 2026-12-15 併入 v0.3.5 後移除）。單元測試序列跑 **2,822 passed／92 skipped**（504.7 s，已合併 0.3.4），`-m timing` **20 passed／4 skipped**；平行 `-n 4` 的兩次各有一個無關的 market／MT5 時序測試 flake（單獨跑都過，序列跑全過）。前端 `npm run build` 通過；`npm test` 需要 Playwright 的 Chromium（workflow 已加安裝步驟），裝好後 700 個測試全過（650＋50）；`contracts --check`、`i18n --strict` 乾淨。GitHub Actions 首次實跑見下段；簽章／公證／上傳需在 repo 設定 secrets 後由 workflow 驗證；本機證據在 `output/evidence/macos-phase7-ci.log`。

**首次 GitHub Actions 實跑（2026-12-12，PR #8）：** 開 PR 後 `tests-macos.yml` 自動觸發。第一次用的 `macos-14` 在 1 秒內被拒絕（`The configuration 'macos-14-arm64-us-default' is not supported`——macOS 14 的 GitHub-hosted image 已下架）；在 fork 上以暫時 workflow 逐一探測標籤（`macos-15-intel` 可取得 runner、`macos-14` 直接拒絕）後，兩個 workflow 的 macOS job 改為 `macos-15`（arm64）。`macos-15` 的 runner 排隊約 12 分鐘後啟動，整輪約 10 分鐘：`uv sync --locked`（含 darwin 解析 fork 與 macOS 客製輪）、`npm ci`、Playwright Chromium、前端 typecheck／build／`npm test`（650 passed／8 skipped ＋ 50 passed）、`pytest tests/unit -n 4 -m "not timing"` **2,822 passed／92 skipped**（324 s）全部通過；只有 timing 測試的效能預算（30,000 根 bar 的 heikin_ashi 投影 ≤ 20 ms）在共享 runner 上以 22 ms 超標，因此 timing 步驟改為只在 `workflow_dispatch` 手動觸發時跑（預算本來就是為安靜的機器訂的）。這次實跑也顯示 CI 的 `-n 4` 沒有本機看到的 market／MT5 平行 flake。第三次 run（`48842936539`，23 分鐘）在 Python 單元測試紅了：上游既有的 `test_a_check_waiting_behind_another_fetch_of_its_data_hears_how_far_that_one_is` 假設第二個 caller 會在 10 ms 內排進 listener，負載中的 runner 上不成立（同一 commit 的前一次 run 這個測試是綠的）；測試改為等 listener 就緒後才放行 fetch 回報，不再依賴睡眠長度。


**需要的 repository secrets（可全部不設，走 ad-hoc）：** `MACOS_CERTIFICATE_P12`（Developer ID Application 憑證的 base64 p12）、`MACOS_CERTIFICATE_PASSWORD`、`MACOS_SIGNING_IDENTITY`（如 `Developer ID Application: Name (TEAMID)`）；公證另加 `TALYX_NOTARY_APPLE_ID`、`TALYX_NOTARY_TEAM_ID`、`TALYX_NOTARY_PASSWORD`（app-specific password）。workflow 會匯入臨時 keychain 並在 job 結束後由 runner 丟棄。

---

## 4. 待決策

1. **CPU 架構（已定）**：只支援 Apple Silicon（arm64）。Chart 的 PyneCore 客製輪只有 arm64；Intel Mac 沒有 Chart 輪（2026-12-15 併入 v0.3.5 後 Quant 已無 Qlib／Nautilus 獨立輪），暫不支援。
2. **最低 macOS 版本（已定）**：app bundle 宣告 macOS 12（pyarrow 25.0.1 的 arm64 輪是 `macosx_12_0`）。**2026-12-15 併入 v0.3.5：** Quant 改為統一 Python 3.13 `.venv`，不再有需要 macOS 14 的獨立研究／深度學習環境。
3. **程式碼簽章 / 公證（流程已實作，帳號待決）**：本機預設 ad-hoc 簽章，足以啟動但不可散布；`installer/macos.py --identity "Developer ID Application: …" --notarize` 會用 hardened runtime＋entitlements 簽章並以 `notarytool` 公證，需要 Apple Developer 帳號（$99/年）。沒有簽章的 DMG 使用者需手動放行；系統通知在 macOS 27.2 也還沒辦法用 ad-hoc 驗證（見階段 6 已知限制）。**只發佈 GitHub Releases、不上 App Store 則不需要帳號**：ad-hoc 簽章就能發佈，公證只影響使用者第一次開啟的關卡與 Keychain 的跨版本授權。
4. **MT5 交易源**：macOS 要隱藏，還是保留遠端 Windows 連線？（未定）
5. **Packaging 工具（已定）**：自製 bundle 腳本（`installer/macos.py`），不用 py2app／PyInstaller。managed Python、site-packages、console scripts 與前端都能原樣放進 bundle，動態載入的模組與原生輪不受 freeze 工具影響。
6. **更新機制（已定）**：自製（release 提供整個已簽章 app 的 zip；下載、SHA-256、解開、驗版本／簽章、替換、重開），不用 Sparkle；沒有 delta 更新。
7. **PyneCore 原始碼（2026-12-15 更新）**：v0.3.5 起 Qlib 與 Nautilus 已自 Quant 移除（不再需要 vendored source）；PyneCore 用上游 macOS wheel 重建，客製 patch 在 arm64 的行為已於階段 5-1 以同一組 patch 重建並跑原生測試驗收，後續補丁沿用同一流程。階段 5-2／5-4 的 Qlib／Nautilus 重建紀錄已作廢。
8. **通知方式（部分已定）**：用 pyobjc 的 UserNotifications（`host/notifications/macos.py`），不引入 `terminal-notifier`，也不以 AppleScript 假造送達。bundle 已有 LaunchServices 身分（階段 6），但 macOS 27.2 對 ad-hoc 簽章要求 `com.apple.private.usernotifications.bundle-identifiers` entitlement；實際送達與點擊要等 Developer ID／Apple 授權的簽章再驗。
9. **文件語言**：本文件目前為繁體中文；若要貢獻回上游，需另出英文版。

---

## 5. 本機環境（開發機）

| 工具 | 狀態 |
| --- | --- |
| macOS | Apple Silicon（`arm64`）；`sw_vers` 27.2.1 |
| Xcode | 已安裝（Xcode 27.2，Build 27B52，`/Applications/Xcode.app`） |
| Python | `python3` 3.13.5（Anaconda）＋ Homebrew 3.13.2（`.venv` 用） |
| Node / npm | 23.10.0 / 11.19.0（官方測 LTS 24） |
| Homebrew | 已安裝（7.0.19） |
| uv | **已安裝**：工作區本地 `.tools/bin/uv` 0.13.13（aarch64），不進系統 PATH |
| `.venv` | 已建立（uv sync，Python 3.13.2，210 packages resolved；含 macOS arm64 的客製 `pynesys-pynecore` wheel） |
| `web/node_modules` | 已安裝（`npm ci`，Node 23.10.0） |
| ripgrep | 已安裝（`rg` 14.1.1，`/opt/homebrew/bin/rg`；舊版記載為未安裝） |
| PyPI | 預設線路 5–90 KB/s（很慢，13 秒只抓到 <1 MB）；**阿里雲 mirror 約 300 KB/s 可用**，`UV_DEFAULT_INDEX=https://mirrors.aliyun.com/pypi/simple/` |
| 驗證產物 | `output/evidence/talyx-macos-home.png`（UI 截圖）；`output/trial/dev`（測試用 data-dir）；`output/installer/TALYX.app`、`TALYX-Update-macOS-arm64.zip`、`TALYX-Setup-macOS-arm64.dmg`（2026-12-12 重建）與 `output/evidence/macos-final-*.log`、`macos-quarantine-strip.log`、`macos-rebuild-phase6b.log`、`macos-phase7-ci.log` |

---

## 6. 建議的第一步

階段 0–6 已在 macOS 驗證通過：darwin environment、`.venv`、後端與前端、SDK 的檔案／程序／回收筒／網路路徑、Cocoa 桌面殼、Keychain 與 macOS 通知 backend、Chart 的 PyneCore，以及自帶 Python 的 `TALYX.app`、DMG 與 app 內更新。**2026-12-15 併入 v0.3.5：** Quant 已改為單一 Python 3.13 `.venv`，原 Qlib／研究環境／深度學習／Nautilus 獨立 runtime 已移除；Chart PyneCore、桌面殼、SDK、Keychain／通知／更新、`.app`／DMG 與 CI 仍保留。剩下的主要是 MT5 功能旗標、Apple Developer 帳號下的簽章／公證與系統通知驗證（階段 7 的 CI 已完成）。

下一步建議的順序：

1. **整合驗收（`feat/macos-integration`）**：`feat/macos-chart`（階段 5-1）＋`feat/macos-sdk`（階段 2）＋`fix/macos-pine-soft-kill` 合併後，`pyproject.toml`／`uv.lock` 依平台選 PyneCore wheel，Chart 223 個測試與 SDK 測試在同一棵樹上一起綠，`uv sync` 之後的環境也可重現。
2. **階段 3：桌面外殼（已完成）**——原本 `host/desktop` 連 import 都會失敗（pyproject markers、模組層 `ctypes.windll`、`winreg`）。已換成 pywebview 的 Cocoa 後端：Cocoa 視窗與原生標題列（traffic lights，不自繪）、選單列托盤、單一實例喚醒、`takeSnapshot` 截圖、LaunchAgent 開機啟動；這是階段 4（Keychain、原生通知）與階段 6（打包）的前提。
3. **測試環境噪音**：測試前把 `.tools/bin` 放進 PATH（`uv` 測試）；desktop settings／lifecycle 的 win32-only 測試在階段 3 已用 `skipif` gate。`timing` marker 的測試要單獨跑（並行時會因負載超過 20 ms 預算）。
4. 階段 4（Keychain、原生通知 backend、代理設定讀寫）、階段 5-1（Chart PyneCore）與階段 6（`.app`／DMG／更新 zip、簽章與公證流程、macOS 更新機制）都已完成；階段 5-2～5-4 的 Quant 獨立 runtime 已於 2026-12-15 併入 v0.3.5 時作廢（Quant 改為單一 Python 3.13 `.venv`）。剩下 MT5 功能旗標（階段 5 最後一項）、以 Developer ID 簽章／公證並驗證系統通知（需要 Apple Developer 帳號）；階段 7 的 CI（macOS job、build＋sign＋notarize＋上傳）已完成。

### 6.1 用檢索工具查這個專案

Agent 的 `search_knowledge` / `outline_knowledge` / `read_knowledge`（docsq）可以直接檢索本 repo 的 `.md` 與程式碼：先定位 `path:line`，再只讀那一節。移植期間用它查 `docs/`、`host/`、`modules/`，比把整個檔案貼進對話省很多上下文。開發機需把 `DOCSQ_SRC` 指向 docsq repo，細節見 `docs/design/docsq-retrieval.md`。
