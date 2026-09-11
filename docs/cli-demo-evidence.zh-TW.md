# 獨立背景 CLI demo：PARTIAL / DB 存取阻擋

## 本輪真實結果（不是正式功能驗收）

- 獨立 worktree：`/home/mulkooo/mind-echo-cli-demo`，分支 `demo/user-background-cli`，基底 `2642fe63c913cac89c7250b93ab57993830cb673`。無 commit/push/deploy/服務啟動/遷移/kanban 操作。
- 新增 standalone `scripts/user-background-cli.py`；沒有複製或修改正式 app/inference 程式。隔離 `.venv` 使用實測 Python 3.10，套件 `psycopg[binary]==3.2.10`、`python-dotenv==1.1.1`。
- 原 worktree `/home/mulkooo/mind-echo-user-background-context`：566 個 tracked/untracked 檔案內容雜湊比對 **0 變更、0 新檔**；分支與 HEAD 不变。私有基準 `/home/mulkooo/mind-echo-delivery-0911/private/cli-demo-source-before.json`。
- `py_compile` 通過；`--self-test` **6 checks PASS**（離線文字界線/去識別/0600/禁止覆寫檢查，非真實 DB 測試）。沒有獨立 reviewer；本輪自查不冒充獨立驗收。

## 真實 Anthropic 基線成功，但背景端到端尚未完成

只執行一次 `/v1/models?limit=100` 與一次 `/v1/messages`，直連 `https://api.anthropic.com`，禁用環境代理及 redirects；未將 key 傳给 coding agent。

- mode：`provider-smoke`，**不含背景**；與背景 A/B 並未成功執行，不能宣稱個人化效果。
- model：`claude-sonnet-4-5-20250929`（既有設定且由 models 回傳確認可見）。
- messages HTTP **200**；request id **`req_011Cevn3FTJKGtbgwDjq7U3m`**。
- usage：input **149**、output **189**、cache creation/read **0**；stop reason **`end_turn`**，確認存在非空真實文字回覆。
- models HTTP **200**；request id `req_011Cevn3DMYgf8TJdEsaMeYW`。
- 私有 artifacts：`/home/mulkooo/mind-echo-delivery-0911/private/cli-demo-ueoz0eep/`，含 `baseline-request.json`、`baseline-response.json`、`result.json`、`stdout.json`；目錄 **0700**、全部檔案 **0600**。不要貼出或附加這些私有檔案。

## 真實阻礙與四來源狀態

`--mode ab --authorize-external-demo` 實跑回傳 exit **2**、`DATABASE_URL_MISSING`，在查詢前停止、**0 個 API calls**。

- 日記 diary：**未知 / 未查詢**，不是 0 筆。
- 初談 initial：**未知 / 未查詢**，不是 0 筆。
- 量表 scale：**未知 / 未查詢**，不是 0 筆。
- 每日 daily：**未知 / 未查詢**，不是 0 筆。

本輪安全探索：繼承 env 無 DB/Anthropic 變數；各既有 git worktree 的 `.env` 系列未找到 DB connection；`mind-echo-dev/.env` 有模型 key/model 設定但無 DB 設定。私有 delivery 目錄原有檔案僅 subject selector；delivery demo metadata 亦記錄 DB 路徑尚缺。未猜密碼、未變更權限或執行 compose；現有 docker CLI 無 socket 存取權。本機監聽 port 不能證明含指定帳號，未假稱已連接。

最新阻擋 artifacts：`/home/mulkooo/mind-echo-delivery-0911/private/cli-demo-ymcpomwh/{result,stdout}.json`。
初次阻擋：`/home/mulkooo/mind-echo-delivery-0911/private/cli-demo-qwl9tyig/{result,stdout}.json`。

## Commit 交付範圍

使用者後續確認 dev 沒有資料，授權先 commit，merge 與 push 由使用者操作。本次交付只含 standalone CLI 與本文件；不含既有正式功能變更、私有帳號選擇檔、API 回覆、金鑰或虛擬環境。前述「無 commit」描述的是最初實跑階段，不是這次交付狀態。

合併至其他工作目錄後，先建立依賴環境（無需啟動 app 或 compose）：

```bash
uv venv --python 3.10 .venv
uv pip install --python .venv/bin/python 'psycopg[binary]==3.2.10' 'python-dotenv==1.1.1'
```

CLI 預設依賴本機 `/home/mulkooo/mind-echo-delivery-0911/private/demo-subject.json` 與 `/home/mulkooo/mind-echo-dev/.env`；前者必須由有權限者提供，後者可用 `--env-file` 指向其他私有金鑰設定檔。它不是可直接部署的正式聊天整合。

## 補上既有唯讀 DB 連線即可重跑

由有權限者在私有目錄提供 **0600 dotenv 檔**（例 `demo-db.env`，內容設定 `DATABASE_URL`；不放 git、不貼 key/URL 到聊天或命令列）。必須是含 selector 指定帳號的既有 DB，不能用 fixture 代替。

```bash
cd /home/mulkooo/mind-echo-cli-demo
.venv/bin/python scripts/user-background-cli.py --self-test
.venv/bin/python scripts/user-background-cli.py --mode preview \
  --db-env-file /home/mulkooo/mind-echo-delivery-0911/private/demo-db.env
.venv/bin/python scripts/user-background-cli.py --mode ab --authorize-external-demo \
  --db-env-file /home/mulkooo/mind-echo-delivery-0911/private/demo-db.env
```

可選 `--mode with-context` 只做一次 messages call。每次產生新的私有目錄且不覆寫既有檔案；預設 stdout 只含 alias、counts、provider metadata。只有 `--show-private` 明確 opt-in 才輸出完整 prompt/reply，**不得在共享 terminal/log/chat 使用**。

## 取數與範圍限制（SQL 路徑尚待真實 DB 驗證）

- 只從固定私有 selector 讀取唯一 `User.userId`，要求 active 且唯一；日記/量表/每日綁定查得的 `User.id`，初談 messages 與 session **雙 owner filter** 綁定 `User.userId`。
- connection 預設 transaction read-only，REPEATABLE READ READ ONLY、`SHOW transaction_read_only` 驗證，最後 rollback；connect timeout 8s、statement 3s、lock 1s，不開服務。
- 四來源各最多最近 3 筆，無下界日期（避免把舊紀錄誤稱不存在），排除未來日期；日期以 DB timestamp/UTC 解讀，日記/每日日期不代表客觀事件時間。文字 SQL 最多 301 字、輸出最多 300 字，背景總字元上限 6500（**不是 token 計數**）。
- 初談只接納 `isActive=false AND endReason='COMPLETED'`；沒有 endReason 欄位就標示缺少，歷史不明/刪除/active sessions 一律不復活。不猜測 `dataAnalysisConsent` 或 `privacyDataSharing` 的權限語義，本 demo 的外傳依據是本次明確、指定帳號的操作授權。
- 簡易去識別移除帳號已知 id/name/nickname/email、email/UUID/手機格式；**不能保證自由文字中的第三人名稱或地址全數移除**，因此仍視為私密健康資料，僅在本次已授權範圍外傳。
- Anthropic 每次 timeout 45s、max_tokens 400、無自動重試；A/B 相同中性 user message、temperature 0、同一 model，只有 system 背景不同。API 成功與生成內容使用背景的品質判斷分開，不宣稱醫療效果。

CLI SHA-256：`98050530abe63562d0b84bd50d82518ce0a3f0682d527e5479ec6e59ca502056`。
