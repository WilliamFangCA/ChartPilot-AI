

**本項目不含AI算力    本項目不含AI算力    本項目不含AI算力** </br>
**安裝後請自行尋找API使用 不知道什麼是API請自行上網搜尋**</br>
推薦使用OpenRouter 註冊即有免費API服務</br>


速度比較影片 (與一般的ChatGPT 瀏覽器外掛對比)

https://github.com/user-attachments/assets/7af86394-3a25-4dbe-b414-cf9cb414608d



預覽圖
<img width="2745" height="1469" alt="image" src="https://github.com/user-attachments/assets/0a9c3391-b990-4b0c-9156-da45ceeaa789" />
<img width="2738" height="1469" alt="image" src="https://github.com/user-attachments/assets/b572a195-7e95-4f11-ae01-81d69ece89c0" />


<img width="1845" height="912" alt="preview01" src="https://github.com/user-attachments/assets/6c83513c-2336-408b-ba3a-55c8938f303b" />

功能用人話簡單說明：自備自己的AI API 然後就可以在Chromium核心的瀏覽器裡面超快速在Tradingview裡面叫AI做事 (例如看圖、畫圖、製作回測)
直接從底層擷取核心數值，比用ChatGPT或者Claude的chrome外掛用圖像識別快了好幾倍速度

這跟Tradingview的AI Copilot有什麼不一樣? 沒什麼不一樣反而更便宜。

注意事項： 畫圖完成之後只在本機存檔，要按存到TV雲端才會同步到Tradingview裡面(之後手機平板都能看到)

⚠️⚠️⚠️嚴禁頻繁按存到TV雲端，可能會被Tradingview判為爬蟲行為帳號被限制或封號 (封號不負責)⚠️⚠️⚠️

安裝方法：把檔案下載之後解壓縮，之後在chrome裡面載入未封裝項目即可，上架chrome商店要錢要時間作者懶得處理


授權：隨便拿去用，隨便拿去給AI改

本項目隨緣更新，不發其他語言版本，越少人用越好，免得Tradingview又改版或者封鎖方法


感謝對象：
1. TradingView推出超級貴的AI服務，讓我不想訂閱。
2. Google AI Pro 讓我在黑五用65元台幣價格買到
3. 我公司讓我在上班時間用公司的電腦上的瀏覽器打開Antigravity 在上面跑了幾次燒完幾次5小時用量終於把這個項目做完。

-------------以上是人類寫的 以下是AI產生的-----------------


<div align="center">

<img src="icons/logo.png" width="96" alt="ChartPilot AI logo" />

# ChartPilot AI

**TradingView 智慧看盤與 Pine Script v6 助手 — 自備 API Key、純前端、繁體中文**

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](#安裝)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![No backend](https://img.shields.io/badge/後端伺服器-不需要-success)](#架構與隱私)
[![BYOK](https://img.shields.io/badge/API-自備%20Key%20(BYOK)-blue)](#設定-api)
[![Language](https://img.shields.io/badge/介面-繁體中文-red)](#)

在 TradingView 側邊欄跟 AI 對話：**幾毫秒讀完 K 線、算出支撐壓力、直接把線畫在圖上**，並能撰寫、編譯驗證、修復 Pine Script v6。

</div>



## 目錄

- [功能總覽](#功能總覽)
- [安裝](#安裝)
- [設定 API](#設定-api)
- [使用教學](#使用教學)
  - [圖表 Copilot 模式](#圖表-copilot-模式)
  - [AI 繪圖工具列（儲存／載入／清除）](#ai-繪圖工具列儲存載入清除)
  - [Pine Script 工作室](#pine-script-工作室)
  - [其他功能](#其他功能)
- [為什麼可以「秒畫線」](#為什麼可以秒畫線)
- [AI 可用工具清單](#ai-可用工具清單)
- [架構與隱私](#架構與隱私)
- [帳號安全與使用須知](#帳號安全與使用須知)
- [專案結構](#專案結構)
- [開發與除錯](#開發與除錯)
- [常見問題](#常見問題)
- [版本紀錄](#版本紀錄) ・ [授權與聲明](#授權與聲明)

---

## 功能總覽

| 類別 | 功能 |
|---|---|
| 🤖 **多模型 BYOK** | 自訂 OpenAI 相容端點、OpenAI、Anthropic Claude、Google Gemini、OpenRouter；可自訂 API 地址／Key／模型、自動相容新一代模型參數；一鍵測試連線 |
| 📈 **圖表 Copilot** | 讀取 K 線與指標數值、本機計算支撐壓力與 SMC 結構、批次秒畫線、斐波那契、盈虧比倉位框、新增／移除指標、切換商品與時框 |
| 🗂 **智慧指令範本** | 新對話首頁直達 20 組圖表範本（讀圖／畫圖／組合）與 13 組 Pine v6 策略／指標／除錯範本；分類搜尋、星號釘選、對話中釘選快捷列、填入微調、前置／後置開關（自動清舊圖／截圖／存本機）、拖曳排序、原地編輯與複製還原 |
| 🖍 **AI 繪圖管理** | 存到 TradingView 雲端、存到本機、切換商品時自動載入本機存檔、只清除 AI 畫的圖（不動你原本的繪圖） |
| 🌲 **Pine Script v6 工作室** | 內建 10 組實戰策略範本（SuperTrend、海龜突破、TTM Squeeze、SMC FVG、VWAP、MACD、RSI 背離、MTF 共振、ATR DCA 等）、自動編譯驗證與修正迴圈、載入空白新腳本防覆蓋、頁內 AI 修改、紅字一鍵修復 |
| 🖼 **多模態輸入** | 圖表截圖分析、貼上圖片、附加文字檔、繁體中文語音輸入、影片逐字稿轉 Pine 腳本 |
| 🎨 **介面與個人化** | 全繁體中文、亮色／暗色主題、對話／介面獨立字體大小、6 款精選主色＋自訂調色盤、交易主題與自訂頭像、2 步驟新手引導、歷史對話搜尋／依商品篩選並自動切回最後商品 |
| 🔒 **隱私** | 無後端、無登入、無訂閱、無遙測；Key 與紀錄只存在你的瀏覽器 |

---

## 安裝

> 目前以「載入未封裝項目」方式安裝，不需要 `npm install`，也沒有建置步驟。

1. 下載本專案（`Code → Download ZIP` 或至 Releases 下載最新版本並解壓縮，亦可 `git clone`）。
2. 瀏覽器開啟 `chrome://extensions/`（Edge：`edge://extensions/`）。
3. 開啟右上角 **開發人員模式**。
4. 點 **載入未封裝項目**，選擇專案根目錄（含 `manifest.json` 的資料夾）。
5. 開啟 [TradingView 圖表](https://www.tradingview.com/chart/)（已開啟的分頁請按 `F5`）。
6. 點瀏覽器工具列的 ChartPilot 圖示，開啟側邊欄。

支援 Chrome、Edge、Brave、Arc 等 Chromium 瀏覽器（需支援 Side Panel API，Chrome 114+）。

**更新版本**：用新檔案覆蓋資料夾 → 在 `chrome://extensions/` 按擴充功能的 ⟳ → TradingView 分頁 `F5`。請勿先移除再重裝，否則 API 設定與本機繪圖會消失。

---

## 設定 API

首次開啟會自動啟動 **2 步驟新手引導精靈**（步驟 1：稱呼／字體／主色／頭像 → 步驟 2：設定 API）；平時也可點側邊欄上方的 **模型狀態膠囊** 或 ⚙ 圖示進入設定：

| 供應商 | 通訊協定 | 預設地址 | 備註 |
|---|---|---|---|
| 自訂 API 端點 | OpenAI 相容 | 自行填寫 | OneAPI、NewAPI、DeepSeek、xAI、企業閘道、本機 Ollama（`http://localhost:11434/v1`）皆可，Key 可留空 |
| OpenAI | OpenAI | `https://api.openai.com/v1` | 自動適配新一代推理模型參數 |
| Anthropic Claude | Anthropic 原生 `/v1/messages` | `https://api.anthropic.com/v1` | 也支援相容的反向代理 |
| Google Gemini | Gemini 原生 | 見設定畫面 | |
| OpenRouter | OpenAI 相容 | `https://openrouter.ai/api/v1` | 可使用多家模型 |

1. 選供應商分頁，填入 **API 地址**、**API Key**、**模型 ID**（也可點建議模型）。
2. 按 **⚡ 測試連線**，確認通過。
3. 按 **儲存並套用**。

其他設定：溫度滑桿、「破壞性操作前先確認」、「Pine 產出後自動編譯驗證」，以及「外觀與個人設定」分頁（對話框／介面雙字體大小、6 款主色＋調色盤、自訂稱呼與頭像）。

> **模型建議**：Copilot 模式需要「支援工具呼叫（function calling）」的模型；截圖分析需要支援視覺的模型。

---

## 使用教學

### 圖表 Copilot 模式

在 TradingView 開著圖表的狀態下，切到 **圖表 Copilot** 分頁。新對話首頁會直接顯示常用指令範本（預設顯示 `★ 已釘選`，可切換 `讀圖`／`畫圖`／`組合`／`全部` 或關鍵字搜尋），點選範本標題即可執行，亦可點右側圖示進行 **填入輸入框微調／原地編輯／複製／刪除**，或拖曳左側手把自由調整順序。

也可直接在底部輸入自然語言需求，例如：

- 「讀取當前 K 線，標出最重要的支撐與壓力區間並說明原因」
- 「做 SMC 分析，標出 BOS / CHoCH 與未回補的 FVG」
- 「畫出最近一個波段的斐波那契回撤」
- 「幫我加上 EMA 20、EMA 50 與 RSI，並解讀目前數值」
- 「依照目前結構給我進場、停損、停利，並畫出盈虧比倉位框」

AI 會依序呼叫工具（讀 K 線 → 本機計算 → 批次繪圖），側邊欄可展開「執行細節」查看每一步是否成功；對話進行中時，輸入框上方會自動顯示已釘選範本的橫向快捷列方便連續觸發。

**頂部圖表列**會顯示目前連線的商品與時框；有多個圖表版面時可下拉切換作用中的圖表。

### AI 繪圖工具列（儲存／載入／清除）

| 按鈕 | 說明 |
|---|---|
| **存到 TV 雲端** | 把 AI 畫的暫存圖轉成一般 TradingView 繪圖（可拖曳編輯），並呼叫 TradingView 存檔寫入你的雲端版面。若自動存檔未成功，請手動 `Ctrl+S`。 |
| **存到本機** | 將目前商品的 AI 繪圖存進瀏覽器擴充功能（`chrome.storage.local`），不上傳至任何伺服器，依商品分開保存。 |
| **載入本機 (N)** | 本機有該商品存檔時才顯示，手動重新畫回圖表。 |
| **清除 AI 繪圖** | **只**刪除本擴充功能畫的圖，不會動到你自己畫的、存在 TradingView 雲端的圖。 |

**自動載入**：切換商品或重新整理 TradingView 後，若本機有該商品的存檔，會自動畫回圖表（每次頁面載入每個商品僅一次；你清除後不會又被畫回來；圖上已有 AI 繪圖時不覆蓋）。

> ⚠️ 同一組線如果同時「存到本機」又「存到 TV 雲端」，重新整理後可能出現兩組重疊的線。建議一組線只存一處。
>
> 已「存到 TV 雲端」的圖屬於你自己的繪圖，「清除 AI 繪圖」不會再刪除它。

### Pine Script 工作室

切到 **Pine 工作室 (v6)** 分頁（內建 `★ 已釘選`／`策略`／`指標`／`除錯`／`全部` 分類與 13 組策略／指標／除錯範本）：

- **產生腳本**：嚴格遵循 Pine Script v6 規範；產出後自動呼叫 TradingView 編譯檢查，有錯誤會回傳給模型自動修正，直到通過（可在設定關閉）。
- **安全載入編輯器**：自動開啟對應類型的全新空白腳本再寫入程式碼，附未存檔偵測防覆蓋機制（絕不覆蓋你原本開著的腳本）。
- **頁內「AI 修改」**：在 Pine 編輯器標題列加入浮動對話窗，針對現有腳本下指令，附差異（Diff）預覽。
- **紅字錯誤修復**：編譯錯誤彈窗內新增「AI 修復全部錯誤／僅修復此錯誤」按鈕。
- **讀取回測報告與輸入參數**：讓 AI 根據策略績效建議優化。
- **健檢**：檢查未來函數、重繪（Repainting）風險與邏輯問題。

### 其他功能

- **📸 截圖分析**：擷取目前圖表交給視覺模型解讀（範本亦可勾選執行前自動截圖／先清舊 AI 圖／執行後自動存本機）。
- **附加檔案／貼上圖片**、**🎤 語音輸入**（繁體中文，需允許麥克風權限）。
- **影片逐字稿轉 Pine**：貼上交易教學逐字稿，轉成可執行腳本。
- **單則訊息操作列**：使用者提問區提供「存成範本／複製／重新生成」圖示按鈕，AI 回覆區提供一鍵複製整則內容。
- **歷史對話管理**：保存於本機，支援關鍵字搜尋、依商品代號快速篩選，開啟歷史對話時會自動將 TradingView 切換回該對話最後使用的商品。
- **☀️／🌙 主題與個人化**：亮色／暗色主題、獨立雙字體調整、6 款精選主色＋調色盤、交易主題與圖片頭像（內含「韭菜彩蛋」）。

---

## 為什麼可以「秒畫線」

多數 AI 瀏覽器工具是「截圖 → 看圖 → 移動滑鼠 → 點擊」，每畫一筆就要等一次模型回應。ChartPilot 的做法不同：

1. **資料本機算**：直接讀取 TradingView 網頁記憶體中的 K 線，用內建 `quant.js` 在你的電腦上計算 ATR、EMA、RSI、支撐壓力聚類、SMC 結構。
2. **座標直接下指令**：用 TradingView 圖表 API 的 `createShape()` / `createMultipointShape()`，直接給「時間＋價格」畫圖，不模擬滑鼠，也不截圖。
3. **批次一次畫完**：`draw_batch` 一次畫出數十個圖形，通常只需數十毫秒。
4. **暫存模式**：AI 繪圖預設鎖定且不存檔（`disableSave: true`、`lock: true`），不觸發 TradingView 儲存與選取狀態，也不會污染你的雲端版面。
5. **存到雲端**：按下按鈕才把暫存圖用同樣座標重畫成可存檔物件，並只呼叫一次 `saveChartToServer()`，整張版面打包送出，與手動 `Ctrl+S` 相同。

---

## AI 可用工具清單

AI 透過 function calling 使用下列工具，每個動作都會顯示在側邊欄的執行細節中。

| 類別 | 工具 | 說明 |
|---|---|---|
| 讀取 | `get_ohlcv_bars` | 讀取 K 線 |
| | `get_visible_range` | 畫面可視範圍 |
| | `get_all_study_values` | 圖上所有指標的數值 |
| | `list_drawings` | 目前圖上繪圖清單 |
| 本機計算 | `compute_levels` | ATR / EMA / RSI / 支撐壓力區間 |
| | `compute_smc` | BOS / CHoCH / 未回補 FVG / 訂單塊 |
| 繪圖 | `draw_batch` | 批次畫水平線、區間矩形（含標籤）、趨勢線、標記等 |
| | `draw_hline` | 水平支撐／壓力線 |
| | `create_multipoint_shape` | 區間、趨勢線等多點圖形 |
| | `draw_fib` | 斐波那契回撤 |
| | `draw_position` | 多空盈虧比倉位框 |
| 清除 | `clear_ai_drawings` | 只清除 AI 畫的圖（優先使用） |
| | `remove_drawing` | 移除指定繪圖 |
| | `remove_all_drawings` ⚠ | 清除圖上所有繪圖（需確認） |
| | `remove_all_studies` ⚠ / `clear_chart` ⚠ | 清除全部指標／整張圖（需確認） |
| 指標 | `add_study` / `remove_study` | 新增／移除指標 |
| 圖表控制 | `change_symbol` / `set_resolution` | 切換商品／時框（有限流保護） |
| Pine | `pine_read_script` / `pine_set_script` / `pine_edit_script` | 讀取、寫入、局部修改 |
| | `pine_check` / `pine_get_errors` | 編譯檢查與讀取錯誤 |
| | `pine_restore_backup` | 還原上一版 |
| 策略 | `get_strategy_report` / `get_strategy_inputs` | 回測績效與輸入參數 |

⚠ 標記的破壞性工具由用戶端強制攔截，須先經你確認（可在設定中調整）。

---

## 架構與隱私

```mermaid
flowchart LR
    subgraph Browser["你的瀏覽器"]
        SP["側邊欄 (sidepanel)<br/>UI・對話・工具迴圈"]
        BG["背景 Service Worker<br/>訊息轉送"]
        CS["Content Script<br/>頁內 Pine 對話框"]
        PB["Page Bridge<br/>(注入 TradingView 頁面)"]
        TV["window.TradingViewApi"]
        ST[("chrome.storage.local<br/>API 設定・對話・本機繪圖")]
    end
    LLM["你自己的 LLM API<br/>(OpenAI / Claude / Gemini / 自訂)"]

    SP <--> BG <--> CS <--> PB <--> TV
    SP <--> ST
    SP -- "HTTPS 直連" --> LLM
```

- **無後端**：側邊欄直接以 `fetch` 連到你設定的 API 地址，沒有任何中介伺服器。
- **本機保存**：API Key、對話紀錄、範本、本機繪圖皆在 `chrome.storage.local`。
- **會送到你的 LLM 的內容**：你的提問、AI 為了回答而讀取的 K 線／指標／Pine 程式碼，以及你主動附加的截圖或檔案。
- **不會有的行為**：沒有遙測、分析、廣告、登入或授權檢查。
- **權限說明**：
  - `host_permissions: https://*/*, http://*/*`：因為 API 地址由你自訂（含本機 Ollama），需要能連線至任意端點。如只使用固定供應商，可自行縮小此範圍。
  - `storage`：保存設定與資料。`sidePanel`：顯示側邊欄。`activeTab`、`clipboardWrite`：截圖與複製程式碼。
  - Content Script 僅注入 `*.tradingview.com`。

---

## 帳號安全與使用須知

- 本工具透過 TradingView 網頁內部（非公開、未正式承諾穩定）的物件操作圖表，**不是官方 API**，TradingView 改版可能導致部分功能失效。
- 為降低風險：AI 繪圖預設不存檔、切換商品／時框有頻率限流（單輪最多 3 次、間隔 ≥ 1.5 秒）、不做大量自動化請求。
- 是否違反 TradingView 使用條款、是否導致帳號受限，**由使用者自行判斷並承擔風險**；建議不要用於自動大量操作。
- **AI 輸出不構成投資建議。** 支撐壓力、進出場價位皆為模型與演算法推論，請自行判斷並控管風險。
- 使用第三方 API 會產生費用，請留意你的用量。

---

## 專案結構

```
.
├── manifest.json              # MV3 設定
├── sidepanel.html             # 側邊欄頁面
├── mic-permission.html/.js    # 麥克風授權頁
├── icons/                     # 圖示
└── src/
    ├── background/background.js   # Service Worker：側邊欄開關、訊息轉送、截圖
    ├── content/
    │   ├── content.js             # 內容腳本：頁內 Pine「AI 修改」與錯誤修復 UI
    │   └── page-bridge.js         # 注入頁面：操作 TradingViewApi（讀取／繪圖／Pine 編輯器）
    ├── lib/
    │   ├── agent.js               # 多輪工具呼叫的 Agent 迴圈
    │   ├── llm.js                 # OpenAI / Anthropic / Gemini 串流與工具呼叫
    │   ├── tools.js               # 工具 JSON Schema、中文名稱、確認與限流
    │   ├── quant.js               # 本機量化：ATR/EMA/RSI/支撐壓力/SMC
    │   ├── prompts.js             # 系統提示詞
    │   ├── storage.js             # 設定、對話、範本、本機繪圖
    │   └── markdown.js            # 安全的 Markdown 渲染
    └── sidepanel/
        ├── sidepanel.js           # UI 控制器
        └── sidepanel.css          # 樣式與亮／暗主題
```

---

## 開發與除錯

純 ES Modules，無建置流程。修改後在 `chrome://extensions/` 按 ⟳ 即可。

- 側邊欄除錯：在側邊欄按右鍵 → 檢查。
- Service Worker：`chrome://extensions/` → ChartPilot → 「Service Worker」。
- 頁面橋接：TradingView 分頁的 DevTools Console。
- 語法檢查：`for f in $(find . -name "*.js"); do node --check "$f"; done`

歡迎提交 Issue 與 Pull Request，詳見 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 常見問題

<details><summary>側邊欄顯示「未偵測到圖表」</summary>

請確認有開著 TradingView 圖表分頁（網址含 `/chart/`），按 `F5` 重新整理後，在側邊欄按重新連線。
</details>

<details><summary>工具呼叫全部失敗</summary>

確認模型支援 function calling；使用代理端點時，先用「測試連線」檢查，並展開執行細節查看錯誤訊息。
</details>

<details><summary>畫圖成功但沒看到線</summary>

檢查圖表是否被其他版面遮住、商品是否切換過；也可按「載入本機」重新畫回。
</details>

<details><summary>API Key 安全嗎？</summary>

只存在你瀏覽器的 `chrome.storage.local`，僅用於向你設定的 API 地址發送請求。但任何人若取得你的瀏覽器設定檔即可讀取，請勿在公用電腦使用，並建議為此用途建立有額度上限的 Key。
</details>

<details><summary>可以上架 Chrome 線上應用程式商店嗎？</summary>

技術上可以，但需改用較精簡的 `host_permissions` 並提供隱私權政策。
</details>

---

## 版本紀錄

見 [CHANGELOG.md](CHANGELOG.md)。


