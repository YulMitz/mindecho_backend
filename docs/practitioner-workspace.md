# 教師輔導工作台

本次改善以中年教師的日常操作為主：繁體中文、清楚文字導覽、16px 主要文字、44px 主要操作目標、可見鍵盤焦點、滑鼠／鍵盤／觸控皆可開啟的說明。沿用 Vue 3、Vue Router 和原生 CSS，沒有新增執行時套件或資料庫欄位。

## 已接實際資料的功能

- 個別學生查詢（`#/students`）：獨立頁面，導覽列位於「學生總覽」左側。呈現機構內學生代碼、帳號狀態、登入時間；保留搜尋、組合篩選、排序、每頁 10 位分頁及個別自評／量表／日記入口。學生詳情頁的返回連結會回到此處，導覽列也標示此區為目前位置。
- 學生總覽（`#/users`）：呈現全體統計與登入分布，不再在底部放學生名單。點選登入分布長條會前往個別學生查詢，透過 `activity` 查詢參數套用對應篩選。登入頻率不作心理健康或風險判定。
- 每日自評：心理、情緒、睡眠、身體與飲食的單項趨勢。SVG 圖表依容器寬度重新排版、保留 16px 座標文字，以時間間距繪製，保留 0 分、排除非數字、遇到缺值斷線；原始紀錄可供對照。初次載入最近 200 筆，可載入更早紀錄，畫面標示已載入與總筆數。
- 心理量表：可選量表並查看同一量表的趨勢與說明。不同量表不混在一條曲線，不擅自套用標準量表的臨床門檻。
- 日期查詢：開始與結束日期依 Asia/Taipei，送出含 `+08:00` 的完整起迄時間。XLSX 匯出使用已套用日期，包含自評與全部量表，按鈕明示此範圍。
- 日記閱讀：切換到日記頁籤才讀取，每頁 20 篇，日期由新到舊；可展開完整原文。文字透過 Vue 插值顯示，不使用 `v-html`。
- 教師個人資料：讀取自己的姓名、職稱、登入信箱與機構；僅姓名與職稱可更新。信箱、角色、機構及其他人的帳號不可由此端點修改。更新與稽核在同一交易內完成。

## 全體學生統計

學生總覽的「全體學生統計」涵蓋目前教師可見的全部學生（含停用帳號），不受個別學生查詢的搜尋、篩選與分頁影響。個別查詢已移至導覽列獨立入口，不再需要捲動到統計下方。

- 期間：7／30／90 個完整日，可選截至日期，預設截至台北時間昨日。今日尚未結束，不納入；前期為緊接本期之前、天數相同的完整期間。可以選較早日期查詢歷史紀錄。
- 涵蓋率：分開呈現有每日自評、有有效心理量表總分的人數，以及兩者皆無有效分數的人數；分母固定為目前全部可見學生。同一學生跨類別去重。
- 每日自評：五個項目獨立計算。先計算每人的本期平均，再平均所有填答學生，每人等權重；同時提供人數、有效紀錄筆數、中位數及個人平均的最低／最高值。未填答不當成 0 分，真實 0 分保留。
- 每日平均走勢：先平均同日同人的有效紀錄，再平均當日填答學生。圖上每個點提供分數及人數，支援滑鼠、鍵盤與點選；無資料日期斷線。可展開每日數值表。每天填答群體可能不同，因此走勢不表示同一群學生的變化。
- 心理量表：各量表分開，以每人本期最近一次有效數值總分統計；較新的空總分不覆蓋較早有效分數。提供平均、中位數、最低／最高、人數與涵蓋率，支援只顯示有填答量表、名稱或填答人數排序。未重新計分，未套用臨床門檻。
- 同群變化：只取前後兩期均有該項有效分數的學生，計算每人的「本期減前期」，再平均；顯示比較人數。沒有共同學生時為 `null`，不顯示 0。此數字與全體平均之差可能不同。數值升降不自動解讀為改善／惡化。
- 說明浮窗使用 `Teleport` 放到頁面根部、依視窗定位，避免表格捲動區裁切；支援 hover、焦點、點選及 Escape，滑鼠可移到說明上繼續閱讀。

### Aggregate API

`GET /api/admin/cohort-aggregate?days=30&to=2026-10-14`

`days` 只接受 7、30、90，預設 30；`to` 是 `YYYY-MM-DD`，最晚為台北時間昨日，預設昨日。無效參數回 400。機構範圍只來自已驗證身分，忽略客戶端傳入的機構／名單條件，沿用 `/api/admin/users` 的可見範圍。

回傳 `window`（本期、前期日期及時區）、`totalStudents`、`participation`、`daily.dimensions`、`daily.byDay` 與 `scales`。每項統計的 `comparison` 提供配對人數、配對群本期／前期平均與平均差。無資料平均、中位數、範圍與差值為 `null`。無可見學生仍回 200 與空統計，不回 404。

後端在同一個 `RepeatableRead` 交易中讀取可見學生、兩期分數與量表目錄，完成 `READ_COHORT_AGGREGATE` 稽核後才回傳。每種資料批次查詢，不逐一呼叫學生 API；不讀日記／聊天／量表答案，回應不含學生代碼或內部 ID。稽核記錄存取對象，不存分數。回應使用 `Cache-Control: no-store`。不新增套件或資料庫欄位。

## 日記資料邊界

`GET /api/admin/users/:userId/diaries` 接受既有的學生代碼，沿用機構內查找邏輯。跨機構、無機構及不存在的學生皆回傳相同 404。路由需 backoffice 驗證，並寫入 `READ_DIARIES` 稽核；稽核不含日記內容，稽核失敗時不回傳內容。回應帶 `Cache-Control: no-store`。

這是對既有教師閱讀權限的明確擴充：教師現在可讀所屬機構學生的日記原文；聊天逐字稿仍維持 developer-only。

回應的學生身分仍去識別化，但 `contentRedaction: "none"` 明示日記文字尚未處理人名、地名、專有名詞。UI 同樣告知。後續實體辨識與遮蔽應放在服務層的內容轉換階段，並更新 redaction 狀態；不能把身分代碼化宣稱為全文已去辨識化。

查詢參數：`from`、`to`、`page`、`pageSize`（預設 20，最大 50）。回傳 `user`、`records`、`contentRedaction`、`pagination`。

### 404 的判讀與線上版本

- 同機構、存在的學生沒有日記：應回 **200**、`records: []`、`pagination.total: 0`。
- 學生不存在或目前無權存取：回 **404 JSON** `{ message: "User not found" }`，不透露跨機構學生是否存在。
- 回 **404 HTML**，內容是 `Cannot GET /api/admin/users/.../diaries`：表示伺服器未註冊路由，並非沒有日記。前端會提示「此功能的伺服器介面尚未提供，請聯絡系統管理員確認後端版本」。

2026-10-15 UTC 實查：線上日記及教師 profile API 回 `Cannot GET`，同一位可見學生的 daily-questions API 回 200。唯讀檢查正在執行的 `mindecho_backend_prod` 容器，其路由原始碼尚無 diaries、profile、cohort-aggregate 三個新端點。需要由擁有者更新後端映像並重建 backend 容器；僅刷新前端或重啟舊容器不會載入新程式。這次未部署或執行 dev/prod Compose。

## 教師個人資料 API

- `GET /api/staff-auth/profile`：回傳 `{ profile: { name, jobTitle, email, organizationName, role } }`。
- `PATCH /api/staff-auth/profile`：只接受 `name` 與／或 `jobTitle`；至少一欄，每欄 trim 後 1–100 字。以 access token 的教師身分決定更新對象；拒絕額外欄位、學生 token、refresh token、停用教師或停用機構。回應不含密碼、token 或內部帳號 ID。
- 稽核動作為 `UPDATE_OWN_PROFILE`，不記錄變更文字。

## 尚未啟用的流程

需求未提供警訊門檻、字詞清單或通知管道。本次先完成清楚標示的警訊／通知介面：待確認規則、學生端文案示例、教師端通知與已讀示例。沒有背景掃描、風險判定、學生實際提醒或教師主動推播，也不把「尚未啟用」顯示成零警訊。

啟用前需確認：各量表與自評的版本／計分方向／門檻／期間、文字條件與人工覆核、負責教師、通知管道、去重、已讀與處理狀態，以及送達失敗處理。

通報與轉介依需求先做 UI 原型：建立、搜尋、篩選、展開及刪除草稿。草稿只存當前分頁記憶體，重新整理或登出即清除；不送往後端、不串接校安系統、不傳給任何受理單位。正式流程、同意與必填欄位尚待定義。個人資料維護本次以「教師自己的資料」處理。

## 設計與技能

原先本使用者的 Codex 個人技能及本專案技能目錄未裝 taste。已安裝上游版本 `f624f37a8c650b9cc550253104925efe4c8de246` 的 taste-skill、redesign-skill、minimalist-skill 至專案 `.agents/skills/`（該目錄由現有 Git ignore 規則忽略）。Codex 可在下一輪對話自動載入；本輪已讀取使用。

上游 taste v2 的主技能明確排除 dashboard/app screen；因此此工作台採用同套的 redesign-existing-projects 與 minimalist-ui 指引，使用暖白、低飽和綠、清楚字級及平面分區。教師可讀性優先於行銷頁面的圖片、裝飾或動畫要求，沒有額外下載圖片／字型或引入圖表套件。

## 驗證

個別學生查詢拆頁驗證：前端建置至 `.reports/admin-navbar-build` 成功，`adminPresentation` 與 `cohortAggregate` 共 26 項 Vitest 測試通過。本機以虛構學生資料確認搜尋／篩選、排序／分頁、詳情與返回連結、導覽列目前位置、總覽登入分布帶入篩選，以及點選查詢導覽清除區間。1440／768／390px 下文件沒有水平溢出，窄螢幕導覽列可在區域內橫向捲動。共享瀏覽器分頁處於背景，點選檢查使用 `dispatchEvent('click')` 驗證事件處理與路由，未視為完整滑鼠／鍵盤互動驗證。

本機驗證前端時使用以下命令，把建置結果放在忽略的報告目錄；正式 nginx 掛載 `admin-frontend/dist`，因此 agent 不直接覆寫該目錄：

```sh
npm --prefix admin-frontend run build -- --outDir ../.reports/admin-aggregate-build
```

全體統計增量驗證：97 項測試通過（新增統計測試 21 項），涵蓋等權平均、配對變化、最近有效量表總分、空值／0 分、台北日期邊界、跨機構查詢限制、未登入／停用教師、稽核失敗及不同 404 訊息：

```sh
npx vitest run tests/cohortAggregate.test.js tests/adminRouteAccess.test.js tests/practitionerWorkspace.test.js tests/adminPresentation.test.js tests/practitionerBoundary.test.js tests/adminMetrics.test.js tests/auditLog.test.js
```

統計瀏覽器驗證使用本機虛構 API 資料：期間套用、全體統計不受名單篩選／分頁影響、量表篩選／排序、走勢維度切換與鍵盤讀值、每日數據展開、浮窗定位與 Escape、跳至名單、無有效分數、無可見學生、404 與重試；並檢查 1440／768／390px 的寬度。路由測試 mock Prisma，未宣稱為真實資料庫整合測試。

先前工作台改善的相關 Vitest 測試共 117 項通過：

```sh
npx vitest run tests/practitionerWorkspace.test.js tests/adminPresentation.test.js tests/adminRouteAccess.test.js tests/practitionerBoundary.test.js tests/staffAuth.test.js tests/adminMetrics.test.js tests/auditLog.test.js tests/tenancy.test.js tests/middleware/authenticateStaff.test.js tests/adminExport.test.js
```

路由測試使用 mock Prisma；不是對真實資料庫的整合驗證。本機缺少已鎖定的套件時，使用 `npm ci --ignore-scripts` 補齊；沒有修改 dependency manifest 或 lockfile。

瀏覽器檢查使用本機 Vite 與攔截 API 的虛構資料，不使用正式學生資料。檢查搜尋空結果、帳號篩選、分頁、說明的鍵盤開啟／Escape 關閉、量表／自評切換、頁籤方向鍵、日記全文及 HTML 安全顯示、服務錯誤重試、無學生空畫面、草稿暫存與搜尋、教師資料儲存與通知已讀示例。量測 1440、768、390px 下的文件寬度與溢出；表格維持區域內橫向捲動。

未執行 dev/prod Compose、未部署、未提交或推送。
