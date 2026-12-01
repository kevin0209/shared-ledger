# 雲端共同記帳 (Shared Ledger PWA)

專為 **iPhone 主畫面使用** 設計的多人共同記帳與分帳拆帳工具，所有帳務資料與收據照片皆直接儲存在你自己的 **Google 試算表 (Google Sheets)** 與 **Google 雲端硬碟 (Google Drive)**，**零月租費、免編譯步驟、支援離線記帳**。

---

## 核心特色

- **共同記帳 ＋ 分帳拆帳二合一**
  - **支出 (`expense`)**：支援「預設比例分攤」、「勾選特定成員均分」、「自訂金額」與「個人獨享」，採用最大餘數法確保金額尾差不掉 1 元。
  - **結算還款 (`settle`)**：內建最少轉帳次數演算法與「**一鍵結算**」，自動沖銷成員欠款且**不重複灌水當月消費支出**。
  - **雙視角統計**：可隨時切換查看「全體共同總開銷」或「個人實際分攤負擔」，支援各分類每月預算進度條警示。
- **iPhone 極佳操作體驗 (PWA)**
  - 支援 Safari「加入主畫面」獨立全螢幕視窗、深淺色自動切換、底部 Safe Area 防遮擋與防輸入框自動縮放。
  - 內建 `IndexedDB` 離線佇列與 `Service Worker` 快取：搭捷運或出國無訊號照常秒記，恢復連線自動批次補傳。
- **收據拍照自動瘦身與雲端歸檔**
  - 前端透過 `<canvas>` 將 iPhone 高畫質照片自動縮圖壓縮至約 **150–300 KB**（長邊 1600px JPEG），1 秒內上傳完成。
  - 後端自動於 Google Drive 建立 `雲端共同記帳_收據附件/YYYY-MM/` 子資料夾歸檔，且成員可直接在 App 內預覽收據影像，無須開放雲端硬碟公開權限。
- **親友免複雜授權一鍵加入**
  - 透過 `#connect=...` 專屬邀請連結（URL Hash 不會傳送至網頁伺服器日誌），伴侶或旅伴點開連結即可完成綁定，免處理 Google OAuth 測試版每 7 天過期的問題。

---

## 5 分鐘快速部署教學

### 步驟 1：建立 Google 試算表與後端 API (GAS)

1. 前往 [Google Sheets](https://sheets.new) 新增一份空白試算表。
2. 點選上方選單「**擴充功能 > Apps Script**」。
3. 將本專案 [`gas/Code.gs`](./gas/Code.gs) 的內容完整複製貼上（取代原本的 `myFunction`）並按儲存 (`Ctrl+S`)。
4. 在上方函式下拉選單選擇 **`setupLedger`**，點擊「**執行**」，並依畫面指示完成 Google 帳號權限核准（點選「進階 > 前往專案」允許存取試算表與雲端硬碟）。
5. 查看下方「**執行記錄**」，記下自動產生的 **初始帳本通行碼**（若想自訂好記的密碼，可修改 `Code.gs` 內的 `resetPasscodeManually` 後執行一次）。
6. 點選右上角「**部署 > 新增部署作業**」：
   - 左側齒輪選取類型：「**網頁應用程式**」
   - 執行身分：「**我 (Me)**」
   - 誰可以存取：「**所有人 (Anyone)**」
   - 點擊「部署」，複製產生的 **`https://script.google.com/macros/s/.../exec`** 網址。

> **注意**：未來若有更新 `Code.gs` 程式碼，請點「部署 > 管理部署作業 > 編輯 (鉛筆圖示) > 版本選『建立新版本』」才會生效。

---

### 步驟 2：上傳至 GitHub 並啟用 GitHub Pages

本專案已內建 GitHub Actions 自動部署設定檔（[`.github/workflows/deploy-pages.yml`](./.github/workflows/deploy-pages.yml)），完全不含任何個人金鑰（前端程式碼公開亦安全無虞）：

1. 在 GitHub 建立一個新的 Repository（例如命名為 `shared-ledger`；若使用 GitHub 免費帳號請選 **Public** 以免費啟用 GitHub Pages，若想維持 Private Repo 亦可免費改接 Cloudflare Pages 將發布目錄指向 `web`）。
2. 在專案目錄推送程式碼：
   ```bash
   git remote add origin https://github.com/<你的GitHub帳號>/shared-ledger.git
   git push -u origin main
   ```
3. 進入 GitHub Repository 頁面的 **Settings > Pages**：
   - 在 **Build and deployment > Source** 下拉選單選擇 **`GitHub Actions`**。
   - 等待約 20 秒 Actions 跑完綠燈，即可取得你的專屬記帳網址：`https://<你的GitHub帳號>.github.io/shared-ledger/`。

---

### 步驟 3：在 iPhone 加入主畫面與邀請成員

1. 用 iPhone 的 **Safari** 開啟上述 GitHub Pages 網址。
2. 點擊底部中間的「**分享**」圖示 ➔ 往下滑點選「**加入主畫面**」➔ 點擊右上角「新增」。
3. 從 iPhone 桌面打開剛新增的「**共同記帳**」App，點擊右上角 **`⚙️` 設定**：
   - 貼上步驟 1 複製的 **GAS `/exec` 網址** 與 **帳本通行碼**，點擊「**儲存並連線同步**」。
   - 在下方修改成員真實姓名（如：小明、小美）與分類月預算，點擊「**儲存成員與預算至雲端**」。
4. **邀請伴侶或旅伴**：
   - 點擊設定頁內的「**複製專屬邀請連結**」傳給對方。
   - 對方在 iPhone 加入主畫面後，進 `⚙️` 點擊「**貼上邀請碼匯入**」，再把上方「這支 iPhone 是誰在使用」切成自己的名字，就能開始多人同步記帳！

---

## 本機開發與測試

```bash
# 執行專案結構、模組匯入匯出、DOM ID 與前後端 API 契約驗證
python3 tests/verify_project.py

# 本機啟動靜態網頁預覽
python3 -m http.server 8080 --directory web
```

---

## 專案目錄結構

```text
shared-ledger/
├── .github/workflows/deploy-pages.yml  # 自動將 web/ 部署至 GitHub Pages
├── gas/
│   ├── Code.gs                         # Google Apps Script 後端 API 與一鍵初始化腳本
│   └── appsscript.json                 # GAS V8 執行環境與時區設定
├── web/
│   ├── index.html                      # iPhone 最佳化單頁應用主體
│   ├── manifest.webmanifest            # PWA 安裝設定檔
│   ├── sw.js                           # Service Worker 離線快取
│   ├── css/styles.css                  # 支援深淺色與 Safe Area 的響應式樣式
│   ├── icons/                          # iOS apple-touch-icon 與 PWA PNG 圖示
│   └── js/
│       ├── app.js                      # 畫面互動與離線同步主控制器
│       ├── ledger-core.js              # 分攤計算、最少轉帳演算法與月預算統計核心
│       ├── db.js                       # IndexedDB 本機快取與離線待傳佇列
│       ├── api.js                      # GAS 通訊與邀請連結編解碼
│       └── image-utils.js              # 收據照片 Canvas 自動縮圖與 JPEG 壓縮
└── tests/
    └── verify_project.py               # 自動化契約與語法結構檢查腳本
```
