/**
 * 尖山發電廠電機課控制室 — Google Apps Script 後端（程式碼.gs）
 * 對應試算表：尖山電廠電機課控制室（工作表：📅 定檢與例行作業追蹤）
 *
 * 功能：
 * 1. 權限檢核：僅管理員（role === 'admin' 或列於 ADMIN_EMAILS）可使用「同步試算表」與「試算表API」同步寫入 PM定檢萬年曆。
 * 2. PM定檢萬年曆 動態讀取與 CRUD：自動定位「📋 二、每月固定行政例行作業」上方區塊，絕不動到每月行政例行作業與危險津貼人資預報功能。
 * 3. 點選 O（完工）自動記錄完工時間（格式：MM/DD HH:mm，如 12/06 14:30），同步寫入對應月份格與「完成日期」欄；取消 O 切回 V 則自動清除該次完工時間。
 * 4. 設備圖面及庫位：提供 linkDriveImages() 自動比對 Google Drive「尖山電機課備品圖庫」資料夾內的 .jpg 圖片並轉換為可嵌入網頁預覽網址，以及 getEquipments / upsertEquipment / deleteEquipment / syncEquipments 雙向同步 API。
 * 5. 全課共用 Google 日曆串接：提供 initSharedCalendar、getCalendarInfo、syncCalendarEvents（支援單筆即時同步與整月防重複完整同步），讓全課同仁一鍵「新增至 Google 日曆」追蹤。
 */

const PM_SHEET_NAME = '📅 定檢與例行作業追蹤';
const EQ_SHEET_NAME = '設備圖面及庫位';
const DRIVE_IMAGE_FOLDER_NAME = '尖山電機課備品圖庫';
const SHARED_CALENDAR_NAME = '尖山電廠電機課維運提醒日曆';
const SHARED_CALENDAR_ID = ''; // 選填：可留空由系統自動建立並記錄於 ScriptProperties，或直接填入既有 Google 日曆 ID（如 xxx@group.calendar.google.com）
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

function jsonOut_(obj, callbackName) {
  const jsonText = JSON.stringify(obj);
  const cb = String(callbackName || '').trim();
  if (cb && /^[A-Za-z_$][A-Za-z0-9_$.]{0,60}$/.test(cb)) {
    return ContentService
      .createTextOutput(cb + '(' + jsonText + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(jsonText)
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

function doGet(e) {
  const params = (e && e.parameter) || {};
  const cb = params.callback || '';
  try {
    const action = String(params.action || 'getPmItems');
    if (action === 'ping') {
      return jsonOut_({ ok: true, title: 'PM定檢萬年曆、設備圖庫與 Google 日曆 API', sheet: PM_SHEET_NAME, eqSheet: EQ_SHEET_NAME, version: '2.5' }, cb);
    }
    if (action === 'getCalendarInfo') {
      return jsonOut_(handleGetCalendarInfo_(params.calendarId || ''), cb);
    }
    if (action === 'getPmItems') {
      const sheet = getPmSheet_();
      const targetYear = Number(params.year || sheet.getRange('C3').getValue() || 116);
      const endRow = findPmSectionEndRow_(sheet);
      if (endRow < PM_DATA_START_ROW) {
        return jsonOut_({ ok: true, year: targetYear, items: [] }, cb);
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
      return jsonOut_({ ok: true, year: targetYear, count: items.length, items: items }, cb);
    }
    if (action === 'getEquipments') {
      return jsonOut_(handleGetEquipments_(), cb);
    }
    return jsonOut_({ ok: false, error: 'Unsupported action: ' + action }, cb);
  } catch (err) {
    return jsonOut_({ ok: false, error: err.message }, cb);
  }
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);
    const action = String(body.action || '');
    assertAdmin_(body);

    if (action === 'initSharedCalendar') {
      return jsonOut_(handleInitSharedCalendar_(body));
    }
    if (action === 'syncCalendarEvents') {
      return jsonOut_(handleSyncCalendarEvents_(body));
    }
    if (action === 'syncCalendarAcl') {
      return jsonOut_(handleSyncCalendarAcl_(body));
    }
    if (action === 'upsertEquipment') {
      return jsonOut_(handleUpsertEquipment_(body));
    }
    if (action === 'deleteEquipment') {
      return jsonOut_(handleDeleteEquipment_(body));
    }
    if (action === 'syncEquipments') {
      return jsonOut_(handleSyncEquipments_(body));
    }

    const sheet = getPmSheet_();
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
  let reqCnt = 0;
  let doneCnt = 0;
  let latestTs = '';
  for (let m = 0; m < 12; m++) {
    const parsed = parseMonthCell_(vals[m], '');
    if (parsed.status === 'V' || parsed.status === 'O') reqCnt++;
    if (parsed.status === 'O') {
      doneCnt++;
      if (parsed.completedAt) latestTs = parsed.completedAt;
    }
  }
  sheet.getRange(rowIdx, COL_REQ_CNT).setValue(reqCnt);
  sheet.getRange(rowIdx, COL_DONE_CNT).setValue(doneCnt);
  sheet.getRange(rowIdx, COL_YEAR_STATUS).setValue(
    reqCnt === 0 ? '⚪ 免檢' : (doneCnt >= reqCnt ? '✅ 完工' : '⏳ 進行中')
  );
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
 * 同時為「<SAP編號>_<設備名稱>(_<序號>).ext」格式自動建立「<SAP編號>(_<序號>).ext」相容別名，
 * 讓試算表內只填 SAP 編號檔名時依然可精準比對。
 */
function indexDriveImagesRecursive_(folder, fileMap, fileList) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = String(file.getName() || '').trim();
    if (name) {
      const id = file.getId();
      const lower = name.toLowerCase();
      fileMap[lower] = id;
      if (Array.isArray(fileList)) fileList.push(file);

      const extMatch = name.match(/(\.[^.]+)$/);
      const ext = extMatch ? extMatch[1].toLowerCase() : '';
      const stem = ext ? name.slice(0, name.length - ext.length) : name;
      // 若檔名已含設備名稱（如 CP675001045_保險絲 電力熔絲_2.jpg），額外建立 CP675001045_2.jpg 別名
      const prefMatch = stem.match(/^([A-Za-z0-9-]+)_(.+?)(?:_(\d+))?$/);
      if (prefMatch && !/^\d+$/.test(prefMatch[2])) {
        const sapAlias = (prefMatch[1] + (prefMatch[3] ? '_' + prefMatch[3] : '') + ext).toLowerCase();
        if (!fileMap[sapAlias]) fileMap[sapAlias] = id;
      }
    }
  }
  const subFolders = folder.getFolders();
  while (subFolders.hasNext()) {
    indexDriveImagesRecursive_(subFolders.next(), fileMap, fileList);
  }
}

/**
 * 從 SAP「品名與規格」精簡出乾淨可讀、適合 Google Drive 與 Windows 檔名的短設備名稱
 */
function cleanEquipShortNameForDrive_(rawName) {
  let s = String(rawName || '').trim();
  if (!s) return '';
  if (/[\u4e00-\u9fff]/.test(s)) {
    const enDupRe = /\s+(?:BREAKER|BUSHING|TRANSFORMER|GAUGE|RELAY|SWITCH|FUSE|MOTOR|PUMP|VALVE|SENSOR|COIL|FILTER|CONTACTOR|THERMOSTAT|THERMOMETER|TRANSISTOR|THYRISTOR|HEATER|BEARING|SEAL|GASKET|CABLE|LAMP|INDICATOR|METER|AMMETER|VOLTMETER|TIMER|CAPACITOR|RESISTOR|DIODE|RECTIFIER|INVERTER|REGULATOR|GOVERNOR|ACTUATOR|SOLENOID|TRANSDUCER|TRANSMITTER|MODULE|BOARD|CARD|CONTROLLER|CONTROL|SUPPRESSION|CONNECTOR|TERMINAL|PLUG|SOCKET|FAN|BLOWER|COOLER|ELEMENT|CARTRIDGE|KIT|ASSY|ASSEMBLY|POTENTIAL|CURRENT|GENERATOR|STARTER|EXCITATION|INSULATOR|ARRESTER|LIMIT|PUSH|BUTTON|SELECTOR|LIGHT|BATTERY|CHARGER|POWER|SUPPLY|DETECTOR|PROBE|TUBE|HOSE|BELT|COUPLING|GEAR|SHAFT|SPRING|BRUSH|HOLDER|PACKING|RING|BOLT|NUT|WASHER|PIPE|FITTING|FLANGE|PLATE|COVER|BOX|PANEL|CABINET|RACK|UNIT|DEVICE|PARTS?|SPARE|TOOL|OIL|GREASE|CLEANER|TAPE|WIRE)\b/i;
    const m = s.match(enDupRe);
    if (m && m.index >= 4 && /[\u4e00-\u9fff]/.test(s.slice(0, m.index))) {
      s = s.slice(0, m.index).trim();
    }
  }
  s = s.replace(/[\/\\:*?"<>|]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s_\-\.]+|[\s_\-\.]+$/g, '');
  const words = s.split(' ');
  if (words.length >= 2 && words.length % 2 === 0) {
    const half = words.length / 2;
    if (words.slice(0, half).join(' ').toUpperCase() === words.slice(half).join(' ').toUpperCase()) {
      s = words.slice(0, half).join(' ');
    }
  }
  s = s.replace(/\b(.{4,}?)\s+\1$/i, '$1').trim();
  if (s.length > 38) s = s.slice(0, 38).replace(/[\s_\-\.]+$/g, '');
  return s;
}

/**
 * 批次幫「尖山電機課備品圖庫」中僅有 SAP 物料編號的圖片檔補上設備名稱：
 *   例：CP675001045.jpg -> CP675001045_保險絲 電力熔絲.jpg
 *       CR259000871_2.jpg -> CR259000871_變壓器 二期海水電動閥 PV220V SV0-10-25V_2.jpg
 * （重新命名不影響 Google Drive 檔案 ID，既有縮圖與連結維持有效）
 */
function renameDriveImagesWithEquipName() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(EQ_SHEET_NAME);
  if (!sheet) throw new Error('找不到工作表：' + EQ_SHEET_NAME);

  const folders = DriveApp.getFoldersByName(DRIVE_IMAGE_FOLDER_NAME);
  if (!folders.hasNext()) throw new Error('在 Google Drive 找不到資料夾：' + DRIVE_IMAGE_FOLDER_NAME);
  const targetFolder = folders.next();

  const lastRow = sheet.getLastRow();
  const bySap = {};
  const byFileId = {};
  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues();
    for (let i = 0; i < values.length; i++) {
      const sap = String(values[i][1] || '').trim();
      const name = String(values[i][2] || '').trim();
      const link = String(values[i][6] || '').trim();
      const rec = { sap: sap, name: name };
      if (sap) bySap[sap.toUpperCase()] = rec;
      const idMatches = link.match(/[?&]id=([A-Za-z0-9_-]+)/g) || [];
      for (let j = 0; j < idMatches.length; j++) {
        const id = idMatches[j].replace(/^[?&]id=/, '');
        byFileId[id] = rec;
      }
    }
  }

  const fileList = [];
  indexDriveImagesRecursive_(targetFolder, {}, fileList);
  let renamed = 0;
  let skipped = 0;
  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const oldName = String(file.getName() || '').trim();
    const extMatch = oldName.match(/(\.[^.]+)$/);
    const ext = extMatch ? extMatch[1] : '.jpg';
    const stem = extMatch ? oldName.slice(0, oldName.length - ext.length) : oldName;
    const pureSapMatch = stem.match(/^([A-Za-z0-9-]+?)(?:_(\d+))?$/);
    if (!pureSapMatch) {
      skipped++;
      continue;
    }
    const sapGuess = pureSapMatch[1];
    const idxSuffix = pureSapMatch[2] ? '_' + pureSapMatch[2] : '';
    const rec = byFileId[file.getId()] || bySap[sapGuess.toUpperCase()];
    if (!rec || !rec.name) {
      skipped++;
      continue;
    }
    const shortName = cleanEquipShortNameForDrive_(rec.name);
    if (!shortName) {
      skipped++;
      continue;
    }
    const newName = (rec.sap || sapGuess) + '_' + shortName + idxSuffix + ext;
    if (newName !== oldName) {
      file.setName(newName);
      renamed++;
    } else {
      skipped++;
    }
  }

  const summary = '完成！已為 ' + renamed + ' 個備品圖庫檔案補上設備名稱（略過 ' + skipped + ' 個已有名稱或無對應資料之檔案）。';
  Logger.log(summary);
  try {
    SpreadsheetApp.getUi().alert('備品圖庫檔名補齊完成', summary, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {}
  return { ok: true, renamed: renamed, skipped: skipped };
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

function getEqSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(EQ_SHEET_NAME);
  if (!sheet) {
    throw new Error('找不到工作表：' + EQ_SHEET_NAME);
  }
  return sheet;
}

function normalizeEqLinkForSheet_(rawLink) {
  const raw = String(rawLink || '').trim();
  if (!raw) return '';
  const tokens = raw.split(/[,，;\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  const out = [];
  const seen = {};
  for (let i = 0; i < tokens.length; i++) {
    let t = tokens[i];
    const mFile = t.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/i);
    const mOpen = !mFile ? t.match(/drive\.google\.com\/open\?[^#]*\bid=([A-Za-z0-9_-]+)/i) : null;
    if (mFile) {
      t = 'https://drive.google.com/thumbnail?id=' + mFile[1] + '&sz=w800';
    } else if (mOpen) {
      t = 'https://drive.google.com/thumbnail?id=' + mOpen[1] + '&sz=w800';
    }
    if (!seen[t]) {
      seen[t] = true;
      out.push(t);
    }
  }
  return out.join(', ');
}

function buildEqSheetRow_(item) {
  const it = item || {};
  const rawLink = String(it.link || '').trim() || (Array.isArray(it.images) ? it.images.join(', ') : '');
  return [
    String(it.type || '其他電機專用配件').trim() || '其他電機專用配件',
    String(it.sapNo || '').trim(),
    String(it.name || '').trim(),
    String(it.maker || '').trim(),
    String(it.warehouse || '').trim(),
    String(it.stock || '').trim(),
    normalizeEqLinkForSheet_(rawLink)
  ];
}

function findEqRowIndexInRows_(rows, criteria) {
  const c = criteria || {};
  const prevSap = String(c.prevSapNo || '').trim().toUpperCase();
  const curSap = String(c.sapNo || '').trim().toUpperCase();
  const prevName = String(c.prevName || '').trim();
  const curName = String(c.name || '').trim();
  const prevWare = String(c.prevWarehouse || '').trim();
  const curWare = String(c.warehouse || '').trim();

  if (prevSap) {
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][1] || '').trim().toUpperCase() === prevSap) return i;
    }
  }
  if (curSap && curSap !== prevSap) {
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][1] || '').trim().toUpperCase() === curSap) return i;
    }
  }
  const targetNames = [];
  if (prevName) targetNames.push(prevName);
  if (curName && curName !== prevName) targetNames.push(curName);
  const targetWares = [];
  if (prevWare) targetWares.push(prevWare);
  if (curWare && curWare !== prevWare) targetWares.push(curWare);

  if (targetNames.length > 0 && targetWares.length > 0) {
    for (let i = 0; i < rows.length; i++) {
      const rName = String(rows[i][2] || '').trim();
      const rWare = String(rows[i][4] || '').trim();
      if (targetNames.indexOf(rName) !== -1 && targetWares.indexOf(rWare) !== -1) return i;
    }
  }
  if (!prevSap && !curSap && targetNames.length > 0) {
    for (let i = 0; i < rows.length; i++) {
      const rName = String(rows[i][2] || '').trim();
      if (targetNames.indexOf(rName) !== -1) return i;
    }
  }
  return -1;
}

/**
 * 單筆新增或更新「設備圖面及庫位」工作表列（平台即時雙向寫回）
 */
function handleUpsertEquipment_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getEqSheet_();
    const item = (body && body.item) ? body.item : (body || {});
    const rowVals = buildEqSheetRow_(item);
    if (!rowVals[2] && !rowVals[1]) {
      return { ok: false, error: '品名與規格或 SAP 物料編號不可皆為空白' };
    }
    const lastRow = sheet.getLastRow();
    const rows = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues() : [];
    const idx = findEqRowIndexInRows_(rows, {
      prevSapNo: body && body.prevSapNo,
      sapNo: rowVals[1],
      prevName: body && body.prevName,
      name: rowVals[2],
      prevWarehouse: body && body.prevWarehouse,
      warehouse: rowVals[4]
    });
    if (idx >= 0) {
      const sheetRow = idx + 2;
      sheet.getRange(sheetRow, 1, 1, 7).setValues([rowVals]);
      SpreadsheetApp.flush();
      return { ok: true, action: 'upsertEquipment', mode: 'updated', row: sheetRow, sapNo: rowVals[1], name: rowVals[2], link: rowVals[6] };
    }
    const newRow = Math.max(2, lastRow + 1);
    sheet.getRange(newRow, 1, 1, 7).setValues([rowVals]);
    SpreadsheetApp.flush();
    return { ok: true, action: 'upsertEquipment', mode: 'added', row: newRow, sapNo: rowVals[1], name: rowVals[2], link: rowVals[6] };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 單筆刪除「設備圖面及庫位」工作表列（平台即時雙向刪除）
 */
function handleDeleteEquipment_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = getEqSheet_();
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) {
      return { ok: true, action: 'deleteEquipment', deleted: false, row: -1 };
    }
    const rows = sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues();
    const idx = findEqRowIndexInRows_(rows, {
      sapNo: body && body.sapNo,
      name: body && body.name,
      warehouse: body && body.warehouse
    });
    if (idx >= 0) {
      const sheetRow = idx + 2;
      sheet.deleteRow(sheetRow);
      SpreadsheetApp.flush();
      return { ok: true, action: 'deleteEquipment', deleted: true, row: sheetRow, sapNo: String((body && body.sapNo) || '') };
    }
    return { ok: true, action: 'deleteEquipment', deleted: false, row: -1, message: '試算表未找到對應列（已視為同步刪除）' };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 批次雙向同步「設備圖面及庫位」：
 * 先套用平台端待寫回之刪除（deletes）與新增／修改（upserts），再回傳試算表最新完整清單供平台合併。
 */
function handleSyncEquipments_(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getEqSheet_();
    const upserts = Array.isArray(body && body.upserts) ? body.upserts : [];
    const deletes = Array.isArray(body && body.deletes) ? body.deletes : [];

    let lastRow = sheet.getLastRow();
    let rows = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, 7).getDisplayValues() : [];

    // 1. 先套用平台待刪除紀錄（由底部往上刪避免列號位移）
    let deletedInSheet = 0;
    if (deletes.length > 0 && rows.length > 0) {
      const deleteIndicesMap = {};
      for (let d = 0; d < deletes.length; d++) {
        const del = deletes[d] || {};
        const idx = findEqRowIndexInRows_(rows, {
          sapNo: del.sapNo,
          name: del.name,
          warehouse: del.warehouse
        });
        if (idx >= 0) {
          deleteIndicesMap[idx] = true;
        }
      }
      const deleteIndices = Object.keys(deleteIndicesMap)
        .map(function (k) { return Number(k); })
        .sort(function (a, b) { return b - a; });
      for (let i = 0; i < deleteIndices.length; i++) {
        const idx = deleteIndices[i];
        sheet.deleteRow(idx + 2);
        rows.splice(idx, 1);
        deletedInSheet++;
      }
    }

    // 2. 再套用平台待新增／修改紀錄（先更新既有列，找不到再批次附加於表尾）
    let updatedInSheet = 0;
    const dirtyRowIndices = {};
    const rowsToAppend = [];

    for (let u = 0; u < upserts.length; u++) {
      const entry = upserts[u] || {};
      const item = entry.item || entry;
      const rowVals = buildEqSheetRow_(item);
      if (!rowVals[2] && !rowVals[1]) continue;

      const idx = findEqRowIndexInRows_(rows, {
        prevSapNo: entry.prevSapNo,
        sapNo: rowVals[1],
        prevName: entry.prevName,
        name: rowVals[2],
        prevWarehouse: entry.prevWarehouse,
        warehouse: rowVals[4]
      });

      if (idx >= 0) {
        rows[idx] = rowVals;
        dirtyRowIndices[idx] = true;
        updatedInSheet++;
      } else {
        // 避免同批次 upserts 出現重複 SAP 料號被重複附加
        const dupAppendIdx = findEqRowIndexInRows_(rowsToAppend, {
          sapNo: rowVals[1],
          name: rowVals[2],
          warehouse: rowVals[4]
        });
        if (dupAppendIdx >= 0) {
          rowsToAppend[dupAppendIdx] = rowVals;
        } else {
          rowsToAppend.push(rowVals);
        }
      }
    }

    const dirtyList = Object.keys(dirtyRowIndices).map(function (k) { return Number(k); }).sort(function (a, b) { return a - b; });
    if (dirtyList.length > 0 && rows.length > 0) {
      if (dirtyList.length <= 30) {
        for (let i = 0; i < dirtyList.length; i++) {
          const idx = dirtyList[i];
          sheet.getRange(idx + 2, 1, 1, 7).setValues([rows[idx]]);
        }
      } else {
        sheet.getRange(2, 1, rows.length, 7).setValues(rows);
      }
    }

    if (rowsToAppend.length > 0) {
      const appendStartRow = Math.max(2, rows.length + 2);
      sheet.getRange(appendStartRow, 1, rowsToAppend.length, 7).setValues(rowsToAppend);
    }

    if (deletedInSheet > 0 || updatedInSheet > 0 || rowsToAppend.length > 0) {
      SpreadsheetApp.flush();
    }

    // 3. 回傳最新完整試算表清冊供平台合併（保留試算表端他人更新）
    const latest = handleGetEquipments_();
    if (!latest || !latest.ok) {
      return latest || { ok: false, error: '無法讀取同步後試算表資料' };
    }
    return {
      ok: true,
      action: 'syncEquipments',
      updatedInSheet: updatedInSheet,
      addedInSheet: rowsToAppend.length,
      deletedInSheet: deletedInSheet,
      count: latest.count,
      items: latest.items
    };
  } finally {
    lock.releaseLock();
  }
}

// =========================================================================
// 全課共用 Google 日曆串接（CalendarApp）
// =========================================================================

function parseYmdDate_(ymdStr) {
  const m = String(ymdStr || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);
}

function addDays_(dateObj, days) {
  return new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate() + Number(days || 0), 0, 0, 0);
}

function formatYmd_(dateObj) {
  return Utilities.formatDate(dateObj, 'Asia/Taipei', 'yyyy-MM-dd');
}

function buildCalendarLinks_(calendarId) {
  const id = String(calendarId || '').trim();
  if (!id) return { subscribeUrl: '', embedUrl: '' };
  return {
    subscribeUrl: 'https://calendar.google.com/calendar/render?cid=' + encodeURIComponent(id),
    embedUrl: 'https://calendar.google.com/calendar/embed?src=' + encodeURIComponent(id) + '&ctz=Asia%2FTaipei'
  };
}

function getOrCreateSharedCalendar_(explicitId, createIfMissing, customName) {
  const props = PropertiesService.getScriptProperties();
  const targetName = String(customName || props.getProperty('SHARED_CALENDAR_NAME') || SHARED_CALENDAR_NAME).trim() || SHARED_CALENDAR_NAME;
  const candidateId = String(explicitId || SHARED_CALENDAR_ID || props.getProperty('SHARED_CALENDAR_ID') || '').trim();

  let cal = null;
  let created = false;
  if (candidateId) {
    cal = CalendarApp.getCalendarById(candidateId);
    if (!cal && explicitId) {
      throw new Error('找不到指定的 Google 日曆 ID（請確認該日曆屬於目前 Apps Script 執行帳號或已授與變更權限）：' + candidateId);
    }
  }
  if (!cal && createIfMissing) {
    const existingList = CalendarApp.getCalendarsByName(targetName);
    if (existingList && existingList.length > 0) {
      cal = existingList[0];
    } else {
      cal = CalendarApp.createCalendar(targetName, {
        summary: '尖山發電廠電機課維運及管理平台自動同步之全課共用日曆（PM定檢、行政例行、採購交貨／開標、手動提醒事項）',
        timeZone: 'Asia/Taipei',
        color: '#0284c7'
      });
      created = true;
    }
  }
  if (!cal) {
    return {
      ok: true,
      configured: false,
      calendar: null,
      calendarId: '',
      name: targetName,
      subscribeUrl: '',
      embedUrl: '',
      created: false
    };
  }
  const calId = cal.getId();
  const calName = cal.getName() || targetName;
  props.setProperty('SHARED_CALENDAR_ID', calId);
  props.setProperty('SHARED_CALENDAR_NAME', calName);
  const links = buildCalendarLinks_(calId);
  return {
    ok: true,
    configured: true,
    calendar: cal,
    calendarId: calId,
    name: calName,
    subscribeUrl: links.subscribeUrl,
    embedUrl: links.embedUrl,
    created: created
  };
}

function handleGetCalendarInfo_(explicitId) {
  const info = getOrCreateSharedCalendar_(explicitId, false, '');
  return {
    ok: true,
    configured: info.configured,
    calendarId: info.calendarId,
    name: info.name,
    subscribeUrl: info.subscribeUrl,
    embedUrl: info.embedUrl
  };
}

function handleInitSharedCalendar_(body) {
  const explicitId = String((body && body.calendarId) || '').trim();
  const customName = String((body && body.calendarName) || '').trim();
  const info = getOrCreateSharedCalendar_(explicitId, true, customName);
  return {
    ok: true,
    configured: true,
    created: info.created,
    calendarId: info.calendarId,
    name: info.name,
    subscribeUrl: info.subscribeUrl,
    embedUrl: info.embedUrl
  };
}

function retryCalendarOp_(fn) {
  const waits = [1000, 2200, 4000];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    try {
      return fn();
    } catch (err) {
      const msg = String((err && err.message) || err || '');
      const isRateLimit = /too many times|rate\s*limit|429|503|backendError|quota/i.test(msg);
      if (!isRateLimit || attempt === waits.length) {
        throw err;
      }
      Utilities.sleep(waits[attempt]);
    }
  }
}

function getCalendarApiColorId_(kind, status, cat) {
  const k = String(kind || '');
  const c = String(cat || '');
  if (k === 'pm') return String(status || '').toUpperCase() === 'O' ? '10' : '6';
  if (k === 'routine') return '7';
  if (k === 'overhaul') return '3';
  if (k === 'proc' || k === 'proc_bid') return '11';
  if (k === 'manual') {
    if (c.indexOf('停電') !== -1) return '11';
    if (c.indexOf('試驗') !== -1) return '3';
    if (c.indexOf('交辦') !== -1) return '7';
    return '9';
  }
  return '9';
}

function getApiEventJianshanUid_(ev) {
  try {
    if (ev && ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.jianshan_uid) {
      return String(ev.extendedProperties.private.jianshan_uid);
    }
  } catch (e) {}
  const desc = String((ev && ev.description) || '');
  const m = desc.match(/\[jianshan-uid:([^\]]+)\]/);
  return m ? m[1] : '';
}

function listCalendarApiEvents_(calId, startYmd, endExclusiveYmd) {
  const out = [];
  let pageToken = null;
  do {
    const params = {
      timeMin: startYmd + 'T00:00:00+08:00',
      timeMax: endExclusiveYmd + 'T00:00:00+08:00',
      singleEvents: true,
      maxResults: 2500
    };
    if (pageToken) params.pageToken = pageToken;
    const resp = retryCalendarOp_(function () {
      return Calendar.Events.list(calId, params);
    });
    if (resp && Array.isArray(resp.items)) {
      for (let i = 0; i < resp.items.length; i++) {
        out.push(resp.items[i]);
      }
    }
    pageToken = (resp && resp.nextPageToken) || null;
  } while (pageToken);
  return out;
}

function upsertSingleApiEvent_(calId, existingEv, item) {
  const uid = String(item.uid || '').trim();
  const title = String(item.title || '').trim();
  const startDt = parseYmdDate_(item.startDate);
  const rawEndDt = parseYmdDate_(item.endDate || item.startDate);
  if (!uid || !title || !startDt) return 'skipped';
  const endDt = (rawEndDt && rawEndDt.getTime() >= startDt.getTime()) ? rawEndDt : startDt;
  const startYmd = formatYmd_(startDt);
  const endExclYmd = formatYmd_(addDays_(endDt, 1));
  const fullDesc = buildEventDescription_(item.description || '', uid);
  const colorId = getCalendarApiColorId_(item.kind, item.status, item.cat);

  if (existingEv) {
    const curTitle = String(existingEv.summary || '');
    const curDesc = String(existingEv.description || '');
    const curStart = existingEv.start && existingEv.start.date ? String(existingEv.start.date) : '';
    const curEnd = existingEv.end && existingEv.end.date ? String(existingEv.end.date) : '';
    const curColor = String(existingEv.colorId || '');
    if (curTitle === title && curDesc === fullDesc && curStart === startYmd && curEnd === endExclYmd && curColor === colorId) {
      return 'unchanged';
    }
    const patchBody = {
      summary: title,
      description: fullDesc,
      start: { date: startYmd },
      end: { date: endExclYmd },
      colorId: colorId,
      extendedProperties: {
        private: {
          jianshan_uid: uid,
          jianshan_kind: String(item.kind || '')
        }
      }
    };
    retryCalendarOp_(function () {
      Calendar.Events.patch(patchBody, calId, existingEv.id);
    });
    Utilities.sleep(60);
    return 'updated';
  }

  const insertBody = {
    summary: title,
    description: fullDesc,
    start: { date: startYmd },
    end: { date: endExclYmd },
    colorId: colorId,
    extendedProperties: {
      private: {
        jianshan_uid: uid,
        jianshan_kind: String(item.kind || '')
      }
    }
  };
  retryCalendarOp_(function () {
    Calendar.Events.insert(insertBody, calId);
  });
  Utilities.sleep(60);
  return 'created';
}

function handleSyncCalendarEventsViaApi_(info, body, mode) {
  const calId = info.calendarId;
  if (mode === 'upsertOne') {
    const item = body && body.event;
    if (!item || !item.uid || !item.startDate || !item.title) {
      return { ok: false, error: '缺少單筆同步必要欄位（uid / title / startDate）' };
    }
    const baseStart = parseYmdDate_(body.prevStartDate || item.startDate);
    const baseEnd = parseYmdDate_(body.prevEndDate || item.endDate || item.startDate);
    const existingList = listCalendarApiEvents_(calId, formatYmd_(addDays_(baseStart, -60)), formatYmd_(addDays_(baseEnd, 61)));
    let matched = null;
    for (let i = 0; i < existingList.length; i++) {
      if (getApiEventJianshanUid_(existingList[i]) === String(item.uid)) {
        if (!matched) {
          matched = existingList[i];
        } else {
          retryCalendarOp_(function () { Calendar.Events.remove(calId, existingList[i].id); });
        }
      }
    }
    const status = upsertSingleApiEvent_(calId, matched, item);
    return {
      ok: true,
      mode: 'upsertOne',
      engine: 'CalendarAPIv3',
      result: status,
      calendarId: info.calendarId,
      name: info.name,
      subscribeUrl: info.subscribeUrl,
      embedUrl: info.embedUrl
    };
  }

  if (mode === 'deleteOne') {
    const uid = String((body && body.uid) || '').trim();
    if (!uid) return { ok: false, error: '缺少欲刪除的 uid' };
    const sDt = parseYmdDate_(body.startDate) || new Date();
    const eDt = parseYmdDate_(body.endDate || body.startDate) || sDt;
    const existingList = listCalendarApiEvents_(calId, formatYmd_(addDays_(sDt, -60)), formatYmd_(addDays_(eDt, 61)));
    let deleted = 0;
    for (let i = 0; i < existingList.length; i++) {
      if (getApiEventJianshanUid_(existingList[i]) === uid) {
        retryCalendarOp_(function () { Calendar.Events.remove(calId, existingList[i].id); });
        deleted++;
      }
    }
    return {
      ok: true,
      mode: 'deleteOne',
      engine: 'CalendarAPIv3',
      deleted: deleted,
      calendarId: info.calendarId,
      name: info.name,
      subscribeUrl: info.subscribeUrl,
      embedUrl: info.embedUrl
    };
  }

  const rangeStart = parseYmdDate_(body && body.rangeStart);
  const rangeEnd = parseYmdDate_(body && body.rangeEnd);
  if (!rangeStart || !rangeEnd) {
    return { ok: false, error: '請提供同步起訖日期 rangeStart / rangeEnd（YYYY-MM-DD）' };
  }
  const incomingEvents = Array.isArray(body && body.events) ? body.events : [];
  const incomingByUid = {};
  for (let i = 0; i < incomingEvents.length; i++) {
    const it = incomingEvents[i];
    if (it && it.uid && it.title && it.startDate) {
      incomingByUid[String(it.uid)] = it;
    }
  }

  const rangeStartYmd = formatYmd_(rangeStart);
  const rangeEndYmd = formatYmd_(rangeEnd);
  const existingEvents = listCalendarApiEvents_(calId, rangeStartYmd, formatYmd_(addDays_(rangeEnd, 1)));
  const existingByUid = {};
  let deleted = 0;

  for (let i = 0; i < existingEvents.length; i++) {
    const ev = existingEvents[i];
    const uid = getApiEventJianshanUid_(ev);
    if (!uid) continue;
    if (existingByUid[uid]) {
      retryCalendarOp_(function () { Calendar.Events.remove(calId, ev.id); });
      deleted++;
      continue;
    }
    existingByUid[uid] = ev;
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const uidKeys = Object.keys(incomingByUid);
  for (let i = 0; i < uidKeys.length; i++) {
    const uid = uidKeys[i];
    const res = upsertSingleApiEvent_(calId, existingByUid[uid] || null, incomingByUid[uid]);
    if (res === 'created') created++;
    else if (res === 'updated') updated++;
    else if (res === 'unchanged') unchanged++;
  }

  const existingUids = Object.keys(existingByUid);
  for (let i = 0; i < existingUids.length; i++) {
    const uid = existingUids[i];
    if (incomingByUid[uid]) continue;
    const ev = existingByUid[uid];
    const evStartYmd = (ev.start && ev.start.date)
      ? String(ev.start.date)
      : ((ev.start && ev.start.dateTime) ? String(ev.start.dateTime).slice(0, 10) : '');
    if (evStartYmd >= rangeStartYmd && evStartYmd <= rangeEndYmd) {
      retryCalendarOp_(function () { Calendar.Events.remove(calId, ev.id); });
      Utilities.sleep(60);
      deleted++;
    }
  }

  return {
    ok: true,
    mode: 'syncRange',
    engine: 'CalendarAPIv3',
    rangeStart: rangeStartYmd,
    rangeEnd: rangeEndYmd,
    calendarId: info.calendarId,
    name: info.name,
    subscribeUrl: info.subscribeUrl,
    embedUrl: info.embedUrl,
    total: uidKeys.length,
    created: created,
    updated: updated,
    unchanged: unchanged,
    deleted: deleted
  };
}

function getEventJianshanUid_(ev) {
  const desc = String(ev.getDescription() || '');
  const m = desc.match(/\[jianshan-uid:([^\]]+)\]/);
  if (m) return m[1];
  try {
    const tagVal = ev.getTag('jianshan_uid');
    if (tagVal) return String(tagVal);
  } catch (e) {}
  return '';
}

function applyEventColor_(ev, kind, status, cat) {
  try {
    const k = String(kind || '');
    const c = String(cat || '');
    let color = CalendarApp.EventColor.BLUE;
    if (k === 'pm') {
      color = String(status || '').toUpperCase() === 'O' ? CalendarApp.EventColor.GREEN : CalendarApp.EventColor.ORANGE;
    } else if (k === 'routine') {
      color = CalendarApp.EventColor.CYAN;
    } else if (k === 'overhaul') {
      color = CalendarApp.EventColor.MAUVE;
    } else if (k === 'proc' || k === 'proc_bid') {
      color = CalendarApp.EventColor.RED;
    } else if (k === 'manual') {
      if (c.indexOf('停電') !== -1) color = CalendarApp.EventColor.RED;
      else if (c.indexOf('試驗') !== -1) color = CalendarApp.EventColor.GRAPE;
      else if (c.indexOf('交辦') !== -1) color = CalendarApp.EventColor.CYAN;
      else color = CalendarApp.EventColor.BLUE;
    }
    ev.setColor(color);
  } catch (e) {}
}

function buildEventDescription_(rawDesc, uid) {
  const base = String(rawDesc || '').trim();
  const marker = '[jianshan-uid:' + uid + ']';
  if (base.indexOf(marker) !== -1) return base;
  return (base ? base + '\n\n' : '') + '---\n尖山電廠電機課維運管理平台自動同步 ' + marker;
}

function upsertSingleAllDayEvent_(calendar, existingEv, item) {
  const uid = String(item.uid || '').trim();
  const title = String(item.title || '').trim();
  const startDt = parseYmdDate_(item.startDate);
  const rawEndDt = parseYmdDate_(item.endDate || item.startDate);
  if (!uid || !title || !startDt) return 'skipped';
  const endDt = (rawEndDt && rawEndDt.getTime() >= startDt.getTime()) ? rawEndDt : startDt;
  const isMultiDay = endDt.getTime() > startDt.getTime();
  const endDtExclusive = addDays_(endDt, 1);
  const fullDesc = buildEventDescription_(item.description || '', uid);

  if (existingEv) {
    const curTitle = String(existingEv.getTitle() || '');
    const curDesc = String(existingEv.getDescription() || '');
    const curStartYmd = existingEv.isAllDayEvent() ? formatYmd_(existingEv.getAllDayStartDate()) : '';
    const curEndExclYmd = existingEv.isAllDayEvent() ? formatYmd_(existingEv.getAllDayEndDate()) : '';
    const wantStartYmd = formatYmd_(startDt);
    const wantEndExclYmd = formatYmd_(endDtExclusive);

    if (curTitle === title && curDesc === fullDesc && curStartYmd === wantStartYmd && curEndExclYmd === wantEndExclYmd) {
      return 'unchanged';
    }
    retryCalendarOp_(function () {
      existingEv.setTitle(title);
      existingEv.setDescription(fullDesc);
      if (isMultiDay) existingEv.setAllDayDates(startDt, endDtExclusive);
      else existingEv.setAllDayDate(startDt);
    });
    applyEventColor_(existingEv, item.kind, item.status, item.cat);
    Utilities.sleep(120);
    return 'updated';
  }

  const createdEv = retryCalendarOp_(function () {
    return isMultiDay
      ? calendar.createAllDayEvent(title, startDt, endDtExclusive, { description: fullDesc })
      : calendar.createAllDayEvent(title, startDt, { description: fullDesc });
  });
  applyEventColor_(createdEv, item.kind, item.status, item.cat);
  Utilities.sleep(120);
  return 'created';
}

function handleSyncCalendarEvents_(body) {
  const mode = String((body && body.mode) || 'syncRange').trim();
  const info = getOrCreateSharedCalendar_(body && body.calendarId, true, body && body.calendarName);

  // 若已啟用 Google Calendar API 進階服務，優先使用單次 API 寫入（速度提升 4 倍、不易觸發速率限制）
  if (typeof Calendar !== 'undefined' && Calendar && Calendar.Events) {
    return handleSyncCalendarEventsViaApi_(info, body, mode);
  }

  const calendar = info.calendar;

  if (mode === 'upsertOne') {
    const item = body && body.event;
    if (!item || !item.uid || !item.startDate || !item.title) {
      return { ok: false, error: '缺少單筆同步必要欄位（uid / title / startDate）' };
    }
    const baseStart = parseYmdDate_(body.prevStartDate || item.startDate);
    const baseEnd = parseYmdDate_(body.prevEndDate || item.endDate || item.startDate);
    const searchStart = addDays_(baseStart, -60);
    const searchEnd = addDays_(baseEnd, 61);
    const existingList = calendar.getEvents(searchStart, searchEnd);
    let matched = null;
    for (let i = 0; i < existingList.length; i++) {
      if (getEventJianshanUid_(existingList[i]) === String(item.uid)) {
        if (!matched) {
          matched = existingList[i];
        } else {
          retryCalendarOp_(function () { existingList[i].deleteEvent(); });
        }
      }
    }
    const status = upsertSingleAllDayEvent_(calendar, matched, item);
    return {
      ok: true,
      mode: 'upsertOne',
      engine: 'CalendarApp',
      result: status,
      calendarId: info.calendarId,
      name: info.name,
      subscribeUrl: info.subscribeUrl,
      embedUrl: info.embedUrl
    };
  }

  if (mode === 'deleteOne') {
    const uid = String((body && body.uid) || '').trim();
    if (!uid) return { ok: false, error: '缺少欲刪除的 uid' };
    const sDt = parseYmdDate_(body.startDate) || new Date();
    const eDt = parseYmdDate_(body.endDate || body.startDate) || sDt;
    const existingList = calendar.getEvents(addDays_(sDt, -60), addDays_(eDt, 61));
    let deleted = 0;
    for (let i = 0; i < existingList.length; i++) {
      if (getEventJianshanUid_(existingList[i]) === uid) {
        retryCalendarOp_(function () { existingList[i].deleteEvent(); });
        deleted++;
      }
    }
    return {
      ok: true,
      mode: 'deleteOne',
      engine: 'CalendarApp',
      deleted: deleted,
      calendarId: info.calendarId,
      name: info.name,
      subscribeUrl: info.subscribeUrl,
      embedUrl: info.embedUrl
    };
  }

  // mode === 'syncRange'：整月（或指定起訖區間）防重複完整同步
  const rangeStart = parseYmdDate_(body && body.rangeStart);
  const rangeEnd = parseYmdDate_(body && body.rangeEnd);
  if (!rangeStart || !rangeEnd) {
    return { ok: false, error: '請提供同步起訖日期 rangeStart / rangeEnd（YYYY-MM-DD）' };
  }
  const incomingEvents = Array.isArray(body && body.events) ? body.events : [];
  const incomingByUid = {};
  for (let i = 0; i < incomingEvents.length; i++) {
    const it = incomingEvents[i];
    if (it && it.uid && it.title && it.startDate) {
      incomingByUid[String(it.uid)] = it;
    }
  }

  const rangeStartYmd = formatYmd_(rangeStart);
  const rangeEndYmd = formatYmd_(rangeEnd);
  const existingEvents = calendar.getEvents(rangeStart, addDays_(rangeEnd, 1));
  const existingByUid = {};
  let deleted = 0;

  for (let i = 0; i < existingEvents.length; i++) {
    const ev = existingEvents[i];
    const uid = getEventJianshanUid_(ev);
    if (!uid) continue; // 非平台同步行程（使用者在 Google 日曆手動新增者），一律保留不動
    if (existingByUid[uid]) {
      retryCalendarOp_(function () { ev.deleteEvent(); });
      deleted++;
      continue;
    }
    existingByUid[uid] = ev;
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;

  const uidKeys = Object.keys(incomingByUid);
  for (let i = 0; i < uidKeys.length; i++) {
    const uid = uidKeys[i];
    const res = upsertSingleAllDayEvent_(calendar, existingByUid[uid] || null, incomingByUid[uid]);
    if (res === 'created') created++;
    else if (res === 'updated') updated++;
    else if (res === 'unchanged') unchanged++;
  }

  // 清除該月範圍內已於平台移除（或取消勾選）的舊同步事件
  const existingUids = Object.keys(existingByUid);
  for (let i = 0; i < existingUids.length; i++) {
    const uid = existingUids[i];
    if (incomingByUid[uid]) continue;
    const ev = existingByUid[uid];
    const evStartYmd = ev.isAllDayEvent() ? formatYmd_(ev.getAllDayStartDate()) : formatYmd_(ev.getStartTime());
    if (evStartYmd >= rangeStartYmd && evStartYmd <= rangeEndYmd) {
      retryCalendarOp_(function () { ev.deleteEvent(); });
      Utilities.sleep(100);
      deleted++;
    }
  }

  return {
    ok: true,
    mode: 'syncRange',
    engine: 'CalendarApp',
    rangeStart: rangeStartYmd,
    rangeEnd: rangeEndYmd,
    calendarId: info.calendarId,
    name: info.name,
    subscribeUrl: info.subscribeUrl,
    embedUrl: info.embedUrl,
    total: uidKeys.length,
    created: created,
    updated: updated,
    unchanged: unchanged,
    deleted: deleted
  };
}

/**
 * 僅限本系統已核准登入帳號存取：將全課共用 Google 日曆權限同步為私人白名單（絕不公開）
 * 需先於 Apps Script 編輯器左側點「服務 +」→ 新增「Google Calendar API」
 */
function handleSyncCalendarAcl_(body) {
  if (typeof Calendar === 'undefined' || !Calendar || !Calendar.Acl) {
    return {
      ok: false,
      needCalendarService: true,
      error: '尚未於 Apps Script 啟用「Google Calendar API」進階服務。\n請在 Apps Script 編輯器左側點擊「服務 +」→ 選取「Google Calendar API」→ 按「新增」，再點右上角「部署 → 管理部署作業 → 編輯 → 建立新版本 → 部署」。'
    };
  }
  const info = getOrCreateSharedCalendar_(body && body.calendarId, true, body && body.calendarName);
  const calId = info.calendarId;
  const rawEmails = Array.isArray(body && body.allowedEmails) ? body.allowedEmails : [];
  const allowedSet = {};
  for (let i = 0; i < rawEmails.length; i++) {
    const em = String(rawEmails[i] || '').trim().toLowerCase();
    if (em && em.indexOf('@') !== -1) {
      allowedSet[em] = true;
    }
  }
  // 永遠保留最高管理員與目前執行者（擁有者）
  for (let i = 0; i < ADMIN_EMAILS.length; i++) {
    allowedSet[String(ADMIN_EMAILS[i] || '').trim().toLowerCase()] = true;
  }
  let ownerEmail = '';
  try {
    ownerEmail = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
    if (ownerEmail) allowedSet[ownerEmail] = true;
  } catch (e) {}

  const aclResp = Calendar.Acl.list(calId);
  const items = (aclResp && aclResp.items) ? aclResp.items : [];
  const existingUsers = {};
  let publicRemoved = false;
  let removed = 0;

  for (let i = 0; i < items.length; i++) {
    const rule = items[i];
    const scopeType = rule && rule.scope ? String(rule.scope.type || '') : '';
    const scopeVal = rule && rule.scope ? String(rule.scope.value || '').trim().toLowerCase() : '';
    const role = String((rule && rule.role) || '');

    // 強制移除公開權限（scope.type === 'default'），確保非系統人員絕無法檢視
    if (scopeType === 'default') {
      try {
        Calendar.Acl.remove(calId, rule.id);
        publicRemoved = true;
      } catch (e) {}
      continue;
    }

    if (scopeType === 'user' && scopeVal) {
      if (role === 'owner' || scopeVal === calId.toLowerCase()) {
        existingUsers[scopeVal] = 'owner';
        continue;
      }
      if (!allowedSet[scopeVal]) {
        // 已停用或刪除之帳號：自動撤銷 Google 日曆檢視權限
        try {
          Calendar.Acl.remove(calId, rule.id);
          removed++;
        } catch (e) {}
      } else {
        existingUsers[scopeVal] = role;
      }
    }
  }

  let added = 0;
  let kept = 0;
  const failed = [];
  const sendNotify = Boolean(body && body.sendNotifications);
  const allowedList = Object.keys(allowedSet);

  for (let i = 0; i < allowedList.length; i++) {
    const email = allowedList[i];
    if (existingUsers[email]) {
      kept++;
      continue;
    }
    try {
      Calendar.Acl.insert(
        {
          role: 'reader',
          scope: { type: 'user', value: email }
        },
        calId,
        { sendNotifications: sendNotify }
      );
      added++;
    } catch (err) {
      failed.push(email + ': ' + (err && err.message ? err.message : err));
    }
  }

  return {
    ok: true,
    aclSupported: true,
    calendarId: calId,
    name: info.name,
    subscribeUrl: info.subscribeUrl,
    allowedCount: allowedList.length,
    added: added,
    kept: kept,
    removed: removed,
    publicRemoved: publicRemoved,
    failed: failed
  };
}

/**
 * 供管理員在試算表選單或 Apps Script 編輯器一鍵建立／檢視全課共用 Google 日曆，同時完成 CalendarApp 權限授權
 */
function setupSharedGoogleCalendar() {
  const info = getOrCreateSharedCalendar_('', true, SHARED_CALENDAR_NAME);
  const msg = [
    (info.created ? '✅ 已自動建立全課共用 Google 日曆！' : '📅 已找到現有全課共用 Google 日曆：'),
    '',
    '日曆名稱：' + info.name,
    '日曆 ID：' + info.calendarId,
    '',
    '同仁一鍵訂閱網址（新增至 Google 日曆）：',
    info.subscribeUrl,
    '',
    '【🔒 僅限本系統已核准同仁存取（不須公開）】',
    '1. 在 Apps Script 編輯器左側點「服務 +」→ 新增「Google Calendar API」，並重新部署新版本。',
    '2. 回到管理平台點「📆 同步至 Google 日曆」→ 按「🔐 同步本系統已核准人員至 Google 日曆權限」，即可自動只授權給已核准同仁（且自動停用公開權限）！'
  ].join('\n');
  Logger.log(msg);
  try {
    SpreadsheetApp.getUi().alert('尖山電廠電機課共用 Google 日曆（私人白名單模式）', msg, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {}
  return info;
}

/**
 * 於試算表上方工具列新增快捷選單，方便一鍵執行 linkDriveImages() 與建立共用日曆
 */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('⚡ 電機課工具')
      .addItem('🔗 自動轉換備品圖片網址 (linkDriveImages)', 'linkDriveImages')
      .addItem('🏷️ 備品圖庫檔名補上設備名稱 (renameDriveImagesWithEquipName)', 'renameDriveImagesWithEquipName')
      .addItem('📅 更新定檢表頭為 PM定檢萬年曆', 'renameSheetHeaderToPmCalendar')
      .addItem('📆 建立／查看電機課共用 Google 日曆', 'setupSharedGoogleCalendar')
      .addToUi();
  } catch (e) {}
}



