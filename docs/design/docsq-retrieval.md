# docsq 檢索系統：導入與改進評估

> 狀態：Phase 1 完成；已帶進 macOS 開發分支並在 macOS（arm64）驗證
> 分支：`feat/macos-port`，基底 upstream `v0.3.3`（`ce81b0d`）；三個工具與本文件由 `feat/docsq-retrieval` cherry-pick 帶入
> 目的：讓 Agent 具備確定性檢索；macOS 移植期間可以用同一套工具查本專案的文件與程式碼

---

## 1. 為什麼是 docsq

- **確定性**：字面比對，不呼叫模型、不用網路，每條命中都是 `path:line`。
- **先定位、再讀取**：搜尋只回檔案、行號、章節與短摘錄；模型讀「一節」而不是整檔，字元預算由 `caps` 控制。
- **無索引、無 RAG**：不維護向量庫與持久化索引，Markdown 仍是唯一事實來源。這是 docsqq 的設計邊界，不是限制。
- **相依極少**：只用 Python 標準庫；Python 3.9+，Windows / Linux / macOS 都可跑，適合之後的 macOS 移植。
- **比 grep 多出來的**：Markdown 章節邊界（toc / section）、體量與類別清單、字元預算與續讀提示、中文連寫詞的退路（CJK 切分）。

Agent 原本已有 `grep` 與 `read_file`：`grep` 找行、`read_file` 讀行段。檢索補上的是「這一節在哪、該讀哪一節」，搜尋結果可以直接接到 `read_file` 的 offset，不需要一再整檔讀取。

## 2. 設計

### 2.1 套件位置與命名

`modules/agent/backend/retrieval/`

刻意**不**命名為 `knowledge/`：Agent 已有一個 `modules/agent/backend/knowledge.py`（`AgentKnowledge`，負責記憶 undo 與 `/compact` 佇列）。同名目錄會遮蔽該模組，`service.py` 的 `from .knowledge import AgentKnowledge` 會在啟動時 ImportError，整個 Agent 後端起不來。這一點有回歸測試（`test_the_agent_knowledge_module_is_not_shadowed`）。

### 2.2 邊界

- **只讀**：不寫入 workspace，也不寫入使用者綁定的 knowledge 資料夾。
- **掛載沿用 file tools**：`service.files.roots(workspace)` 的 `/workspace/` 與 `/knowledge/<id>/`，路徑在工具進出都是檔案工具認得的形式。
- **bot 範圍**：bot 沒選的 knowledge mount 完全不搜；只選了部分路徑時，只回傳（也只列出）選到的範圍。workspace 則與現行 file tools 一致，不因 bot 的 knowledge 選擇而受限。
- **workspace 語料**：`**/*.md`、`**/*.py`、`**/*.ts`、`**/*.tsx`、`**/*.toml`；knowledge 資料夾只收 `**/*.md`、`**/*.txt`。排除 `.obsidian`、`.trash`、`output`、測試快取、lock 檔與 source map。
- **本機工具與依賴資料夾**：docsq 只剪根層目錄名，巢狀的 `web/node_modules`、`.tools/venv` 會被掃到。Talyx 端多一層 `NOISE` 過濾（`corpus.py` 的 `is_noise`／`_without_noise`），在檔案清單與輸出列兩個地方擋掉這些資料夾；macOS 開發機的 `.tools`、`.cache` 另外寫進 `EXCLUDE`。
- **不處理二進位**：docsqq 只讀文字，PDF/圖片仍由附件工具處理。

### 2.3 三個工具

| 工具 | 用途 |
| --- | --- |
| `search_knowledge` | 在 workspace 或 knowledge 掛載中定位字面命中：`path:line`、章節、短摘錄；可用 `folder` 縮小到某個掛載或子資料夾 |
| `outline_knowledge` | 列出所有掛載（路徑、行數、體量、類別），或一個 Markdown 檔的章節＋行號 |
| `read_knowledge` | 依 Markdown 標題讀一節；截斷時給續讀的 offset |

程式碼或其他非 Markdown 檔案：搜尋命中後用既有的 `read_file`（`offset` 就是命中行號）。檢索不重複實作讀檔。

### 2.4 快取與新鮮度

- 每個 `(資料夾, 語料種類)` 一個 docsq engine，快取在 Agent 行程內（跨對話共用）。
- `SCAN_TTL = 30 秒`：之後下一個請求重建 engine，讓使用者編輯後的內容 30 秒內看得到。
- docsqq 本身對 `all_files` 與每個檔案的解析結果有行程內快取，所以重複搜尋很便宜。

實測（本 repo，1636 個納入檔案）：

| 動作 | 時間 |
| --- | --- |
| 建立 engine＋掃描目錄 | 約 24 ms |
| 第一次 search（需要解析檔案） | 約 520 ms |
| 之後的 search | 約 69 ms |
| toc | < 1 ms |

### 2.5 依賴與啟用方式

- 目前 docsqq **不是**宣告的依賴（pyproject / uv.lock 都沒有）；本機 checkout 是 `../docsq`，版本 3.0.0，未上 PyPI、repo 也沒有 LICENSE。
- 載入順序：已安裝的 `docsq` 優先；否則讀 `DOCSQ_SRC`（指向 docsqq repo 根目錄，載入其 `src`）。
- 兩者都沒有時：`retrieval_tools()` 回傳空清單，工具不存在，Agent 其餘行為完全不變。
- `DOCSQ_SRC` 在模組 import 時讀取一次，所以開發時設定它之後要重啟 Agent 行程。
- macOS 開發機現況：`.venv` 已是完整 uv 環境，`DOCSQ_SRC=../docsq .venv/bin/python -m pytest tests/unit/test_agent_retrieval.py` 可直接跑（14 passed）。

### 2.6 i18n

新增的 7 條使用者可見字串（錯誤訊息）已補進 `modules/agent/locales/zh-CN.json`。docsqq 自己的輸出仍是固定中文（見 §3 第 2 項），目前直接透傳給模型。

## 3. docsqq 需要改進的地方

以下按「對 Talyx 整合的影響」排序，附上實際依據。

| 優先 | 項目 | 現況 | 影響 | 建議 |
| --- | --- | --- | --- | --- |
| P1 | 結構化 API | 整合用的是 `Docsq.cmd_search / cmd_list / cmd_toc / cmd_section`，回傳 CLI 排版好的字串；Talyx 用 regex 解析 `path:line [kind · heading] snippet` 與 `mode=… hits=` | 只要 docsqq 改一行輸出格式，Talyx 的解析就壞，而且只能靠測試發現 | 新增回傳 dataclass／dict 的 `search_hits() / toc() / section()`，CLI 只負責排版；或加 `--json` 模式 |
| P1 | 輸出 i18n | README 自述「輸出語言目前固定中文」；`cap_lines`、`cmd_list` 表頭、section 的續讀／下一節提示都是中文 | Talyx 是 English source＋`t()`；工具輸出會中英混雜，使用者語言是英文時尤其明顯 | 加 `language` 設定或訊息目錄；至少先提供英文 note，或讓主控端可覆寫 |
| P2 | 明確行範圍讀取 | `section <file> --line N` 會從第 N 行一路讀到「下一節或檔尾」，只受 `max_chars` 限制；對沒有 Markdown 章節的程式碼檔等於讀到檔尾為止 | Agent 讀程式碼時改走 `read_file` 的 offset/limit；docsqq 少了一個直接用法 | 加 `--lines A-B` 或 `--limit`，讓行段讀取可預期 |
| P2 | exclude 的 `**` 目錄剪枝 | `excluded()` 對結尾 `/**` 的模式只做「等於 base 或 base/ 前綴」；DEFAULT_EXCLUDE 的 `node_modules/**` 只擋根目錄，`**/node_modules/**` 也剪不到巢狀目錄 | 使用者 workspace 若是 JS 專案（巢狀 node_modules），掃描與命中會被雜訊淹沒；目前只能靠 include 的副檔名降低 | 目錄剪枝改用與檔案相同的 glob 比對（`**` 可跨層），或接受 `**/name/**` 的目錄形式 |
| P2 | engine 重用／失效 API | 沒有 `refresh()` 或 mtime 檢查；Talyx 目前的解法是 TTL 到期就整個重建 engine（重建後第一次搜尋要重新解析檔案） | 大型 workspace 每 30 秒一次的全重建，第一次查詢約 0.5 秒；長駐 Agent 成本可再降 | 提供 `Docsq.refresh()`（重建檔案清單、清掉已變更檔案的解析快取），或 docs 公開「如何安全重用 engine」 |
| P3 | 打包、版本、授權 | docsqq repo 沒有 LICENSE、pyproject 只有 setuptools；也沒發佈到 PyPI | Talyx 目前不能宣告依賴，安裝包也無法保證有 docsqq；發佈前要先確認授權 | 補 LICENSE（與 CITY LIFE 的授權關係）、決定 PyPI 或 vendored 路徑；Talyx 這裡之後再宣告 `docsq>=3,<4` |
| P3 | 程式化 config helper | `DEFAULT_CONFIG` 是 CLI 預設（root="."、include 假設 `docs/`）；以程式呼叫要自己 deepcopy 再覆寫 include／scopes／kinds／weights | 每個消費專案都要重寫同一段設定；容易漏改 scopes 或 kinds | 提供 `config_for(root, include=..., exclude=...)` 之類的 helper |
| P3 | `resolve()` 歧義 | 只給檔名（例如 `engine.py`）時若多個檔案同名，直接報錯並列出候選 | CLI 使用者體驗問題；Talyx 一律用 search 得到的完整相對路徑，不受影響 | 可接受現狀，或提供互動選擇／`--pick` |

其中 P1 兩項建議先在 docsqq repo 做：Talyx 這邊的解析層就會從「靠字串」變成「靠資料」，之後再改 UI 或加功能都安全。

### 3.1 2026-12-09 獨立稽核補充（macOS，docsqq 3.0.0）

| 級別 | 發現 | 狀態 |
| --- | --- | --- |
| P1 | workspace 語料被本機工具汙染：`.tools/venv` 411 檔進 corpus（搜尋前幾筆全是 pip vendor）；巢狀 `web/node_modules` 也掃進來（docsq 只剪根層目錄） | **已修**（Talyx 端 `NOISE` 過濾＋`.tools`/`.cache`/`web/node_modules` 寫進 EXCLUDE；上游目錄剪枝仍待修） |
| P1 | bot 部分選取「先截斷後過濾」：docsq 先取前 N 筆／字元預算，才依選取 drop，導致選取的檔案可能完全不出現（實測 120 檔 vault 只有 1 檔被選時 search 回 no matches、outline 空白） | **未修**（需 docsqq 支援 scope/filter 參數；目前選取範圍小又分散時會漏） |
| P2 | 選取邊界可被 fuzzy `resolve()` 繞過：路徑檢查用「像不像選取」，resolve 後可能指到別處（實測讀到未選取的 `Other/Projects/Mine.md`） | **已修**（`locate()` 對 resolve 後的實際 rel 再驗一次 selection） |
| P2 | 續讀提示工具名錯：docsq 產生 `read <file> offset=`，Agent 的工具叫 `read_file` | **已修**（改寫成 `read_file`） |
| P2 | 與 CLI 文字格式強耦合（HIT/MODE regex、` · ` 分隔、方法名與位置參數） | 未修，等 docsqq 結構化 API（§3 P1） |
| P2 | 輸出固定中文（截斷、無命中、下一節提示） | 未修，等 docsqq i18n（§3 P1） |
| P3 | heading 內含 `]` 會讓 HIT regex 截錯；case-insensitive substring 讓 `port` 命中 `support`；`outline(path)` 無結尾斜線行為不一致；docsq 官方測試在 macOS 2 failed（`/var`→`/private/var` symlink 斷言，runtime 不受影響） | 已知，低優先 |

## 4. 本分支改了什麼（Phase 1）

新增：

- `modules/agent/backend/retrieval/corpus.py`：docsqq 載入（installed／`DOCSQ_SRC`）、語料設定、scan 快取、`virtualize`（把輸出的路徑改寫成檔案工具的虛擬路徑）
- `modules/agent/backend/retrieval/service.py`：掛載、bot 範圍、search／outline／read
- `modules/agent/backend/retrieval/tools.py`：三個 LangChain 工具；docsqq 不存在時回傳空清單
- `modules/agent/backend/retrieval/__init__.py`
- `tests/unit/test_agent_retrieval.py`：14 個測試（含命名遮蔽回歸、無 docsqq 時工具消失、bot 範圍、路徑逃逸、依賴資料夾不進 corpus、fuzzy resolve 不能逃出選取）
- `modules/agent/locales/zh-CN.json`：6 條新字串
- 本文件

修改：

- `modules/agent/backend/engine.py`：把 `retrieval_tools(service, turn)` 接進 shared tools（主 agent 與 general-purpose 子代理都拿得到）

**刻意不做**（留給後續階段）：

- Knowledge 設定頁的 UI（這版沒有前端改動，避開無法在此 checkout 建置前端的風險）
- embedding／語意搜尋（docsqq 的設計邊界是不做 RAG；若真要做，另案評估）
- 打包與 installer、`pyproject.toml` 依賴宣告
- 工具使用次數／檢索品質的觀測

## 5. 驗證

macOS 開發機（`.venv` 由 uv 建立、Homebrew Python 3.13.2）：

```bash
cd <repo>
export DOCSQ_SRC=../docsq   # 或在 .venv 安裝 docsq
.venv/bin/python -m pytest tests/unit/test_agent_retrieval.py -q
# 14 passed
```

- 有 docsqq（DOCSQ_SRC 或已安裝）：14 passed。
- 實測（本 repo，1632 個納入檔案）：建立 engine＋掃描約 22 ms、第一次 search 約 0.5 s、之後的 search 約 50–70 ms、toc < 1 ms。
- 未設 `DOCSQ_SRC` 且未安裝 docsqq：所有 docsqq 測試 skip，非 docsqq 測試通過；`retrieval_tools()` 回傳空清單。
- 完整測試套件（2026-12-09，`pytest tests -n 4 -m "not timing"`）：2653 passed／97 failed／444 skipped；失敗與 docsq 無關（81 個是 Chart 的 PyneCore 未安裝，其餘是 Windows-only 或原生引擎）。

未做的驗證：開 app 實際對話一次、確認三個工具出現在模型的工具清單（需要在 UI 裡設定模型 API key；工具建立本身已由單元測試覆蓋）。

## 6. 後續：與 macOS 移植的關係

- 移植環境已就緒：uv 0.13.13（工作區本地 `.tools/bin`）、`.venv`（Python 3.13.2）、`npm ci` 完成；`DOCSQ_SRC=../docsq` 即可讓 Agent 拿到三個檢索工具。
- 移植期間可以直接請 Agent：「用 search_knowledge 找 host/desktop 的 Win32 呼叫」「outline docs/design/macos-port.md，讀第 3 節」，不必整檔貼進上下文。實測本 repo：搜 `SetWindowLongPtrW` 會在 `host/desktop/frame.py`、`capture.py` 回 path:line，再 `read_knowledge` 讀那一節。
- 目前邊界：docsqq 未宣告為依賴，安裝版 App 不會有工具；bot 部分選取在「命中分散」時會漏（§3.1 P1）；輸出固定中文。
- Phase 2（依賴定案）：docsqq 補 LICENSE／結構化 API／i18n 後，Talyx 宣告依賴或在 installer 內 vendored，並在 `docs/development.md` 寫明 `DOCSQ_SRC` 的設定方式。
- Phase 3（可選）：Knowledge 設定頁顯示「檢索可用性」與索引狀態；語意搜尋需另案，先不動 docsqq 的設計邊界。
