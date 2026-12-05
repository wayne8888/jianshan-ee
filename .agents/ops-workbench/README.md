# ops-workbench（專案永久備份版）

此資料夾為 `wayne8888/jianshan-ee` 的永久版 **Ops Workbench** MCP App 外掛，收錄於儲存庫 `.agents/ops-workbench/`，確保重新開啟對話或更換開發機時永不遺失。

## 功能一覽

- **Panel 01（GitHub Actions / Pages 真實額度與分鐘數監控）**：
  - 透過已連線的 `gh api` 即時查詢：
    - 儲存庫屬性（Public 免費標準 Runner 無上限／Private 每月 2,000 分鐘基準）與當月真實 Actions／Pages 執行次數與分鐘數。
    - GitHub Pages 建置狀態、空間配額（`size KB / 1 GB`）與每小時 10 次建置軟上限。
    - GitHub REST API Core / GraphQL 即時配額（`remaining / 5,000`）與重置倒數。
- **Panel 02（GitHub Actions 排程開關 ＋ 控制室資料同步與標題審核）**：
  - 透過 `gh api -X PUT /repos/wayne8888/jianshan-ee/actions/workflows/{id}/enable|disable` 真實啟停 `.github/workflows/check-deploy.yml` 與 `.github/workflows/nightly-secret-audit.yml`。
  - 自動掃描 `index.html` / `login.html` 偵測既有 Google Apps Script `/exec` 網址（若尚未嵌入則自動標記並無縫使用已連線的 `gsheets` 插件）。
  - 透過 `gsheets` 同步「尖山電廠電機課控制室」試算表（`📊 控制室總覽`、`⚡ 派工與工作日誌`、`📜 操作異動紀錄`），自動依 `.agents/rules/control-room.md` 檢核工項工時與明文機敏資訊。
- **Context Mode ＆ Cospan**：支援 Tool Lazy Loading（核心工具優先載入）與跨 AI 平行派工（自動繼承 `.agents/rules/control-room.md`）。

## 一鍵還原至本機全域外掛目錄

```bash
bash .agents/ops-workbench/install-plugin.sh
```
