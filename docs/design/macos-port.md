# macOS 移植計畫

> 狀態：草稿（尚未開始實作）
> 分支：`feat/macos-support`，基底為 `feat/round-3-market-chart` @ `78ea08c`
> 目標：讓 TalyxTerminal 在 macOS（Apple Silicon）上以同等功能執行，並能打包成可安裝的 `.app` / DMG。

TalyxTerminal 目前只支援 Windows x64。本文盤點 Windows 綁定、列出移植風險，並把工作切成可獨立驗收的階段。每個階段都能單獨合併，不必等整個移植完成。

---

## 1. 現況盤點

專案是「Python 後端 + React 前端 + pywebview 桌面殼」。前端（web/、modules/*/frontend）本身與平台無關，主要綁定在桌面殼、SDK 的系統呼叫與原生引擎。

### 1.1 桌面殼（host/desktop）

| 檔案 | 行數 | Windows 綁定 | macOS 替代方案 |
| --- | --- | --- | --- |
| `frame.py` | 247 | 全部是 Win32：`user32`、`WM_NCCALCSIZE`、`SetWindowLongPtrW`、DPI | 以 Cocoa（pyobjc）重寫，或改用 pywebview 原生標題列 |
| `app.py` | 555 | `ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID`（:541）、kernel32 Mutex（:545）、`gui="edgechromium"`（:573）、`CREATE_NO_WINDOW`（:267）、`os.startfile`（:155）、`uxtheme`（:65）、CoreWebView2（:108, :376） | `gui="cocoa"`、`open`/NSWorkspace、移除 Win32 呼叫 |
| `instance.py` | 211 | kernel32 Mutex / Event / WaitForSingleObject | `fcntl.flock` 檔案鎖或 `NSDistributedLock` |
| `settings.py` | 97 | `winreg` Run key（開機啟動） | `~/Library/LaunchAgents/*.plist` |
| `dpi.py` | 35 | 已有 `sys.platform != "win32"` 早退 | 多半不需修改 |
| `capture.py` | 172 | `user32`、CoreWebView2 | macOS 螢幕擷取 API |
| `install.py` | 88 | `CREATE_NO_WINDOW`、執行 `.exe` 安裝器 | 新的更新機制（見階段 6） |
| `login.py` | 48 | 登入項目 | LaunchAgent |

### 1.2 SDK（sdk/talyx_sdk）

| 檔案 | Windows 綁定 | 說明 |
| --- | --- | --- |
| `jobs.py` | Job Object、`NtResumeProcess`、`CREATE_NEW_PROCESS_GROUP` | 需要 process group + `killpg` + `SIGSTOP/SIGCONT` |
| `atomic.py` | `msvcrt`、`CreateFileW`、`SetFileInformationByHandle` | 已有 POSIX 分支，需確認 macOS 走對路徑 |
| `process.py` | `WindowsProactorEventLoopPolicy` | macOS 不需設定事件迴圈 |
| `uv.py` | `kernel32.OpenProcess/GetExitCodeProcess`、`Scripts/python.exe` | 已有部分 `os.name` 判斷 |
| `rest_queue.py` | `kernel32.OpenProcess` | 同上 |
| `network.py` | `winreg` 讀代理設定 | `SystemConfiguration` |
| `network_changes.py` | `iphlpapi.dll` | `SCNetworkReachability` |
| `recycle.py` | 檔案註解指向 Windows IFileOperation | 已有非 Windows 分支，需確認是 macOS Trash |
| `proxy_windows.py` | `winhttp` | 僅 Windows，macOS 不需載入 |

### 1.3 Host 系統整合

| 檔案 | 現況 | macOS 做法 |
| --- | --- | --- |
| `host/secrets.py` | Windows Credential Manager；其他平台使用 `MemorySecrets`（**重啟即遺失**） | macOS Keychain（`Security` framework 或 `keyring`） |
| `host/notifications.py` | `windows_toasts`（:166） | UserNotifications（pyobjc）或 `terminal-notifier` |
| `host/__main__.py` | Proactor event loop policy（:46） | 不需設定 |

### 1.4 原生引擎與平台限定模組

| 項目 | 位置 | 問題 |
| --- | --- | --- |
| PyneCore（Chart 的 Pine 引擎） | `modules/chart/backend/engine_materials/pynesys_pynecore-6.10.7-8talyx-cp313-cp313-win_amd64.whl` | 客製版只有 win_amd64，需重建 macOS arm64 wheel |
| Qlib（Quant） | `modules/quant/runtime/wheels/pyqlib-0.9.8-1talyx-cp312-cp312-win_amd64.whl` | 客製版 win_amd64，且為 cp312（與 Python 3.13 不相容） |
| NautilusTrader | `modules/quant/runtime/wheels/`（release 附件） | 需 macOS wheel |
| MT5 交易源 | `modules/market/backend/sources/mt5_worker.py` | MetaTrader 5 只有 Windows，macOS 應以功能旗標隱藏 |
| futu-api | `pyproject.toml` | 需確認是否有 macOS wheel |

### 1.5 建置與打包

| 項目 | 現況 | macOS |
| --- | --- | --- |
| `installer/setup.iss` | Inno Setup | `.app` bundle + DMG |
| `installer/build.py` | 下載 Inno Setup、WebView2、win_amd64 uv | 改為 `py2app`/`PyInstaller` 或自製 bundle 腳本 |
| `installer/launch.py` | `LOCALAPPDATA`、`pythonw.exe`、`node.exe`、`.venv/Scripts` | macOS 啟動器 |
| `docs/development.md` | 全部是 PowerShell 指令 | 增加 macOS（zsh）章節 |
| CI | 無 GitHub Actions | 建議加 `macos-14` runner |

總計約 25 個 Python 檔、223 行直接呼叫 Win32 API。

---

## 2. 主要風險

1. **原生 wheel 能否重建（最高風險）。** PyneCore 與 Qlib 是客製版（`8talyx` / `1talyx`），只有 Windows 二進位。需要可建置的原始碼與 macOS 編譯環境；NautilusTrader 也需要 macOS wheel。
2. **桌面殼不是「換一行」而是重寫。** `frame.py` 是完整的 Win32 無邊框視窗實作，macOS 需要 Cocoa 版本。
3. **pywebview / pystray 在 macOS 的執行緒模型。** pystray 在 macOS 必須跑在主執行緒，而 pywebview 的 `start()` 也會佔用主執行緒，需要重新設計。
4. **憑證儲存。** 目前非 Windows 平台是記憶體儲存，API key 重啟就消失；Keychain 是移植的必要條件。
5. **更新機制。** 現有更新流程依賴 Inno Setup 安裝器，macOS 需重新設計（或改用 Sparkle）。
6. **測試覆蓋。** `tests/platform/` 需要可在 macOS 上跑；目前沒有 CI 把關。

---

## 3. 分階段工作

### 階段 0：環境與依賴

- [ ] `pyproject.toml`：`[tool.uv] environments` 加入 `sys_platform == 'darwin' and python_version == '3.13'`
- [ ] 平台 markers：`pywebview`/`pystray`/`Pillow` 改為 `win32 or darwin`；`windows-toasts` 保持 win32
- [ ] 新增 darwin 依賴：`pyobjc-framework-Cocoa`、`-WebKit`、`-Security`、`-UserNotifications`、`-SystemConfiguration`
- [ ] `pynesys-pynecore` 改為依平台選擇 wheel
- [ ] `uv lock` + `uv sync` 在 macOS 成功
- [ ] `docs/development.md` 增加 macOS 章節

**驗收：** `uv sync` 完成，`python -c "import host"` 不因平台錯誤而失敗。

### 階段 1：後端先跑起來（最高價值）

目標是**不碰桌面殼**，用瀏覽器驗證核心功能。

- [ ] `python -m host` 在 macOS 啟動
- [ ] `npm --prefix web ci && npm --prefix web run dev`
- [ ] 瀏覽器開啟 UI，確認 Market / Chart / Agent 基本流程
- [ ] `pytest tests -n 4 -m "not timing"` 跑得起來，並記錄失敗清單
- [ ] `scripts/dev_host.py` 可用

**驗收：** 能用瀏覽器操作一個 workspace，且測試失敗清單已分類（平台相關 / 真 bug）。

> 這階段決定「核心邏輯是否真的跨平台」，風險最低、資訊量最大，建議先做。

### 階段 2：SDK 可攜性

- [ ] `atomic.py`：確認 macOS 走 POSIX 分支，補測試
- [ ] `jobs.py`：以 process group 取代 Job Object（`setpgid`、`killpg`、`SIGSTOP/SIGCONT`）
- [ ] `process.py`：移除 macOS 不必要的事件迴圈設定
- [ ] `uv.py`、`rest_queue.py`：以 `os.kill(pid, 0)` / `waitpid` 取代 OpenProcess
- [ ] `recycle.py`：macOS 移到 Trash
- [ ] `network.py`、`network_changes.py`：SystemConfiguration
- [ ] 每個項目補一個 macOS 單元測試

**驗收：** `pytest tests/unit` 在 macOS 全綠（或只剩已知的平台限定測試）。

### 階段 3：桌面外殼

- [ ] `frame.py`：Cocoa 版視窗（標題列、縮放、DPI）
- [ ] `instance.py`：檔案鎖單一實例
- [ ] `app.py`：`gui="cocoa"`、托盤與 webview 的主執行緒安排、移除 Win32 呼叫
- [ ] `capture.py`：螢幕擷取
- [ ] `dpi.py`：確認早退行為
- [ ] `login.py`、`settings.py`：LaunchAgent

**驗收：** `python -m host.desktop` 能開出視窗、關閉乾淨、第二次啟動會喚醒既有實例。

### 階段 4：系統整合

- [ ] `host/secrets.py`：Keychain（含讀寫刪除與測試）
- [ ] `host/notifications.py`：原生通知
- [ ] 代理設定讀寫
- [ ] 開機啟動

**驗收：** API key 重啟後仍存在；通知能送達。

### 階段 5：原生引擎

- [ ] PyneCore macOS arm64 wheel
- [ ] Qlib macOS wheel（並處理 cp312/cp313 差異）
- [ ] NautilusTrader macOS runtime
- [ ] MT5 功能旗標

**驗收：** Chart 指標與 Quant 回測在 macOS 可執行。

### 階段 6：打包與發佈

- [ ] 建立 `.app` bundle（含啟動器與資源）
- [ ] DMG 打包
- [ ] `codesign` + `notarytool` 公證（需 Apple Developer 帳號）
- [ ] 更新機制（取代 Inno 更新包）

**驗收：** 全新 Mac 可從 DMG 安裝並啟動。

### 階段 7：CI

- [ ] GitHub Actions `macos-14`（arm64）：pytest、web build、web test
- [ ] 與 Windows job 並行

---

## 4. 待決策

1. **CPU 架構**：只支援 Apple Silicon，還是也要 Intel？（arm64-only 可少一半原生建置）
2. **最低 macOS 版本**：影響 pyobjc 與 WebKit API 選擇。
3. **程式碼簽章 / 公證**：需要 Apple Developer 帳號（$99/年）；不簽章使用者需手動放行。
4. **MT5 交易源**：macOS 要隱藏，還是保留遠端 Windows 連線？
5. **PyneCore / Qlib 原始碼**：是否可取得？這決定移植能否完成。
6. **文件語言**：本文件目前為繁體中文；若要貢獻回上游，需另出英文版。

---

## 5. 本機環境（開發機）

| 工具 | 狀態 |
| --- | --- |
| macOS | 已確認為 Apple Silicon（`arm64`） |
| Xcode | 已安裝（`/Applications/Xcode.app`） |
| Python | 3.13.5 |
| Node / npm | 23.10.0 / 11.19.0（官方測 LTS 24） |
| uv | **未安裝**（`brew install uv`） |
| ripgrep | 未安裝（可選，`brew install ripgrep`） |

---

## 6. 建議的第一步

先做階段 0 + 階段 1：改好 `pyproject.toml` 的 macOS markers、建立 `.venv`、把後端與前端在瀏覽器跑起來。這一步不需要碰任何原生引擎或桌面殼，卻能回答「這個專案的核心是否真的跨平台」。

### 6.1 用檢索工具查這個專案

Agent 的 `search_knowledge` / `outline_knowledge` / `read_knowledge`（docsq）可以直接檢索本 repo 的 `.md` 與程式碼：先定位 `path:line`，再只讀那一節。移植期間用它查 `docs/`、`host/`、`modules/`，比把整個檔案貼進對話省很多上下文。開發機需把 `DOCSQ_SRC` 指向 docsq repo，細節見 `docs/design/docsq-retrieval.md`。
