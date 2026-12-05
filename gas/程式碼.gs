/**
 * 尖山發電廠電機課控制室 — Google Apps Script 後端（程式碼.gs）
 * 對應試算表：尖山電廠電機課控制室（工作表：📅 定檢與例行作業追蹤）
 *
 * 功能：
 * 1. 權限檢核：僅管理員（role === 'admin' 或列於 ADMIN_EMAILS）可使用「同步試算表」與「試算表API」同步寫入 PM定檢萬年曆。
 * 2. PM定檢萬年曆 動態讀取與 CRUD：自動定位「📋 二、每月固定行政例行作業」上方區塊，絕不動到每月行政例行作業與危險津貼人資預報功能。
 * 3. 點選 O（完工）自動記錄完工時間（格式：MM/DD HH:mm，如 12/06 14:30），同步寫入對應月份格與「完成日期」欄；取消 O 切回 V 則自動清除該次完工時間。
 * 4. 設備圖面及庫位：提供 linkDriveImages() 自動比對 Google Drive「尖山電機課備品圖庫」資料夾內的 .jpg 圖片並轉換為可嵌入網頁預覽網址，以及 getEquipments API。
 */

const PM_SHEET_NAME = '📅 定檢與例行作業追蹤';
const EQ_SHEET_NAME = '設備圖面及庫位';
const DRIVE_IMAGE_FOLDER_NAME = '尖山電機課備品圖庫';
const ROUTINE_SECTION_MARKER = '每月固定行政例行作業';
const ADMIN_EMAILS = ['rayyyy23@gmail.com'];
const PM_DATA_START_ROW = 12; // 第 11 列為表頭，第 12 列起為 PM定檢項目
const COL_SEQ = 1;            // A: 項次
const COL_CODE = 2;           // B: PM編號
const COL_PLAN_NO = 3;        // C: 計畫表項次
const COL_NAME = 4;           // D: 檢修項目
const COL_CYCLE = 5;          // E: 週期說明
const COL_RULE_META = 6;      // F: 基準年/週期
const COL_INCLUDED = 7;       // G: 本年度納入(Y/N)
const COL_REQ_CNT = 8;        // H: 本年度應檢次數
const COL_DONE_CNT = 9;       // I: 已完成次數
const COL_MONTH_START = 10;   // J~U (10~21): 1月~12月
const COL_YEAR_STATUS = 22;   // V: 年度狀態
const COL_COMPLETED_DATE = 23;// W: 完成日期
const COL_NOTE = 24;          // X: 備註與跨年度週期說明

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function formatPmTimestamp_(dateObj) {
  const d = dateObj || new Date();
  return Utilities.formatDate(d, 'Asia/Taipei', 'MM/dd HH:mm');
}

function getPmSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(PM_SHEET_NAME);
  if (!sheet) {
    throw new Error('找不到工作表：' + PM_SHEET_NAME);
  }
  return sheet;
}

/**
 * 動態找出 PM定檢項目的最後一列（保證停在「📋 二、每月固定行政例行作業」上方，不影響危險津貼等例行作業）
 */
function findPmSectionEndRow_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < PM_DATA_START_ROW) return PM_DATA_START_ROW - 1;
  const colA = sheet.getRange(PM_DATA_START_ROW, 1, lastRow - PM_DATA_START_ROW + 1, 1).getDisplayValues();
  let boundaryIdx = -1;
  for (let i = 0; i < colA.length; i++) {
    if (String(colA[i][0] || '').indexOf(ROUTINE_SECTION_MARKER) !== -1) {
      boundaryIdx = i;
      break;
    }
  }
  const searchLimit = boundaryIdx >= 0 ? (PM_DATA_START_ROW + boundaryIdx - 1) : lastRow;
  const colB = sheet.getRange(PM_DATA_START_ROW, COL_CODE, Math.max(1, searchLimit - PM_DATA_START_ROW + 1), 1).getDisplayValues();
  let endRow = PM_DATA_START_ROW - 1;
  for (let i = 0; i < colB.length; i++) {
    if (String(colB[i][0] || '').trim()) {
      endRow = PM_DATA_START_ROW + i;
    }
  }
  return endRow;
}

function parseRuleFromRow_(cycleText, metaText) {
  const c = String(cycleText || '').trim();
  const m = String(metaText || '').trim();
  const joined = c + ' ' + m;
  if (joined.indexOf('停辦') !== -1) return { rule: 'harmonic_stop', base: 115, period: 2 };
  if (joined.indexOf('單雙年輪替') !== -1) return { rule: 'parity', base: 116, period: 1 };
  if (joined.indexOf('單數年') !== -1) return { rule: 'odd', base: 115, period: 2 };
  if (joined.indexOf('雙數年') !== -1) return { rule: 'even', base: 116, period: 2 };
  if (joined.indexOf('12年內') !== -1 || joined.indexOf('6年外') !== -1) {
    const bm = joined.match(/基準\s*(\d{3})|\((\d{3})\)/);
    return { rule: 'cgis6', base: bm ? Number(bm[1] || bm[2]) : 116, period: 6 };
  }
  if (joined.indexOf('年度計畫') !== -1) return { rule: 'relay_plan', base: 116, period: 1 };
  if (joined.indexOf('SF6') !== -1) return { rule: 'sf6_rule', base: 116, period: 1 };
  const modMatch = joined.match(/基準\s*(\d{3})\s*\/\s*週期\s*(\d+)/);
  if (modMatch) {
    return { rule: 'mod', base: Number(modMatch[1]), period: Number(modMatch[2]) };
  }
  return { rule: 'fixed', base: 116, period: 1 };
}

function formatRuleMeta_(rule, base, period) {
  if (rule === 'odd') return '單數年 (週期2年)';
  if (rule === 'even') return '雙數年 (週期2年)';
  if (rule === 'parity') return '單雙年輪替';
  if (rule === 'harmonic_stop') return '停辦';
  if (rule === 'cgis6') return '基準' + (base || 116) + ' / 週期6年(12年內檢)';
  if (rule === 'mod') return '基準' + (base || 116) + ' / 週期' + (period || 1) + '年';
  if (rule === 'relay_plan') return '依年度計畫';
  if (rule === 'sf6_rule') return '每年(SF6規則)';
  return '固定每年';
}

function isPmIncludedYear_(rule, base, period, yr) {
  const y = Number(yr);
  if (rule === 'harmonic_stop') return y <= 115;
  if (rule === 'odd') return y % 2 === 1;
  if (rule === 'even') return y % 2 === 0;
  if (rule === 'parity' || rule === 'sf6_rule' || rule === 'relay_plan') return true;
  if (rule === 'mod' || rule === 'cgis6') {
    const b = Number(base || 116);
    const p = Math.max(1, Number(period || 1));
    return y >= b && ((y - b) % p === 0);
  }
  return true;
}

function parseMonthCell_(cellVal, cellNote) {
  const raw = String(cellVal || '').trim();
  if (!raw) return { status: '', completedAt: '' };
  const lines = raw.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  const head = lines[0] || '';
  const status = head.charAt(0).toUpperCase();
  if (status !== 'O' && status !== 'V') return { status: '', completedAt: '' };
  let ts = '';
  if (status === 'O') {
    const tsMatch = (raw + ' ' + String(cellNote || '')).match(/(\d{2}\/\d{2}\s+\d{2}:\d{2})/);
    ts = tsMatch ? tsMatch[1] : '';
  }
  return { status: status, completedAt: ts };
}

function assertAdmin_(payload) {
  const email = String((payload && payload.actorEmail) || '').trim().toLowerCase();
  const role = String((payload && payload.role) || '').trim().toLowerCase();
  const isListedAdmin = ADMIN_EMAILS.some(function (a) { return a.toLowerCase() === email; });
  if (role !== 'admin' && !isListedAdmin) {
    throw new Error('權限不足：僅管理員（role == admin）可使用試算表同步 API。');
  }
}

function getPmSheetForYear_(targetYear) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const mainSheet = getPmSheet_();
  const mainYear = Number(mainSheet.getRange('C3').getValue() || 115);
  const yr = Number(targetYear || mainYear);
  if (yr === mainYear) return mainSheet;
  const archive = ss.getSheetByName('📁 ' + yr + '年定檢存查');
  return archive || mainSheet;
}

function readRoutinesFromSheet_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < PM_DATA_START_ROW) return [];
  const colA = sheet.getRange(1, 1, lastRow, 1).getDisplayValues();
  let markerRow = -1;
  for (let i = 0; i < colA.length; i++) {
    if (String(colA[i][0] || '').indexOf(ROUTINE_SECTION_MARKER) !== -1) {
      markerRow = i + 1;
      break;
    }
  }
  if (markerRow < 0 || markerRow + 2 > lastRow) return [];
  const startRow = markerRow + 2; // markerRow+1 為表頭列
  const vals = sheet.getRange(startRow, 1, lastRow - startRow + 1, 24).getDisplayValues();
  const routines = [];
  for (let i = 0; i < vals.length; i++) {
    const r = vals[i];
    const seq = String(r[0] || '').trim();
    const dueDay = String(r[1] || '').trim();
    const name = String(r[3] || '').trim();
    const status = String(r[6] || '待辦').trim();
    const path = String(r[15] || '').trim();
    if (!name && !dueDay) continue;
    routines.push({
      seq: seq || String(routines.length + 1),
      dueDay: dueDay,
      name: name,
      status: status === '完成' ? '完成' : '待辦',
      path: path
    });
  }
  return routines;
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || 'getPmItems');
    if (action === 'ping') {
      return jsonOut_({ ok: true, title: 'PM定檢萬年曆 API', sheet: PM_SHEET_NAME, version: '2.3' });
    }
    if (action === 'getPmItems') {
      const mainSheet = getPmSheet_();
      const mainYear = Number(mainSheet.getRange('C3').getValue() || 115);
      const targetYear = Number(params.year || mainYear);
      const sheet = getPmSheetForYear_(targetYear);
      const sheetYear = Number(sheet.getRange('C3').getValue() || targetYear);
      const endRow = findPmSectionEndRow_(sheet);
      const routines = readRoutinesFromSheet_(mainSheet);
      if (endRow < PM_DATA_START_ROW) {
        return jsonOut_({ ok: true, year: targetYear, sheetYear: sheetYear, sheetName: sheet.getName(), items: [], routines: routines });
      }
      const rowCount = endRow - PM_DATA_START_ROW + 1;
      const values = sheet.getRange(PM_DATA_START_ROW, 1, rowCount, COL_NOTE).getDisplayValues();
      const notes = sheet.getRange(PM_DATA_START_ROW, COL_MONTH_START, rowCount, 12).getNotes();
      const items = [];

      for (let i = 0; i < values.length; i++) {
        const row = values[i];
        const code = String(row[COL_CODE - 1] || '').trim();
        const name = String(row[COL_NAME - 1] || '').trim();
        if (!code && !name) continue;
        const cycle = String(row[COL_CYCLE - 1] || '每年').trim();
        const meta = parseRuleFromRow_(cycle, row[COL_RULE_META - 1]);
        const schedule = {};
        const completedAt = {};
        const months = [];
        for (let m = 1; m <= 12; m++) {
          const parsed = parseMonthCell_(row[COL_MONTH_START - 1 + (m - 1)], notes[i][m - 1]);
          if (parsed.status) {
            schedule[String(m)] = parsed.status;
            months.push(m);
            if (parsed.status === 'O' && parsed.completedAt) {
              completedAt[String(m)] = parsed.completedAt;
            }
          }
        }
        items.push({
          seq: Number(row[COL_SEQ - 1]) || (items.length + 1),
          code: code,
          name: name,
          cycle: cycle,
          rule: meta.rule,
          base: meta.base,
          period: meta.period,
          months: months,
          schedule: schedule,
          completedAt: completedAt
        });
      }
      return jsonOut_({ ok: true, year: targetYear, sheetYear: sheetYear, sheetName: sheet.getName(), count: items.length, items: items, routines: routines });
    }
    if (action === 'getEquipments') {
      return jsonOut_(handleGetEquipments_());
    }
    return jsonOut_({ ok: false, error: 'Unsupported action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: err.message });
  }
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);
    const action = String(body.action || '');
    assertAdmin_(body);

    const sheet = getPmSheetForYear_(body.year);
    if (action === 'togglePmCell') {
      return jsonOut_(handleTogglePmCell_(sheet, body));
    }
    if (action === 'addPmItem') {
      return jsonOut_(handleAddPmItem_(sheet, body));
    }
    if (action === 'updatePmItem') {
      return jsonOut_(handleUpdatePmItem_(sheet, body));
    }
    if (action === 'deletePmItem') {
      return jsonOut_(handleDeletePmItem_(sheet, body));
    }
    return jsonOut_({ ok: false, error: 'Unsupported action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: err.message });
  }
}

function findRowByCode_(sheet, code) {
  const endRow = findPmSectionEndRow_(sheet);
  if (endRow < PM_DATA_START_ROW) return -1;
  const codes = sheet.getRange(PM_DATA_START_ROW, COL_CODE, endRow - PM_DATA_START_ROW + 1, 1).getDisplayValues();
  const target = String(code || '').trim();
  for (let i = 0; i < codes.length; i++) {
    if (String(codes[i][0] || '').trim() === target) {
      return PM_DATA_START_ROW + i;
    }
  }
  return -1;
}

function refreshRowSummary_(sheet, rowIdx) {
  const vals = sheet.getRange(rowIdx, COL_MONTH_START, 1, 12).getDisplayValues()[0];
  let doneCnt = 0;
  let latestTs = '';
  for (let m = 0; m < 12; m++) {
    const parsed = parseMonthCell_(vals[m], '');
    if (parsed.status === 'O') {
      doneCnt++;
      if (parsed.completedAt) latestTs = parsed.completedAt;
    }
  }
  sheet.getRange(rowIdx, COL_REQ_CNT).setFormula('=COUNTIF(J' + rowIdx + ':U' + rowIdx + ',"V")+COUNTIF(J' + rowIdx + ':U' + rowIdx + ',"O*")');
  sheet.getRange(rowIdx, COL_DONE_CNT).setFormula('=COUNTIF(J' + rowIdx + ':U' + rowIdx + ',"O*")');
  sheet.getRange(rowIdx, COL_YEAR_STATUS).setFormula('=IF(H' + rowIdx + '=0,"⚪ 非本年度/免施作",IF(I' + rowIdx + '>=H' + rowIdx + ',"✅ 已完成",IF(I' + rowIdx + '>0,"⏳ 進行中","🔵 待執行")))');
  sheet.getRange(rowIdx, COL_COMPLETED_DATE).setValue(doneCnt > 0 ? latestTs : '');
}

function handleTogglePmCell_(sheet, body) {
  const rowIdx = findRowByCode_(sheet, body.code);
  if (rowIdx < 0) return { ok: false, error: '找不到 PM編號：' + body.code };
  const month = Number(body.month);
  if (month < 1 || month > 12) return { ok: false, error: '無效月份：' + month };

  const status = String(body.status || '').toUpperCase();
  const cell = sheet.getRange(rowIdx, COL_MONTH_START + month - 1);
  if (status === 'O') {
    const ts = String(body.completedAt || '').trim() || formatPmTimestamp_(new Date());
    cell.setValue('O\n' + ts);
    cell.setNote('完工時間：' + ts);
    refreshRowSummary_(sheet, rowIdx);
    return { ok: true, code: body.code, month: month, status: 'O', completedAt: ts };
  }
  if (status === 'V') {
    cell.setValue('V');
    cell.clearNote();
    refreshRowSummary_(sheet, rowIdx);
    return { ok: true, code: body.code, month: month, status: 'V', completedAt: '' };
  }
  cell.setValue('');
  cell.clearNote();
  refreshRowSummary_(sheet, rowIdx);
  return { ok: true, code: body.code, month: month, status: '', completedAt: '' };
}

function renumberPmRows_(sheet) {
  const endRow = findPmSectionEndRow_(sheet);
  if (endRow < PM_DATA_START_ROW) return;
  const count = endRow - PM_DATA_START_ROW + 1;
  const seqs = [];
  for (let i = 0; i < count; i++) seqs.push([i + 1]);
  sheet.getRange(PM_DATA_START_ROW, COL_SEQ, count, 1).setValues(seqs);
}

function handleAddPmItem_(sheet, body) {
  const item = body.item || body;
  const year = Number(body.year || sheet.getRange('C3').getValue() || 116);
  const endRow = findPmSectionEndRow_(sheet);
  const insertAfter = Math.max(PM_DATA_START_ROW - 1, endRow);
  sheet.insertRowAfter(insertAfter);
  const newRow = insertAfter + 1;

  const inc = isPmIncludedYear_(item.rule || 'fixed', item.base, item.period, year);
  const months = Array.isArray(item.months) ? item.months.map(Number) : [];
  const rowVals = new Array(COL_NOTE).fill('');
  rowVals[COL_SEQ - 1] = newRow - PM_DATA_START_ROW + 1;
  rowVals[COL_CODE - 1] = String(item.code || '').trim();
  rowVals[COL_PLAN_NO - 1] = '動態新增';
  rowVals[COL_NAME - 1] = String(item.name || '').trim();
  rowVals[COL_CYCLE - 1] = String(item.cycle || '每年').trim();
  rowVals[COL_RULE_META - 1] = formatRuleMeta_(item.rule, item.base, item.period);
  rowVals[COL_INCLUDED - 1] = inc ? 'Y' : 'N';
  if (inc) {
    months.forEach(function (m) {
      if (m >= 1 && m <= 12) rowVals[COL_MONTH_START - 1 + (m - 1)] = 'V';
    });
  }
  sheet.getRange(newRow, 1, 1, COL_NOTE).setValues([rowVals]);
  refreshRowSummary_(sheet, newRow);
  renumberPmRows_(sheet);
  return { ok: true, action: 'addPmItem', row: newRow, code: rowVals[COL_CODE - 1] };
}

function handleUpdatePmItem_(sheet, body) {
  const item = body.item || body;
  const rowIdx = findRowByCode_(sheet, body.prevCode || item.code);
  if (rowIdx < 0) return handleAddPmItem_(sheet, body);

  const year = Number(body.year || sheet.getRange('C3').getValue() || 116);
  const inc = isPmIncludedYear_(item.rule || 'fixed', item.base, item.period, year);
  sheet.getRange(rowIdx, COL_CODE).setValue(String(item.code || '').trim());
  sheet.getRange(rowIdx, COL_NAME).setValue(String(item.name || '').trim());
  sheet.getRange(rowIdx, COL_CYCLE).setValue(String(item.cycle || '每年').trim());
  sheet.getRange(rowIdx, COL_RULE_META).setValue(formatRuleMeta_(item.rule, item.base, item.period));
  sheet.getRange(rowIdx, COL_INCLUDED).setValue(inc ? 'Y' : 'N');

  const months = new Set((Array.isArray(item.months) ? item.months : []).map(Number));
  const curVals = sheet.getRange(rowIdx, COL_MONTH_START, 1, 12).getDisplayValues()[0];
  for (let m = 1; m <= 12; m++) {
    const cell = sheet.getRange(rowIdx, COL_MONTH_START + m - 1);
    const parsed = parseMonthCell_(curVals[m - 1], '');
    if (inc && months.has(m)) {
      if (parsed.status !== 'O') cell.setValue('V');
    } else if (!inc || !months.has(m)) {
      if (parsed.status !== 'O') {
        cell.setValue('');
        cell.clearNote();
      }
    }
  }
  refreshRowSummary_(sheet, rowIdx);
  return { ok: true, action: 'updatePmItem', row: rowIdx, code: item.code };
}

function handleDeletePmItem_(sheet, body) {
  const rowIdx = findRowByCode_(sheet, body.code);
  if (rowIdx < 0) return { ok: false, error: '找不到要刪除的 PM編號：' + body.code };
  sheet.deleteRow(rowIdx);
  renumberPmRows_(sheet);
  return { ok: true, action: 'deletePmItem', code: body.code };
}

/**
 * 試算表內手動編輯觸發器：於「PM定檢萬年曆」1~12月輸入 O 自動寫入 MM/DD HH:mm 完工時間；改回 V 則自動清除時間
 */
function onEdit(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  if (sheet.getName() !== PM_SHEET_NAME) return;
  const row = e.range.getRow();
  const col = e.range.getColumn();
  if (row < PM_DATA_START_ROW || col < COL_MONTH_START || col > COL_MONTH_START + 11) return;
  const endRow = findPmSectionEndRow_(sheet);
  if (row > endRow) return; // 絕不介入下方每月固定行政例行作業（含危險津貼申報）

  const raw = String(e.range.getDisplayValue() || '').trim();
  const head = raw.split(/\r?\n/)[0].trim().toUpperCase();
  if (head === 'O' && !/\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(raw)) {
    const ts = formatPmTimestamp_(new Date());
    e.range.setValue('O\n' + ts);
    e.range.setNote('完工時間：' + ts);
  } else if (head === 'V' || head === '') {
    e.range.clearNote();
  }
  refreshRowSummary_(sheet, row);
}

/**
 * 一次性輔助工具：將工作表第 10 列標題更名為「PM定檢萬年曆」（不影響下方例行作業與危險津貼預報）
 */
function renameSheetHeaderToPmCalendar() {
  const sheet = getPmSheet_();
  const titleCell = sheet.getRange('A10');
  const cur = String(titleCell.getDisplayValue() || '');
  if (cur.indexOf('SAP 預防保養定檢萬年曆') !== -1) {
    titleCell.setValue(cur.replace('SAP 預防保養定檢萬年曆', 'PM定檢萬年曆'));
  }
  const codeHeader = sheet.getRange(11, COL_CODE);
  if (String(codeHeader.getDisplayValue() || '').indexOf('SAP') !== -1) {
    codeHeader.setValue('PM定檢編號');
  }
}

/**
 * 遞迴索引指定 Google Drive 資料夾（含子資料夾）內所有檔案，回傳 { 小寫檔名: fileId }
 */
function indexDriveImagesRecursive_(folder, fileMap) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = String(file.getName() || '').trim();
    if (name) {
      fileMap[name.toLowerCase()] = file.getId();
    }
  }
  const subFolders = folder.getFolders();
  while (subFolders.hasNext()) {
    indexDriveImagesRecursive_(subFolders.next(), fileMap);
  }
}

/**
 * 自動轉換 Drive 圖片網址：
 * 搜尋 Google Drive 中名為「尖山電機課備品圖庫」的資料夾，
 * 比對「設備圖面及庫位」工作表中「照片檔名／連結」欄位的 .jpg（支援多張逗號分隔），
 * 自動替換為可直接嵌入網頁顯示的圖片預覽網址：
 *   https://drive.google.com/thumbnail?id=檔案ID&sz=w800
 */
function linkDriveImages() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(EQ_SHEET_NAME);
  if (!sheet) {
    throw new Error('找不到工作表：' + EQ_SHEET_NAME);
  }

  const folders = DriveApp.getFoldersByName(DRIVE_IMAGE_FOLDER_NAME);
  if (!folders.hasNext()) {
    throw new Error('在 Google Drive 找不到資料夾：' + DRIVE_IMAGE_FOLDER_NAME);
  }
  const targetFolder = folders.next();
  const fileMap = {};
  indexDriveImagesRecursive_(targetFolder, fileMap);

  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(7, sheet.getLastColumn());
  if (lastRow < 2) {
    Logger.log('工作表無資料列可轉換。');
    return { ok: true, convertedCells: 0, convertedImages: 0, unmatched: [] };
  }

  // 自動定位「照片檔名／連結」欄位（預設第 7 欄 G 欄）
  const headers = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0];
  let photoCol = 7;
  for (let c = 0; c < headers.length; c++) {
    const h = String(headers[c] || '').trim();
    if (h.indexOf('照片') !== -1 || h.indexOf('圖片') !== -1 || h.indexOf('連結') !== -1) {
      photoCol = c + 1;
      break;
    }
  }

  const range = sheet.getRange(2, photoCol, lastRow - 1, 1);
  const values = range.getDisplayValues();
  let convertedCells = 0;
  let convertedImages = 0;
  const unmatched = [];

  for (let i = 0; i < values.length; i++) {
    const raw = String(values[i][0] || '').trim();
    if (!raw) continue;

    const parts = raw.split(/[,，;\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    let cellChanged = false;
    const outParts = parts.map(function (token) {
      // 已經是網址則保持原樣（可重複安全執行）
      if (/^https?:\/\//i.test(token)) {
        return token;
      }
      const key = token.toLowerCase();
      let fileId = fileMap[key];
      if (!fileId && !/\.(jpg|jpeg|png|webp)$/i.test(key)) {
        fileId = fileMap[key + '.jpg'] || fileMap[key + '.jpeg'] || fileMap[key + '.png'];
      }
      if (fileId) {
        cellChanged = true;
        convertedImages++;
        return 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w800';
      }
      unmatched.push('Row ' + (i + 2) + ': ' + token);
      return token;
    });

    if (cellChanged) {
      values[i][0] = outParts.join(', ');
      convertedCells++;
    }
  }

  if (convertedCells > 0) {
    range.setValues(values);
  }

  const summary = '完成！共索引圖庫檔案 ' + Object.keys(fileMap).length + ' 筆，更新 ' + convertedCells + ' 列（' + convertedImages + ' 張圖片連結）'
    + (unmatched.length > 0 ? '，未比對到 ' + unmatched.length + ' 筆：' + unmatched.slice(0, 10).join('、') : '，全數比對成功。');
  Logger.log(summary);
  try {
    SpreadsheetApp.getUi().alert('尖山電機課備品圖庫轉換完成', summary, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {
    // 非試算表 UI 環境（例如由編輯器直接執行）忽略 UI alert
  }
  return { ok: true, convertedCells: convertedCells, convertedImages: convertedImages, unmatched: unmatched };
}

/**
 * 提供前端網頁即時讀取「設備圖面及庫位」7 欄資料
 */
function handleGetEquipments_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(EQ_SHEET_NAME);
  if (!sheet) {
    return { ok: false, error: '找不到工作表：' + EQ_SHEET_NAME };
  }
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return { ok: true, count: 0, items: [] };
  }
  const values = sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues();
  const items = [];
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    const type = String(r[0] || '').trim();
    const sapNo = String(r[1] || '').trim();
    const name = String(r[2] || '').trim();
    const maker = String(r[3] || '').trim();
    const warehouse = String(r[4] || '').trim();
    const stock = String(r[5] || '').trim();
    const link = String(r[6] || '').trim();
    if (!type && !sapNo && !name) continue;
    const images = link
      ? link.split(/[,，;\n]+/).map(function (s) { return s.trim(); }).filter(function (s) { return /^https?:\/\//i.test(s); })
      : [];
    items.push({
      type: type || '其他電機專用配件',
      sapNo: sapNo,
      name: name,
      maker: maker,
      warehouse: warehouse,
      stock: stock,
      link: link,
      images: images,
      unit: '',
      phase: '',
      isolation: ''
    });
  }
  return { ok: true, count: items.length, items: items };
}

/**
 * 於試算表上方工具列新增快捷選單，方便一鍵執行 linkDriveImages()
 */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('⚡ 電機課工具')
      .addItem('🔗 自動轉換備品圖片網址 (linkDriveImages)', 'linkDriveImages')
      .addItem('📅 更新定檢表頭為 PM定檢萬年曆', 'renameSheetHeaderToPmCalendar')
      .addToUi();
  } catch (e) {}
}

