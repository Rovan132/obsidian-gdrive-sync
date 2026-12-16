# Obsidian Drive Sync（原型）

解決 richardx366 Google Drive Sync 外掛的兩個問題：啟用時 vault 必須為空、
app 外部改檔偵測不到。本原型改用**全量掃描 + hash 三方比對**，
非空 vault 可直接接管，外部寫入的檔案也抓得到。

支援 **Google Drive** 與 **OneDrive** 兩種儲存供應商（`StorageProvider`
抽象層，`src/provider.ts`），可單一目標或雙目標同時同步（雙備份）。

## 功能

- 開啟 Obsidian 時拉取一次；關閉時推送（best effort）；指令
  Pull now / Push now / Sync now 即時執行
- 準即時輪詢：設定頁拉桿 1~30 分鐘拉取一次
- 編輯後自動推送（debounce，停打數秒推送，設定可開關與秒數 10~300，預設 10）
- 交易式同步：journal 待辦清單逐項執行打勾、上傳/下載後驗證 hash、
  manifest 最後才提交；crash 或斷網後下次開啟自動續做，不重複不遺失
- 三方合併（Markdown）：改不同段落自動合併；兩邊都只在尾端追加時
  自動拼（abc+def，照推送時間序）；改同一行才出衝突副本。
  圖片等二進位不合併、直接衝突副本
- 衝突副本防增肥：副本名固定 `檔名 (衝突副本 設備名).md`，
  同一檔案同一設備只留一份、再次衝突更新那份；
  衝突副本本身不再產生副本；解決後刪除以墓碑同步不復活；
  上限為設備數，不會無限增肥
- 推送鎖：同步前在雲端放短效鎖檔（10 分鐘過期自動失效），
  另一台看到鎖就跳過；上傳後重新下載驗證 hash，防同時推送後蓋前
- 大小寫衝突（`Note.md` vs `note.md`）偵測到就停止同步並提示，
  不默默吃檔
- 刪除用墓碑記錄傳播，不會被舊副本復活
- `.obsidian` 資料夾預設不同步（設定可開）
- 文件與圖片（二進位）皆以 SHA-256 比對

## 架構

```
src/engine.ts    同步引擎：掃描、diff、衝突、journal（與 API 解耦，可 mock 測試）
src/provider.ts  StorageProvider 介面：list/upload/download/delete/metadata/manifest
src/drive.ts     Google Drive 實作（drive.file scope）
src/onedrive.ts  OneDrive 實作（Microsoft Graph，Files.ReadWrite.AppFolder）
src/merge.ts     三方合併（段落合併 / 尾端追加 abc+def / 同行衝突）
src/debounce.ts  編輯後自動推送的 debounce
src/main.ts      Obsidian 外掛殼：設定、指令、輪詢、自動推送
tests/           mock 測試 22 項（引擎 + 功能 + OneDrive provider）
```

遠端檔案以 URL 編碼扁平化檔名存在單一資料夾，實際路徑記錄在
manifest。編碼是單射的：`a/b.md`、`a__b.md`、`a%2Fb.md` 三者不撞名。

## 多個 vault

Obsidian 外掛跑在單一 vault 內，天生只能管自己那個庫。
多庫做法：每個 vault 各裝一份外掛，各自設定同步目標，
雲端用不同資料夾分開（Google Drive 可指定不同 folderName/ID；
OneDrive app folder 內以 vault 區分需不同 Azure app 或接受同 app folder
以 manifest targetId 區分——正式多庫前需實測）。
帳號可共用同一個，也可不同庫不同帳號。

## 開發

```bash
npm install
npm test        # 22 項 mock 測試
npm run build   # tsc 型別檢查 + esbuild 打包 main.js
```

## 安裝到測試 vault（不要直接裝正式 vault）

1. 建一個新的測試 vault，開啟社群外掛。
2. 把 `main.js`、`manifest.json` 複製到
   `<測試 vault>/.obsidian/plugins/gdrive-sync-prototype/`。
3. 重新載入 Obsidian，在社群外掛啟用「Google Drive Sync (Prototype)」。
4. 設定頁選供應商（Google Drive / OneDrive，可兩個目標都啟用），
   填入下方取得的 Client ID / Secret / Refresh Token。
5. 先在測試 vault 放幾則筆記與一張圖片，跑 Sync now，
   再到第二台設備（或第二個測試 vault）驗證拉取、衝突、刪除。

iPhone：Obsidian iOS 需把整個測試 vault（含 `.obsidian/plugins/...`）
複製進手機的 Obsidian 資料夾後啟用外掛，憑證在設定頁填入。

## OAuth 憑證建立（使用者自備，token 只存本機 data.json）

### Google Drive

1. Google Cloud Console 建專案，啟用 **Google Drive API**。
2. OAuth 同意畫面：External，加入 `drive.file` scope
   （只能碰外掛自己建的檔案，非敏感範圍，免付費安全評估）。
3. **發布應用程式**（Publish app → In production），
   否則 Testing 狀態的 refresh token 7 天過期。
4. 建立 OAuth 用戶端（Desktop app），取得 Client ID / Secret。
5. 用瀏覽器走一次授權流程取得 refresh token
   （scope `https://www.googleapis.com/auth/drive.file`，
   `access_type=offline&prompt=consent`），貼入外掛設定。
6. Drive 資料夾首次同步自動建立，ID 會回填設定。

### OneDrive

1. Azure Portal → App registrations 建應用程式，
   支援帳戶類型選「個人 Microsoft 帳戶 + 組織帳戶」（或依需求）。
2. API 權限加入 Microsoft Graph 委派權限
   `Files.ReadWrite.AppFolder` 與 `offline_access`。
   檔案存在 app folder（`Apps/<應用程式名>`），碰不到其他 OneDrive 檔案。
3. Certificates & secrets 建 client secret，記下 Client ID / Secret。
4. 走一次授權流程取得 refresh token
   （scope `Files.ReadWrite.AppFolder offline_access`），貼入外掛設定。
5. Tenant 欄位：個人+工作帳戶填 `common`，純個人帳戶可填 `consumers`。

### 差異速記

| | Google Drive | OneDrive |
|---|---|---|
| 憑證來源 | Google Cloud 專案 | Azure App registration |
| Scope | `drive.file` | `Files.ReadWrite.AppFolder` |
| 檔案位置 | 自建資料夾（可見） | App folder（`Apps/...`） |
| Token 過期陷阱 | Testing 狀態 7 天，須發布 | 無此陷阱，secret 本身有到期日需輪換 |
| 上傳方式 | 小檔 multipart、大檔（>4MiB）resumable 分段 | 小檔 PUT content、大檔（>4MiB）upload session 分段 |

## 已知限制（原型）

- 尚未用真實帳號實測 OAuth 與兩邊 API（測試全為 mock）
- iOS 安裝與背景行為未驗證；Obsidian 沒開就不會同步（所有外掛共通）
- 上傳後驗證需重新下載，首次全量同步流量約兩倍
- 雙目標時兩邊 manifest 各自獨立，衝突副本可能在兩邊各產生一份
- 三方合併的基準版快照只存本機（文字檔 ≤256KB）；
  新設備第一次衝突無基準版時退回衝突副本
- 非即時協作：同時編輯同一行仍出衝突副本，需人工拼

## 缺項表格（誰處理）

| 缺什麼 | 誰處理 | 怎麼做 |
|---|---|---|
| Google Cloud 專案 + Client ID/Secret | Kuo | 照下方步驟建專案、啟用 Drive API、發布 app |
| OAuth 授權拿 refresh token | Kuo | 本人登入按同意，token 填外掛設定（不要貼聊天） |
| Azure app（OneDrive，選用） | Kuo | App registrations 建應用程式 + secret |
| 測試 vault 安裝外掛 | Kuo（Muse 可代操作爪爪） | 複製 main.js/manifest.json 到測試 vault |
| iPhone 跨裝置驗證 | Kuo | 測試 vault 複製進 iPhone Obsidian 後跑驗證清單 |
| 真實 API 實測除錯 | Muse | Kuo 提供錯誤訊息/截圖後修 |
| 正式 vault 切換 | 雙方 | 測試全過後，停用舊外掛再啟用本外掛 |
