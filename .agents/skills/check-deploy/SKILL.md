---
name: check-deploy
description: 執行尖山電廠電機課控制室（jianshan-ee）部署前合規檢核，涵蓋 Firebase 登入無限重整防護、Apps Script 網址檢查、手機 RWD、工時與派工規則（control-room.md）、公開明文帳密掃描與 JS 語法檢查。
---

# /check-deploy — 尖山電廠電機課控制室部署前檢核技能

## 用途

在推送至 GitHub 或發佈 GitHub Pages 之前，執行自動化合規檢查，確保 `FAIL: 0`。

## 執行方式

於專案根目錄執行：

```bash
node .agents/skills/check-deploy/check-deploy.mjs
```

## 檢核項目

1. **AUTH（Firebase 登入無限重整與權限防護）**
   - `login.html` 與 `index.html` 皆具備 `ee_redirect_guard`（10 秒內超過 3 次熔斷）與 `isRedirecting`。
   - `index.html` 無盲目 `setTimeout` 3 秒隱藏 `authGuardOverlay`。
   - `index.html` 等待 Firestore 帳號核准完成後才解除遮罩並訂閱 `main_state`。
   - `listenUsersCollection()` 具備防重複註冊保護（避免最高管理員雙重訂閱）。
   - `login.html` 於 `popup-blocked` 時具備 `signInWithRedirect` 備援與 `getRedirectResult()` 處理。
2. **APPS-SCRIPT（Apps Script 網址安全與有效性）**
   - 檢查是否殘留開發用 `/dev` 端點、未完成佔位 URL 或非 HTTPS Apps Script 網址。
3. **RWD（手機版與無障礙響應式）**
   - 移除 `viewport` 的 `maximum-scale=1.0` 與 `user-scalable=no`。
   - 手機版導航列具 `gap-1.5 lg:gap-0 lg:block lg:space-y-1` 與按鈕 `w-auto lg:w-full`。
   - 採購切換列、派工新增列具 `flex-wrap`；卡片標題列具 `flex-wrap gap-2`。
   - `memoModal`、`linkModal`、`eqModal`、`batchEqModal` 具 `max-h-[90vh] overflow-y-auto`。
4. **RULE（control-room.md 工時與派工規則）**
   - 派工與儀表板採用「工作時數 >= 出勤工時」（單位 1h，不可不足、可超標）。
   - 鎖定 `【差假訊息】`、`【出勤訊息】` 為 `0h`；一般工項 `>= 2h`；單日工項無上限。
   - 具備自 `1700` 起算的臨時加班與請假至 `1000` 時段選單。
5. **SEC（公開明文帳密與機敏金鑰掃描）**
   - 確認 `index.html` 與 `login.html` 無寫死的門禁密碼、預設明文帳密或私人 Token。
6. **SYNTAX（內嵌 JavaScript 語法檢查）**
   - 擷取 `index.html` 與 `login.html` 所有內嵌 `<script>` 區塊進行編譯驗證。

## 通過標準

- 輸出摘要必須為 `FAIL: 0`（結束碼 `0`）。
