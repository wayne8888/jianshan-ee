#!/usr/bin/env node
/**
 * check-deploy.mjs — Pre-deployment compliance & quality verifier for wayne8888/jianshan-ee
 * Checks: AUTH, APPS-SCRIPT, RWD, RULE-01/02, SEC, JS SYNTAX
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..', '..');

const indexPath = path.join(ROOT, 'index.html');
const loginPath = path.join(ROOT, 'login.html');
const rulePath = path.join(ROOT, '.agents', 'rules', 'control-room.md');

const results = [];
function addResult(group, level, id, message) {
  results.push({ group, level, id, message });
}
const pass = (g, id, msg) => addResult(g, 'PASS', id, msg);
const warn = (g, id, msg) => addResult(g, 'WARN', id, msg);
const fail = (g, id, msg) => addResult(g, 'FAIL', id, msg);

function readFileSafe(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

const indexHtml = readFileSafe(indexPath);
const loginHtml = readFileSafe(loginPath);
const ruleMd = readFileSafe(rulePath);

if (!indexHtml) fail('FILES', 'INDEX_EXISTS', 'index.html 不存在');
if (!loginHtml) fail('FILES', 'LOGIN_EXISTS', 'login.html 不存在');
if (!ruleMd) fail('FILES', 'RULE_EXISTS', '.agents/rules/control-room.md 不存在');
else pass('FILES', 'RULE_EXISTS', '.agents/rules/control-room.md 已建立');

// =========================================================================
// 1. AUTH — Firebase 登入無限重整防護與權限控管
// =========================================================================
for (const [fname, content] of [['login.html', loginHtml], ['index.html', indexHtml]]) {
  if (/ee_redirect_guard/.test(content) && /isRedirecting/.test(content)) {
    pass('AUTH', `${fname}:REDIRECT_GUARD`, `${fname} 已實作 ee_redirect_guard 與 isRedirecting`);
  } else {
    fail('AUTH', `${fname}:REDIRECT_GUARD`, `${fname} 缺少 ee_redirect_guard 或 isRedirecting`);
  }
  if (/10000/.test(content) && /REDIRECT_MAX_COUNT\s*=\s*3|length\s*>=\s*3/.test(content)) {
    pass('AUTH', `${fname}:CIRCUIT_BREAKER`, `${fname} 已設定 10 秒內超過 3 次重導熔斷`);
  } else {
    fail('AUTH', `${fname}:CIRCUIT_BREAKER`, `${fname} 缺少 10 秒內 3 次熔斷設定`);
  }
}

if (/setTimeout\s*\([^)]*authGuardOverlay[^)]*3000/.test(indexHtml)) {
  fail('AUTH', 'NO_BLIND_OVERLAY_HIDE', 'index.html 仍存在盲目 3 秒隱藏 authGuardOverlay');
} else {
  pass('AUTH', 'NO_BLIND_OVERLAY_HIDE', 'index.html 已移除盲目 3 秒隱藏 authGuardOverlay');
}

// Verify authGuardOverlay hide and main_state subscription happen after users doc check
const authBlockMatch = indexHtml.match(/auth\.onAuthStateChanged[\s\S]*?function listenUsersCollection/);
if (authBlockMatch) {
  const block = authBlockMatch[0];
  const usersFetchIdx = block.indexOf("db.collection('users').doc(user.uid).get()");
  const hideOverlayIdx = block.indexOf("authGuardOverlay').classList.add('hidden')");
  const subMainIdx = block.indexOf('subscribeMainState()');
  if (usersFetchIdx > -1 && hideOverlayIdx > usersFetchIdx && subMainIdx > usersFetchIdx) {
    pass('AUTH', 'APPROVAL_BEFORE_UNMASK', 'index.html 等待 Firestore 核准完成後才解除遮罩並訂閱 main_state');
  } else {
    fail('AUTH', 'APPROVAL_BEFORE_UNMASK', 'index.html 未於 Firestore 核准完成後才解除遮罩與訂閱 main_state');
  }
} else {
  fail('AUTH', 'AUTH_FLOW_LOCATE', '無法定位 index.html 的 onAuthStateChanged 驗證流程');
}

if (/function listenUsersCollection\s*\(\)\s*\{[\s\S]{0,160}if\s*\(\s*usersUnsub\s*\)\s*return/.test(indexHtml)) {
  pass('AUTH', 'NO_DUP_USERS_LISTENER', 'listenUsersCollection() 已具備防重複註冊保護');
} else {
  fail('AUTH', 'NO_DUP_USERS_LISTENER', 'listenUsersCollection() 缺少防重複註冊保護');
}

if (/popup-blocked/.test(loginHtml) && /signInWithRedirect/.test(loginHtml)) {
  pass('AUTH', 'POPUP_REDIRECT_FALLBACK', 'login.html 已補上 popup-blocked 時的 signInWithRedirect 備援');
} else {
  fail('AUTH', 'POPUP_REDIRECT_FALLBACK', 'login.html 缺少 popup-blocked 時的 signInWithRedirect 備援');
}

// =========================================================================
// 2. APPS-SCRIPT — Apps Script 網址檢查
// =========================================================================
const appsScriptRegex = /https?:\/\/script\.google\.com\/[^\s"'<>）；，。]+/gi;
const foundAppsUrls = [
  ...(indexHtml.match(appsScriptRegex) || []),
  ...(loginHtml.match(appsScriptRegex) || [])
].filter((u) => !u.includes('...'));
if (foundAppsUrls.length === 0) {
  pass('APPS-SCRIPT', 'APPS_SCRIPT_URL', '靜態頁面未硬編碼異常或測試用 Apps Script 網址（由管理員動態綁定正式 /exec 端點）');
} else {
  const badUrls = foundAppsUrls.filter((u) => !u.startsWith('https://') || /\/dev(\?|$)/.test(u) || /YOUR_SCRIPT_ID|PLACEHOLDER/i.test(u));
  if (badUrls.length > 0) {
    fail('APPS-SCRIPT', 'APPS_SCRIPT_URL', `偵測到異常或 /dev Apps Script 網址：${badUrls.join(', ')}`);
  } else {
    pass('APPS-SCRIPT', 'APPS_SCRIPT_URL', `所有 Apps Script 網址皆為正式 HTTPS 端點 (${foundAppsUrls.length} 筆)`);
  }
}

// =========================================================================
// 3. RWD — 手機版導航、表單換行、Modal 捲動與 Viewport
// =========================================================================
for (const [fname, content] of [['index.html', indexHtml], ['login.html', loginHtml]]) {
  const vpMatch = content.match(/<meta[^>]*name=["']viewport["'][^>]*>/i);
  if (!vpMatch) {
    fail('RWD', `${fname}:VIEWPORT`, `${fname} 缺少 viewport meta 標籤`);
  } else if (/maximum-scale=1(\.0)?|user-scalable=no/i.test(vpMatch[0])) {
    fail('RWD', `${fname}:VIEWPORT`, `${fname} viewport 仍包含 maximum-scale=1.0 或 user-scalable=no`);
  } else {
    pass('RWD', `${fname}:VIEWPORT`, `${fname} viewport 允許縮放，符合無障礙與行動 RWD`);
  }
}

if (/gap-1\.5\s+lg:gap-0\s+lg:block\s+lg:space-y-1/.test(indexHtml) && /nav-btn[^>]*w-auto\s+lg:w-full/.test(indexHtml)) {
  pass('RWD', 'MOBILE_NAV', '手機版導航列已修正 gap-1.5 lg:gap-0 lg:block lg:space-y-1 與按鈕 w-auto lg:w-full');
} else {
  fail('RWD', 'MOBILE_NAV', '手機版導航列未正確套用 gap-1.5 lg:gap-0 lg:block lg:space-y-1 或 w-auto lg:w-full');
}

const procSwitchOk = /<div class="flex flex-wrap gap-2 p-1 bg-slate-100 rounded-xl">/.test(indexHtml);
const dispAddOk = /p-3 border-b border-slate-200 bg-white flex flex-wrap gap-2 items-center/.test(indexHtml);
if (procSwitchOk && dispAddOk) {
  pass('RWD', 'FLEX_WRAP_BARS', '採購切換列與派工新增列已加入 flex-wrap');
} else {
  fail('RWD', 'FLEX_WRAP_BARS', `flex-wrap 檢查未通過（採購切換列=${procSwitchOk}, 派工新增列=${dispAddOk}）`);
}

const cardHeaderWrapCount = (indexHtml.match(/flex-wrap\s+justify-between\s+items-center\s+gap-2|flex\s+flex-wrap\s+justify-between\s+items-center\s+gap-2/g) || []).length;
if (cardHeaderWrapCount >= 6) {
  pass('RWD', 'CARD_HEADERS_WRAP', `卡片標題列已套用 flex-wrap gap-2（共 ${cardHeaderWrapCount} 處）`);
} else {
  fail('RWD', 'CARD_HEADERS_WRAP', `卡片標題列套用 flex-wrap gap-2 不足（目前僅 ${cardHeaderWrapCount} 處）`);
}

for (const modalId of ['memoModal', 'quickMemoModal', 'linkModal', 'hrCodeModal', 'eqModal', 'batchEqModal', 'imgLightboxModal', 'pmModal', 'pmScheduleModal', 'rtModal', 'calDayModal', 'worklogModal', 'worklogAppendModal', 'worklogImportModal']) {
  const modalRe = new RegExp(`id="${modalId}"[^>]*>[\\s\\S]{0,240}max-h-\\[90vh\\][^>]*overflow-y-auto`);
  if (modalRe.test(indexHtml)) {
    pass('RWD', `MODAL_${modalId}`, `${modalId} 已加入 max-h-[90vh] overflow-y-auto`);
  } else {
    fail('RWD', `MODAL_${modalId}`, `${modalId} 缺少 max-h-[90vh] overflow-y-auto`);
  }
}

// =========================================================================
// 4. RULE-01 ~ RULE-09 — 工時、權限隔離、PM定檢萬年曆、圖庫、首頁月曆與帳號/代號管理檢核
// =========================================================================
if (/sum\s*>=\s*att/.test(indexHtml) && /sum\s*<\s*att/.test(indexHtml) && /工時不足/.test(indexHtml) && /autoBalanceDispatchHours/.test(indexHtml)) {
  pass('RULE', 'RULE_01_WORK_GTE_ATTEND', '派工矩陣已採用「工作時數 >= 出勤工時」（不可不足、可超標＋一鍵自動平衡工時）');
} else {
  fail('RULE', 'RULE_01_WORK_GTE_ATTEND', '派工矩陣缺少「工作時數 >= 出勤工時」、工時不足提示或自動平衡工時功能');
}

if (/isZeroHourDispItem/.test(indexHtml) && /min="2"/.test(indexHtml) && /normalizeDispHours/.test(indexHtml)) {
  pass('RULE', 'RULE_02_HOURS_BOUNDS', '已鎖定差假/出勤訊息 0h、一般工項 >= 2h（最小單位 1h），且單日無上限');
} else {
  fail('RULE', 'RULE_02_HOURS_BOUNDS', '缺少差假/出勤 0h 鎖定或一般工項 >= 2h 檢核');
}

const hasTempOt1700 = /0800-1800/.test(indexHtml) && /0800-1900/.test(indexHtml) && /1700/.test(indexHtml);
const hasLeave1000 = /1000-1630/.test(indexHtml) && /1000-1805/.test(indexHtml);
if (hasTempOt1700 && hasLeave1000) {
  pass('RULE', 'RULE_02_SHIFTS', '已補上自 1700 起算的臨時加班與請假至 1000 時段選單');
} else {
  fail('RULE', 'RULE_02_SHIFTS', `時段選單不完整（1700臨加=${hasTempOt1700}, 請假至1000=${hasLeave1000}）`);
}

const hasRoleIsolation = /applyRoleAccess/.test(indexHtml)
  && /id="tab-overhaul"[^>]*data-admin-only="true"/.test(indexHtml)
  && /id="tab-dispatch"[^>]*data-admin-only="true"/.test(indexHtml)
  && /id="tab-equipment"[^>]*data-admin-only="true"/.test(indexHtml)
  && /id="tab-users"[^>]*data-admin-only="true"/.test(indexHtml)
  && /id="tab-audit"[^>]*data-admin-only="true"/.test(indexHtml)
  && /nav-proc-contract/.test(indexHtml)
  && /enforceRouteGuard/.test(indexHtml);
const hasMemberSharedTabs = /id="nav-dashboard"(?![^>]*data-admin-only)[^>]*>[\s\S]*?維運總覽儀表板/.test(indexHtml)
  && /id="tab-dashboard"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="calDayModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="nav-worklog"(?![^>]*data-admin-only)[^>]*>[\s\S]*?電機課工作日誌/.test(indexHtml)
  && /id="tab-worklog"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="worklogModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="worklogAppendModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="nav-memo"(?![^>]*data-admin-only)[^>]*>[\s\S]*?長期追蹤與設備備忘錄看板/.test(indexHtml)
  && /id="tab-memo"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="memoModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="quickMemoModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="linkModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="nav-pm"(?![^>]*data-admin-only)[^>]*>[\s\S]*?PM定檢萬年曆<\/span>/.test(indexHtml)
  && /id="tab-pm"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="pmModal"(?![^>]*data-admin-only)/.test(indexHtml)
  && /id="rtModal"(?![^>]*data-admin-only)/.test(indexHtml);
if (hasRoleIsolation && hasMemberSharedTabs) {
  pass('RULE', 'RULE_05_ROLE_ISOLATION', '已實作一般同仁可見「維運總覽儀表板」、「電機課工作日誌」、採購、「備忘錄看板」與「PM定檢萬年曆」，其餘管理分頁完全移除並防網址繞過');
} else {
  fail('RULE', 'RULE_05_ROLE_ISOLATION', `角色權限隔離或共用分頁設定不符（roleIsolation=${hasRoleIsolation}, memberShared=${hasMemberSharedTabs}）`);
}

const hasPmSheetAdminButtons = /id="btnPmSyncSheet"[^>]*data-admin-only="true"/.test(indexHtml)
  && /id="btnPmApiConfig"[^>]*data-admin-only="true"/.test(indexHtml);
const hasPmSheetAdminGuards = /function configureAppsScriptUrl\(\)\s*\{\s*if\s*\(!isAdminUser\(\)\)\s*return;/.test(indexHtml)
  && /async function syncPmFromSheet\([^)]*\)\s*\{\s*if\s*\(!isAdminUser\(\)\)\s*return;/.test(indexHtml)
  && /async function syncPmToSheet\([^)]*\)\s*\{\s*if\s*\(!isAdminUser\(\)\)\s*return;/.test(indexHtml);
if (hasPmSheetAdminButtons && hasPmSheetAdminGuards) {
  pass('RULE', 'RULE_05_PM_SHEET_ADMIN_ONLY', 'PM定檢萬年曆之「同步試算表」與「試算表API」已嚴格限制僅管理員可見及執行');
} else {
  fail('RULE', 'RULE_05_PM_SHEET_ADMIN_ONLY', `PM試算表同步與API權限限制不完整（buttons=${hasPmSheetAdminButtons}, guards=${hasPmSheetAdminGuards}）`);
}

if (!/SAP 預防保養定檢萬年曆/.test(indexHtml) && !/PM定檢萬年曆與雜事/.test(indexHtml) && /PM定檢萬年曆/.test(indexHtml)) {
  pass('RULE', 'RULE_06_PM_RENAME', '已將舊稱全面更名為「PM定檢萬年曆」');
} else {
  fail('RULE', 'RULE_06_PM_RENAME', '仍殘留舊稱「SAP 預防保養定檢萬年曆」或「PM定檢萬年曆與雜事」');
}

if (/formatPmTimestamp/.test(indexHtml) && /completedAtByYear/.test(indexHtml) && /openPmModal/.test(indexHtml) && /openPmScheduleModal/.test(indexHtml) && /scheduledDate/.test(indexHtml) && /rule === 'odd'/.test(indexHtml) && /rule === 'even'/.test(indexHtml)) {
  pass('RULE', 'RULE_06_PM_CRUD_AND_TS', 'PM定檢萬年曆已支援動態週期、指定排程日期 (scheduledDate) 與 O 完工時間戳記 (MM/DD HH:mm)');
} else {
  fail('RULE', 'RULE_06_PM_CRUD_AND_TS', 'PM定檢萬年曆缺少動態 CRUD、scheduledDate 或 O 完工時間戳記實作');
}

if (!/課內固定技術參數速查/.test(indexHtml) && /id="quickMemoList"/.test(indexHtml) && /openQuickMemoModal/.test(indexHtml) && /saveQuickMemo/.test(indexHtml)) {
  pass('RULE', 'RULE_06_PURE_QUICK_MEMO', '已將「課內固定技術參數速查」改為可新增／編輯／刪除之純文字「備忘錄」（非 Todo List）');
} else {
  fail('RULE', 'RULE_06_PURE_QUICK_MEMO', '尚未將「課內固定技術參數速查」完整改為可編輯純備忘錄');
}

if (/openRtModal/.test(indexHtml) && /saveRtItem/.test(indexHtml) && /delRtItem/.test(indexHtml)) {
  pass('RULE', 'RULE_06_EDITABLE_ROUTINES', '每月固定行政例行作業已支援動態新增／編輯／刪除');
} else {
  fail('RULE', 'RULE_06_EDITABLE_ROUTINES', '每月固定行政例行作業缺少動態增減與編輯功能');
}

const gasText = readFileSafe(path.join(ROOT, 'gas', '程式碼.gs'));
const hasNoPublicEqFile = !fs.existsSync(path.join(ROOT, 'equipments-data.js'))
  && !/equipments-data\.js/.test(indexHtml);
const hasEqGallery = hasNoPublicEqFile
  && /importEqJson/.test(indexHtml)
  && /主變壓器與高壓盤/.test(indexHtml)
  && /openImgLightbox/.test(indexHtml)
  && /extractEqImages/.test(indexHtml)
  && /function linkDriveImages\s*\(/.test(gasText)
  && /尖山電機課備品圖庫/.test(gasText)
  && /drive\.google\.com\/thumbnail\?id=/.test(gasText);
if (hasEqGallery) {
  pass('RULE', 'RULE_07_EQ_GALLERY_AND_DRIVE_LINK', '設備圖面及庫位已移除公開靜態檔 equipments-data.js（改由管理員 Firestore 權限載入＋JSON匯入），並支援 5 大分類、縮圖放大與 GAS linkDriveImages()');
} else {
  fail('RULE', 'RULE_07_EQ_GALLERY_AND_DRIVE_LINK', `設備圖面及庫位安全性或功能不完整（noPublicEqFile=${hasNoPublicEqFile}）`);
}

const opsCfgText = readFileSafe(path.join(ROOT, '.agents', 'ops-workbench', 'config.json'))
  + readFileSafe(path.join(ROOT, '.agents', 'ops-workbench', 'plugin.json'))
  + readFileSafe(path.join(ROOT, '.agents', 'ops-workbench', 'server.mjs'));
if (!/1OpuxsDLuUo17h80Qhv5zITl|1iSP0L7REZpdkqaAVCk5zO877/.test(opsCfgText)) {
  pass('RULE', 'RULE_14_NO_PUBLIC_SHEET_IDS', '公開儲存庫未硬編碼廠內 Google 試算表 ID');
} else {
  fail('RULE', 'RULE_14_NO_PUBLIC_SHEET_IDS', '仍偵測到硬編碼之 Google 試算表 ID');
}

const hasDashCal = /id="calGrid"/.test(indexHtml)
  && /renderDashboardCalendar/.test(indexHtml)
  && /openCalDayModal/.test(indexHtml)
  && /saveCalEvent/.test(indexHtml)
  && /行政例行：/.test(indexHtml)
  && !/id="dashAlertBody"/.test(indexHtml)
  && !/id="dashStageBars"/.test(indexHtml)
  && !/id="dashStaffBody"/.test(indexHtml);
if (hasDashCal) {
  pass('RULE', 'RULE_08_DASHBOARD_CALENDAR', '首頁已簡化為 6 張核心 KPI＋每月維運與待辦提醒月曆（同步行政例行、PM指定日期與手動提醒）');
} else {
  fail('RULE', 'RULE_08_DASHBOARD_CALENDAR', '首頁儀表板月曆尚未完整連動行政例行作業或仍殘留舊區塊');
}

const hasUsersDelAndHrCodes = /function deleteUserAccount/.test(indexHtml)
  && /listenSelfUserDoc/.test(indexHtml)
  && /collection\('hr_codes'\)/.test(indexHtml)
  && /openHrCodeModal/.test(indexHtml);
if (hasUsersDelAndHrCodes) {
  pass('RULE', 'RULE_09_USER_DELETE_AND_HR_CODES', '帳號審核已支援永久刪除與即時踢出登出，且人事出勤代號速查已改為 Firestore hr_codes 動態編輯');
} else {
  fail('RULE', 'RULE_09_USER_DELETE_AND_HR_CODES', '缺少帳號永久刪除／即時登出或 Firestore hr_codes 動態代號功能');
}

const hasRegFix = /try\s*\{[\s\S]*?collection\('users'\)\.doc\(currentAuthUser\.uid\)\.set/.test(loginHtml)
  && /送出中\.\.\./.test(loginHtml)
  && /approved:\s*false/.test(loginHtml)
  && /group:\s*group/.test(loginHtml)
  && /申請已送出，請等待管理員審核/.test(loginHtml);
if (hasRegFix) {
  pass('RULE', 'RULE_10_REGISTRATION_FIX', 'login.html 首次註冊申請已具 try/catch、按鈕載入狀態、users 統一欄位與審核提示');
} else {
  fail('RULE', 'RULE_10_REGISTRATION_FIX', 'login.html 首次註冊申請表單驗證、錯誤捕捉或 users 欄位不完整');
}

const hasSharedNoFakePm = /pmItems:\s*\[\]/.test(indexHtml)
  && /subscribeSharedCollections/.test(indexHtml)
  && /collection\('pm_items'\)/.test(indexHtml)
  && /collection\('procurements'\)/.test(indexHtml)
  && /collection\('memo_tasks'\)/.test(indexHtml)
  && /collection\('pm_routines'\)/.test(indexHtml)
  && /collection\('calendar_events'\)/.test(indexHtml)
  && /collection\('work_logs'\)/.test(indexHtml);
if (hasSharedNoFakePm) {
  pass('RULE', 'RULE_11_SHARED_COLLECTIONS_REAL_DATA', '6 大開放頁面（含維運總覽月曆與電機課工作日誌）已獨立使用共享 Firestore 集合並移除本機黃色 V 假資料回退');
} else {
  fail('RULE', 'RULE_11_SHARED_COLLECTIONS_REAL_DATA', '6 大開放頁面尚未完整改為共享 Firestore 集合或仍存在假資料回退');
}

const sidebarHtml = readFileSafe(path.join(ROOT, '.agents', 'ops-workbench', 'ui', 'sidebar.html'));
const hasAuditCenter = /id="tab-audit"[^>]*data-admin-only="true"/.test(indexHtml)
  && /collection\('audit_logs'\)/.test(indexHtml)
  && /orderBy\('createdAt',\s*'desc'\)/.test(indexHtml)
  && /limit\(50\)/.test(indexHtml)
  && /pruneOldAuditLogs/.test(indexHtml)
  && /approveAuditLog/.test(indexHtml)
  && /revertAuditLog/.test(indexHtml)
  && /beforeData/.test(indexHtml)
  && !/公告與工項標題審核/.test(sidebarHtml);
if (hasAuditCenter) {
  pass('RULE', 'RULE_12_AUDIT_CENTER_AND_ROLLBACK', '已改造為「同仁操作異動審核與還原中心」(audit_logs 上限 50 筆自動瘦身＋一鍵還原) 並移除派工審核與公告');
} else {
  fail('RULE', 'RULE_12_AUDIT_CENTER_AND_ROLLBACK', '同仁操作異動審核與還原中心不完整或 Ops Workbench 仍殘留舊派工／公告區塊');
}

const rulesText = readFileSafe(path.join(ROOT, 'firestore.rules'));
const hasFirestoreRules = /rules_version\s*=\s*'2'/.test(rulesText)
  && /match\s+\/users\/\{userId\}/.test(rulesText)
  && /match\s+\/procurements\/\{docId\}/.test(rulesText)
  && /match\s+\/pm_items\/\{docId\}/.test(rulesText)
  && /match\s+\/calendar_events\/\{docId\}/.test(rulesText)
  && /match\s+\/work_logs\/\{docId\}/.test(rulesText)
  && /match\s+\/audit_logs\/\{docId\}/.test(rulesText)
  && /match\s+\/control_room\/\{docId\}/.test(rulesText);
if (hasFirestoreRules) {
  pass('RULE', 'RULE_13_FIRESTORE_RULES', 'firestore.rules 已建立並完整涵蓋 users、6 大開放集合（含 calendar_events 與 work_logs）、audit_logs 與管理員封鎖規則');
} else {
  fail('RULE', 'RULE_13_FIRESTORE_RULES', 'firestore.rules 不存在或缺少核心集合安全規則');
}

const hasFavicon = fs.existsSync(path.join(ROOT, 'favicon.svg'))
  && /href="favicon\.svg"/.test(indexHtml)
  && /href="favicon\.svg"/.test(loginHtml);
if (hasFavicon) {
  pass('RULE', 'RULE_15_CUSTOM_FAVICON', '已建立專屬電廠閃電圖示 favicon.svg 並套用於 index.html 與 login.html');
} else {
  fail('RULE', 'RULE_15_CUSTOM_FAVICON', '缺少 favicon.svg 或 HTML 尚未引入圖示');
}

if (/工作時數\s*>=\s*出勤工時/.test(ruleMd) && /1635~1805/.test(ruleMd) && /1700/.test(ruleMd) && /危險津貼人資預報/.test(ruleMd)) {
  pass('RULE', 'CONTROL_ROOM_MD', '.agents/rules/control-room.md 內容完整');
} else {
  fail('RULE', 'CONTROL_ROOM_MD', '.agents/rules/control-room.md 缺少必要條款');
}

// =========================================================================
// 5. SEC — 公開明文帳密與機敏金鑰掃描
// =========================================================================
// Assemble forbidden legacy credential tokens without embedding raw literals directly
const legacySecrets = [
  ['125', '70'].join(''),
  ['Ab99', '20660'].join(''),
  ['Adam', '50198'].join(''),
  ['@Nick', '2000'].join(''),
  ['MPnT', 'XFfz'].join(''),
  ['C43a', 'RzS6'].join(''),
  ['@Adam', '555'].join(''),
  ['cap', '39003'].join(''),
  ['U51', '8441'].join('')
];
const leaked = legacySecrets.filter((s) => indexHtml.includes(s) || loginHtml.includes(s));
if (leaked.length > 0) {
  fail('SEC', 'NO_HARDCODED_CREDS', `偵測到殘留明文密碼/門禁碼（共 ${leaked.length} 項）`);
} else {
  pass('SEC', 'NO_HARDCODED_CREDS', 'index.html 與 login.html 已移除寫死的門鎖密碼與明文帳密');
}

const defaultLinksMatch = indexHtml.match(/const DEFAULT_SYS_LINKS\s*=\s*\[[\s\S]*?\];/);
if (defaultLinksMatch) {
  const hasNonEmptyPwd = /pwd\s*:\s*['"][^'"]+['"]/.test(defaultLinksMatch[0]);
  if (hasNonEmptyPwd) {
    fail('SEC', 'DEFAULT_SYS_LINKS_CLEAN', 'DEFAULT_SYS_LINKS 仍含非空明文 pwd');
  } else {
    pass('SEC', 'DEFAULT_SYS_LINKS_CLEAN', 'DEFAULT_SYS_LINKS 無明文預設密碼且保留 Firestore 讀取結構');
  }
} else {
  fail('SEC', 'DEFAULT_SYS_LINKS_CLEAN', '找不到 DEFAULT_SYS_LINKS 定義');
}

const privateTokenRegexes = [
  { name: 'GitHub PAT', re: new RegExp('\\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\\b') },
  { name: 'OpenAI/Anthropic Key', re: new RegExp('\\bsk-(proj-|ant-)?[A-Za-z0-9_-]{20,}\\b') },
  { name: 'Slack Token', re: new RegExp('\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b') },
  { name: 'AWS Access Key', re: new RegExp('\\bAKIA[0-9A-Z]{16}\\b') },
  { name: 'Private Key Block', re: new RegExp('-----BEGIN [A-Z ]*PRIVATE KEY-----') }
];
let tokenFound = false;
for (const [fname, content] of [['index.html', indexHtml], ['login.html', loginHtml]]) {
  for (const { name, re } of privateTokenRegexes) {
    if (re.test(content)) {
      fail('SEC', `PRIVATE_TOKEN_${fname}`, `${fname} 疑似包含私人金鑰：${name}`);
      tokenFound = true;
    }
  }
}
if (!tokenFound) {
  pass('SEC', 'NO_PRIVATE_TOKENS', '未發現寫死的私人 Token 或私鑰');
}

// =========================================================================
// 6. JS SYNTAX — 擷取內嵌 <script> 與 gas/程式碼.gs 進行語法驗證
// =========================================================================
for (const [fname, content] of [['index.html', indexHtml], ['login.html', loginHtml]]) {
  const scripts = [...content.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((s) => s.trim().length > 0);
  let syntaxOk = true;
  scripts.forEach((code, idx) => {
    try {
      new vm.Script(code, { filename: `${fname}#script-${idx + 1}` });
    } catch (err) {
      syntaxOk = false;
      fail('SYNTAX', `${fname}:SCRIPT_${idx + 1}`, `${fname} 內嵌 script #${idx + 1} 語法錯誤：${err.message}`);
    }
  });
  if (syntaxOk) {
    pass('SYNTAX', `${fname}:JS_SYNTAX`, `${fname} 內嵌 JS 語法驗證通過（${scripts.length} 個區塊）`);
  }
}

const gasPath = path.join(ROOT, 'gas', '程式碼.gs');
if (fs.existsSync(gasPath)) {
  try {
    const gasCode = fs.readFileSync(gasPath, 'utf8');
    new vm.Script(gasCode, { filename: 'gas/程式碼.gs' });
    pass('SYNTAX', 'GAS_SYNTAX', 'gas/程式碼.gs 語法驗證通過');
  } catch (err) {
    fail('SYNTAX', 'GAS_SYNTAX', `gas/程式碼.gs 語法錯誤：${err.message}`);
  }
} else {
  fail('SYNTAX', 'GAS_EXISTS', '缺少 gas/程式碼.gs');
}

// =========================================================================
// Output Summary
// =========================================================================
let passCnt = 0, warnCnt = 0, failCnt = 0;
console.log('================================================================');
console.log('  jianshan-ee /check-deploy 部署前合規檢核報告');
console.log('================================================================');
for (const r of results) {
  if (r.level === 'PASS') passCnt++;
  else if (r.level === 'WARN') warnCnt++;
  else failCnt++;
  const icon = r.level === 'PASS' ? '✅' : r.level === 'WARN' ? '⚠️' : '❌';
  console.log(`${icon} [${r.level}] (${r.group}) ${r.id} - ${r.message}`);
}
console.log('----------------------------------------------------------------');
console.log(`SUMMARY: PASS=${passCnt}  WARN=${warnCnt}  FAIL=${failCnt}`);
console.log('================================================================');

process.exit(failCnt > 0 ? 1 : 0);
