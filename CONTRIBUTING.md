# 貢獻指南

歡迎 Issue 與 Pull Request。

## 回報問題
請附上：瀏覽器與版本、使用的供應商與模型、重現步驟，以及側邊欄「執行細節」或 Console 的錯誤訊息。**請務必先移除 API Key 與個人資訊再貼出。**

## 開發
- 純 ES Modules，無建置流程；在 `chrome://extensions/` 載入專案根目錄。
- 提交前執行語法檢查：`for f in $(find . -name "*.js"); do node --check "$f"; done`
- 介面文字使用繁體中文（台灣用語）。
- 不要加入遙測、追蹤或硬編碼的金鑰。
- 涉及清除圖表的功能，不得影響使用者原有的 TradingView 繪圖，破壞性操作須經確認。
