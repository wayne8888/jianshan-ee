#!/usr/bin/env node
/**
 * ops-workbench: Zero-dependency Node.js stdio MCP Server (v1.1.0)
 * - Panel 01: Live GitHub Actions / Pages quota, monthly minutes & rate-limit via `gh api`
 * - Panel 02: Real GitHub Actions workflow enable/disable via `gh api`, Apps Script `/exec` auto-discovery,
 *             and live Control Room sync via connected `gsheets` CLI
 * - Context Mode (tool lazy loading) & Cospan (parallel AI dispatch inheriting .agents/rules/control-room.md)
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATE_PATH = path.join(__dirname, 'state.json');
const SIDEBAR_PATH = path.join(__dirname, 'ui', 'sidebar.html');

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

function resolveRepoPath() {
  if (process.env.OPS_WORKBENCH_REPO && fs.existsSync(process.env.OPS_WORKBENCH_REPO)) {
    return process.env.OPS_WORKBENCH_REPO;
  }
  const parentRepo = path.resolve(__dirname, '..', '..');
  if (fs.existsSync(path.join(parentRepo, 'index.html'))) {
    return parentRepo;
  }
  const fallback = '/home/antigravity/wayne8888/jianshan-ee';
  return fs.existsSync(fallback) ? fallback : process.cwd();
}

const REPO_PATH = resolveRepoPath();
const GITHUB_REPO = process.env.OPS_GITHUB_REPO || config.integrations?.githubRepo || 'wayne8888/jianshan-ee';
const GITHUB_OWNER = GITHUB_REPO.split('/')[0];
const CONTROL_ROOM_SHEET_ID = config.integrations?.controlRoomSpreadsheetId || '1OpuxsDLuUo17h80Qhv5zITl-9ZgQnRhvArj6rFY_Shk';
const CONTEXT_MODE = (process.env.OPS_CONTEXT_MODE ?? String(config.contextMode.enabled)) !== 'false';
const COSPAN_ENABLED = (process.env.OPS_COSPAN_ENABLED ?? String(config.cospan.enabled)) !== 'false';

function runCliJson(cmd, args, timeoutMs = 12000) {
  try {
    const out = execFileSync(cmd, args, {
      cwd: REPO_PATH,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, data: out.trim() ? JSON.parse(out) : null };
  } catch (err) {
    const stderr = (err.stderr || err.message || '').toString().trim();
    return { ok: false, error: stderr };
  }
}

function runCliRaw(cmd, args, timeoutMs = 12000) {
  try {
    const out = execFileSync(cmd, args, {
      cwd: REPO_PATH,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, output: out.trim() };
  } catch (err) {
    const stderr = (err.stderr || err.message || '').toString().trim();
    return { ok: false, error: stderr };
  }
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    }
  } catch {
    // Fallback to clean state
  }
  return structuredClone({
    reviewDecisions: {},
    customReviewItems: [],
    loadedDeferredGroups: []
  });
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch {
    // Best-effort persistence
  }
}

function computeCountdowns() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const tpe = new Date(utcMs + 8 * 3600000);

  const nextMid = new Date(tpe);
  nextMid.setHours(24, 0, 0, 0);
  const dailySec = Math.max(0, Math.floor((nextMid - tpe) / 1000));
  const fmt = (sec) => {
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  };

  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));
  const monthDays = Math.max(0, Math.ceil((nextMonth - now) / 86400000));

  return {
    timezone: 'Asia/Taipei',
    dailyResetSeconds: dailySec,
    dailyFormatted: fmt(dailySec),
    monthlyResetDateUtc: nextMonth.toISOString().slice(0, 10),
    monthlyResetDaysRemaining: monthDays
  };
}

function readControlRoomRules(workspacePath = REPO_PATH) {
  const rulePath = path.join(workspacePath, '.agents', 'rules', 'control-room.md');
  if (!fs.existsSync(rulePath)) {
    return { found: false, path: rulePath, content: '', lineCount: 0 };
  }
  const content = fs.readFileSync(rulePath, 'utf8');
  return {
    found: true,
    path: rulePath,
    content,
    lineCount: content.split(/\r?\n/).length
  };
}

function detectAppsScriptUrl(workspacePath = REPO_PATH) {
  const regex = /https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec/g;
  for (const fname of ['index.html', 'login.html']) {
    const full = path.join(workspacePath, fname);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    const matches = text.match(regex);
    if (matches && matches.length > 0) {
      return { found: true, source: fname, url: matches[0] };
    }
  }
  const envUrl = process.env.APPS_SCRIPT_EXEC_URL || config.integrations?.appsScriptExecUrl || '';
  if (envUrl && regex.test(envUrl)) {
    return { found: true, source: 'env/config', url: envUrl };
  }
  return {
    found: false,
    source: 'index.html',
    url: null,
    fallback: 'gsheets-plugin-direct',
    note: 'index.html 目前已直連 Firebase，未嵌入 Apps Script /exec 網址；已自動切換為透過 gsheets 插件直連控制室試算表同步。'
  };
}

function validateAgainstControlRoomRules({ kind, title, hours }) {
  const findings = [];
  const text = String(title || '').trim();
  const isZeroTag = text.startsWith('【差假訊息】') || text.startsWith('【出勤訊息】');

  if (kind === '工項標題') {
    if (isZeroTag && hours !== null && hours !== undefined && Number(hours) !== 0) {
      findings.push('FAIL: 【差假訊息】【出勤訊息】不計入工時，必須為 0h');
    }
    if (!isZeroTag && hours !== null && hours !== undefined) {
      const h = Number(hours);
      if (!Number.isInteger(h) || h < 2) {
        findings.push('FAIL: 一般工項最小計算單位 1h 且零碎工項不低於 2h');
      }
    }
  }

  const legacyCreds = [
    ['Ab99', '20660'].join(''),
    ['Adam', '50198'].join(''),
    ['@Nick', '2000'].join(''),
    ['@Adam', '555'].join('')
  ];
  const secretPatterns = [
    new RegExp('\\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\\b'),
    new RegExp('\\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\\b'),
    /密碼\s*[:：]\s*\S+/
  ];
  if (secretPatterns.some((re) => re.test(text)) || legacyCreds.some((c) => text.includes(c))) {
    findings.push('FAIL: 標題疑似包含明文密碼或私人憑證');
  }

  return { compliant: findings.length === 0, findings };
}

// =========================================================================
// Panel 01: Live GitHub Actions / Pages Quota & Minutes via `gh api`
// =========================================================================
function fetchLiveGitHubQuota() {
  const repoRes = runCliJson('gh', ['api', `repos/${GITHUB_REPO}`]);
  const pagesRes = runCliJson('gh', ['api', `repos/${GITHUB_REPO}/pages`]);
  const rateRes = runCliJson('gh', ['api', 'rate_limit']);
  const runsRes = runCliJson('gh', ['api', `repos/${GITHUB_REPO}/actions/runs?per_page=100`]);
  const billingRes = runCliJson('gh', ['api', `users/${GITHUB_OWNER}/settings/billing/actions`]);

  const now = new Date();
  const curYear = now.getUTCFullYear();
  const curMonth = now.getUTCMonth();

  const allRuns = runsRes.ok && Array.isArray(runsRes.data?.workflow_runs) ? runsRes.data.workflow_runs : [];
  const monthRuns = allRuns.filter((r) => {
    const dt = new Date(r.created_at);
    return dt.getUTCFullYear() === curYear && dt.getUTCMonth() === curMonth;
  });

  let monthBilledMinutes = 0;
  let monthRawSeconds = 0;
  let pagesRunsThisMonth = 0;
  let customRunsThisMonth = 0;
  let runsLastHour = 0;
  const oneHourAgo = Date.now() - 3600 * 1000;

  for (const r of monthRuns) {
    const startMs = Date.parse(r.run_started_at || r.created_at);
    const endMs = Date.parse(r.updated_at || r.created_at);
    const durSec = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(1, Math.round((endMs - startMs) / 1000)) : 0;
    monthRawSeconds += durSec;
    // GitHub rounds each job up to the nearest whole minute
    monthBilledMinutes += Math.max(1, Math.ceil(durSec / 60));
    if (String(r.name || '').toLowerCase().includes('pages')) {
      pagesRunsThisMonth++;
    } else {
      customRunsThisMonth++;
    }
    if (Number.isFinite(startMs) && startMs >= oneHourAgo) {
      runsLastHour++;
    }
  }

  const isPrivate = repoRes.ok ? Boolean(repoRes.data?.private) : false;
  const repoSizeKB = repoRes.ok ? Number(repoRes.data?.size || 0) : 0;
  const freeLimits = config.defaults.githubFreeLimits;
  const includedMinutes = billingRes.ok && typeof billingRes.data?.included_minutes === 'number'
    ? billingRes.data.included_minutes
    : freeLimits.privateActionsMonthlyMinutes;
  const totalMinutesUsed = billingRes.ok && typeof billingRes.data?.total_minutes_used === 'number'
    ? billingRes.data.total_minutes_used
    : monthBilledMinutes;

  const coreRate = rateRes.ok ? rateRes.data?.resources?.core : null;
  const coreResetIso = coreRate?.reset ? new Date(coreRate.reset * 1000).toISOString() : null;

  return {
    source: 'gh-api-live',
    connected: repoRes.ok || runsRes.ok || rateRes.ok,
    repo: GITHUB_REPO,
    visibility: isPrivate ? 'private' : 'public',
    actions: {
      billingApiAvailable: billingRes.ok,
      billingNote: isPrivate
        ? `Private 儲存庫每月免費額度 ${includedMinutes} 分鐘`
        : `Public 儲存庫標準 GitHub Runner 免費無上限（對照 Free 方案基準 ${includedMinutes} 分鐘/月）`,
      includedMinutesMonthly: includedMinutes,
      usedMinutesMonthly: totalMinutesUsed,
      rawDurationSecondsMonthly: monthRawSeconds,
      runsThisMonth: monthRuns.length,
      pagesRunsThisMonth,
      customWorkflowRunsThisMonth: customRunsThisMonth,
      totalHistoricalRuns: runsRes.ok ? Number(runsRes.data?.total_count || allRuns.length) : 0
    },
    pages: {
      enabled: pagesRes.ok,
      status: pagesRes.ok ? pagesRes.data?.status : 'unknown',
      htmlUrl: pagesRes.ok ? pagesRes.data?.html_url : `https://${GITHUB_OWNER}.github.io/${GITHUB_REPO.split('/')[1]}/`,
      sourceBranch: pagesRes.ok ? pagesRes.data?.source?.branch : 'main',
      repoSizeKB,
      repoSizeLimitKB: freeLimits.pagesRepoSizeLimitKB,
      buildsLastHour: runsLastHour,
      buildsPerHourSoftLimit: freeLimits.pagesBuildsPerHour,
      monthlyBandwidthLimitGB: freeLimits.pagesMonthlyBandwidthGB
    },
    apiRateLimit: {
      coreLimit: coreRate?.limit ?? 5000,
      coreRemaining: coreRate?.remaining ?? 5000,
      coreUsed: coreRate?.used ?? 0,
      coreResetIso
    },
    countdown: computeCountdowns(),
    fetchedAt: new Date().toISOString()
  };
}

// =========================================================================
// Panel 02: Real GitHub Workflows Query & Toggle via `gh api`
// =========================================================================
function fetchLiveWorkflows() {
  const wfRes = runCliJson('gh', ['api', `repos/${GITHUB_REPO}/actions/workflows`]);
  const remoteWfs = wfRes.ok && Array.isArray(wfRes.data?.workflows) ? wfRes.data.workflows : [];

  const byPath = new Map();
  for (const wf of remoteWfs) {
    byPath.set(wf.path, wf);
  }

  const merged = [];
  const seenPaths = new Set();

  for (const def of config.defaults.schedules || []) {
    const remote = byPath.get(def.path);
    seenPaths.add(def.path);
    if (remote) {
      merged.push({
        id: String(remote.id),
        fileKey: def.id,
        name: remote.name || def.name,
        path: remote.path,
        cron: def.cron,
        state: remote.state,
        enabled: remote.state === 'active',
        manageable: !String(remote.path).startsWith('dynamic/'),
        registeredOnGitHub: true
      });
    } else {
      const localExists = fs.existsSync(path.join(REPO_PATH, def.path));
      merged.push({
        id: def.id,
        fileKey: def.id,
        name: def.name,
        path: def.path,
        cron: def.cron,
        state: localExists ? 'pending_merge_to_main' : 'not_found',
        enabled: localExists,
        manageable: false,
        registeredOnGitHub: false
      });
    }
  }

  for (const wf of remoteWfs) {
    if (seenPaths.has(wf.path)) continue;
    merged.push({
      id: String(wf.id),
      fileKey: path.basename(wf.path),
      name: wf.name,
      path: wf.path,
      cron: 'GitHub Actions',
      state: wf.state,
      enabled: wf.state === 'active',
      manageable: !String(wf.path).startsWith('dynamic/'),
      registeredOnGitHub: true
    });
  }

  return {
    connected: wfRes.ok,
    repo: GITHUB_REPO,
    schedules: merged,
    error: wfRes.ok ? null : wfRes.error
  };
}

function toggleGitHubWorkflow(scheduleId, enabled) {
  const live = fetchLiveWorkflows();
  const target = live.schedules.find(
    (s) => s.id === String(scheduleId) || s.fileKey === String(scheduleId) || s.path === String(scheduleId)
  );
  if (!target) {
    return { ok: false, error: `找不到排程項目：${scheduleId}`, schedules: live.schedules };
  }
  if (!target.registeredOnGitHub) {
    return {
      ok: false,
      error: `Workflow「${target.name}」尚未合併至 main 分支，合併 PR 後即可透過 gh api 真實啟停。`,
      schedules: live.schedules
    };
  }
  if (!target.manageable) {
    return {
      ok: false,
      error: `「${target.name}」為 GitHub Pages 內建動態流程，須由 Repository Settings > Pages 控制。`,
      schedules: live.schedules
    };
  }

  const action = enabled ? 'enable' : 'disable';
  const apiRes = runCliRaw('gh', ['api', '-X', 'PUT', `repos/${GITHUB_REPO}/actions/workflows/${target.id}/${action}`]);
  const refreshed = fetchLiveWorkflows();
  if (!apiRes.ok) {
    return { ok: false, error: apiRes.error, schedules: refreshed.schedules };
  }
  return {
    ok: true,
    action,
    workflowId: target.id,
    workflowName: target.name,
    schedules: refreshed.schedules
  };
}

// =========================================================================
// Panel 02: Live Control Room Data Sync via `gsheets` + Apps Script Detect
// =========================================================================
function syncControlRoomData(state) {
  const appsScript = detectAppsScriptUrl(REPO_PATH);
  const ranges = config.integrations?.sheets || {};

  const dispRes = runCliJson('gsheets', ['readonly', 'read', CONTROL_ROOM_SHEET_ID, ranges.dispatchRange || "'⚡ 派工與工作日誌'!A1:H22", '--json']);
  const overRes = runCliJson('gsheets', ['readonly', 'read', CONTROL_ROOM_SHEET_ID, ranges.overviewRange || "'📊 控制室總覽'!B2:H7", '--json']);
  const logRes = runCliJson('gsheets', ['readonly', 'read', CONTROL_ROOM_SHEET_ID, ranges.auditLogRange || "'📜 操作異動紀錄'!A1:F8", '--json']);

  const kpis = {};
  if (overRes.ok && Array.isArray(overRes.data)) {
    const rows = overRes.data;
    if (rows[1]?.[0]) kpis.lastUpdated = rows[1][0];
    if (rows[4]) {
      kpis.pmTotal = rows[4][0] || '-';
      kpis.pmPending = rows[4][1] || '-';
      kpis.contractsActive = rows[4][2] || '-';
      kpis.smallActive = rows[4][3] || '-';
      kpis.dueAlerts = rows[4][5] || '0 件';
      kpis.unsettledAmount = rows[4][6] || '$0';
    }
    if (rows[5]) {
      kpis.pmDoneRate = rows[5][0] || '';
    }
  }

  const syncedItems = [];
  if (dispRes.ok && Array.isArray(dispRes.data)) {
    for (const row of dispRes.data.slice(1)) {
      const dateStr = (row[0] || '').trim();
      const itemNo = (row[1] || '').trim();
      const title = (row[2] || '').trim();
      const hoursRaw = (row[3] || '').trim();
      if (!/^\d+$/.test(itemNo) || !title) continue;
      const hours = hoursRaw === '' ? null : Number(hoursRaw);
      const id = `GS-WORK-${itemNo}`;
      const check = validateAgainstControlRoomRules({ kind: '工項標題', title, hours });
      const savedDecision = state.reviewDecisions?.[id];
      syncedItems.push({
        id,
        source: `試算表(${dateStr || '最新'})`,
        kind: '工項標題',
        title,
        hours,
        status: savedDecision || (check.compliant ? 'pending' : 'rejected'),
        compliant: check.compliant,
        notes: check.compliant ? '✅ 符合 control-room.md 規則' : check.findings.join('；')
      });
    }
  }

  const recentAnnouncements = [];
  if (logRes.ok && Array.isArray(logRes.data)) {
    const logRows = logRes.data
      .slice(1)
      .filter((row) => (row[3] || '').trim())
      .reverse()
      .slice(0, 5);
    for (const [idx, row] of logRows.entries()) {
      const ts = (row[0] || '').trim();
      const actor = (row[1] || '').trim();
      const board = (row[2] || '').trim();
      const subject = (row[3] || '').trim();
      const action = (row[4] || '').trim();
      const detail = (row[5] || '').trim();
      const id = `GS-LOG-${idx + 1}`;
      const title = `${board ? `[${board}] ` : ''}${subject}（${action}）`;
      const check = validateAgainstControlRoomRules({ kind: '公告', title, hours: null });
      const savedDecision = state.reviewDecisions?.[id];
      recentAnnouncements.push({
        id,
        source: `異動紀錄 ${ts} · ${actor}`,
        kind: '公告',
        title,
        hours: null,
        status: savedDecision || 'pending',
        compliant: check.compliant,
        notes: detail || (check.compliant ? '✅ 無機敏外洩風險' : check.findings.join('；'))
      });
    }
  }

  const reviewQueue = [
    ...(state.customReviewItems || []),
    ...syncedItems,
    ...recentAnnouncements
  ];

  return {
    connected: dispRes.ok || overRes.ok || logRes.ok,
    spreadsheetId: CONTROL_ROOM_SHEET_ID,
    appsScript,
    kpis,
    syncedWorkItemCount: syncedItems.length,
    syncedAnnouncementCount: recentAnnouncements.length,
    reviewQueue,
    errors: [
      !dispRes.ok ? `dispatch: ${dispRes.error}` : null,
      !overRes.ok ? `overview: ${overRes.error}` : null,
      !logRes.ok ? `auditLog: ${logRes.error}` : null
    ].filter(Boolean),
    syncedAt: new Date().toISOString()
  };
}

// =========================================================================
// MCP Tools Registry (Context Mode Lazy Loading)
// =========================================================================
const CORE_TOOLS = [
  {
    name: 'ops_open_workbench',
    description: 'Open the high-contrast light Ops Workbench sidebar with live GitHub quota, real GitHub Actions switches, and live Google Sheets control room sync.',
    inputSchema: {
      type: 'object',
      properties: {
        panel: { type: 'string', enum: ['01', '02'] }
      }
    },
    _meta: { ui: { resourceUri: 'ui://ops-workbench/sidebar' } }
  },
  {
    name: 'ops_get_quota_status',
    description: 'Query live GitHub Actions monthly minutes, Pages build/size quota, and GitHub REST API rate limit via gh api.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'ops_toggle_schedule',
    description: 'Enable or disable a real GitHub Actions workflow on wayne8888/jianshan-ee via gh api.',
    inputSchema: {
      type: 'object',
      required: ['scheduleId', 'enabled'],
      properties: {
        scheduleId: { type: 'string' },
        enabled: { type: 'boolean' }
      }
    }
  },
  {
    name: 'ops_sync_control_room',
    description: 'Auto-detect Apps Script /exec URL from index.html and sync live KPIs, work items, and change logs via gsheets CLI.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'ops_review_item',
    description: 'List, submit, or approve/reject control room announcements & work-item titles validated against .agents/rules/control-room.md.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'submit', 'decide'] },
        itemId: { type: 'string' },
        decision: { type: 'string', enum: ['approved', 'rejected'] },
        kind: { type: 'string', enum: ['公告', '工項標題'] },
        title: { type: 'string' },
        hours: { type: ['number', 'null'] }
      }
    }
  },
  {
    name: 'ops_cospan_dispatch',
    description: 'Build a Cospan parallel AI dispatch plan inheriting .agents/rules/control-room.md.',
    inputSchema: {
      type: 'object',
      required: ['objective'],
      properties: {
        objective: { type: 'string' },
        workspacePath: { type: 'string' }
      }
    }
  },
  {
    name: 'ops_load_tool_schema',
    description: 'Context Mode lazy loader: dynamically load deferred tool groups (github-ops, audit-ops).',
    inputSchema: {
      type: 'object',
      required: ['group'],
      properties: {
        group: { type: 'string', enum: ['github-ops', 'audit-ops'] }
      }
    }
  }
];

const DEFERRED_TOOLS = {
  'github-ops': [
    {
      name: 'ops_list_workflow_runs',
      description: 'Fetch latest GitHub Actions runs on wayne8888/jianshan-ee via gh api.',
      inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }
    },
    {
      name: 'ops_trigger_workflow',
      description: 'Manually trigger a workflow_dispatch run on wayne8888/jianshan-ee via gh workflow run.',
      inputSchema: {
        type: 'object',
        required: ['workflow'],
        properties: {
          workflow: { type: 'string' },
          ref: { type: 'string' }
        }
      }
    }
  ],
  'audit-ops': [
    {
      name: 'ops_run_check_deploy',
      description: 'Execute node .agents/skills/check-deploy/check-deploy.mjs and return live compliance output.',
      inputSchema: { type: 'object', properties: {} }
    },
    {
      name: 'ops_export_audit_summary',
      description: 'Export live GitHub quota, workflow states, and synced Google Sheets review queue.',
      inputSchema: { type: 'object', properties: {} }
    }
  ]
};

function getActiveTools(state) {
  const tools = [...CORE_TOOLS];
  if (!CONTEXT_MODE) {
    for (const groupTools of Object.values(DEFERRED_TOOLS)) tools.push(...groupTools);
    return tools;
  }
  const loaded = new Set(state.loadedDeferredGroups || []);
  for (const g of loaded) {
    if (DEFERRED_TOOLS[g]) tools.push(...DEFERRED_TOOLS[g]);
  }
  return tools;
}

function handleToolCall(name, args = {}) {
  const state = loadState();

  if (name === 'ops_open_workbench') {
    const quota = fetchLiveGitHubQuota();
    const workflows = fetchLiveWorkflows();
    const controlRoom = syncControlRoomData(state);
    const payload = {
      panel: args.panel || '01',
      contextMode: { enabled: CONTEXT_MODE, loadedToolsCount: getActiveTools(state).length },
      cospanEnabled: COSPAN_ENABLED,
      quota,
      schedules: workflows.schedules,
      controlRoom
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      _meta: { ui: { resourceUri: 'ui://ops-workbench/sidebar' } }
    };
  }

  if (name === 'ops_get_quota_status') {
    const quota = fetchLiveGitHubQuota();
    const payload = {
      quota,
      contextMode: {
        enabled: CONTEXT_MODE,
        loadedToolsCount: getActiveTools(state).length,
        lazyLoadedGroups: state.loadedDeferredGroups || [],
        availableDeferredGroups: Object.keys(DEFERRED_TOOLS)
      }
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    };
  }

  if (name === 'ops_toggle_schedule') {
    const res = toggleGitHubWorkflow(args.scheduleId, Boolean(args.enabled));
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      structuredContent: res
    };
  }

  if (name === 'ops_sync_control_room') {
    const controlRoom = syncControlRoomData(state);
    return {
      content: [{ type: 'text', text: JSON.stringify(controlRoom, null, 2) }],
      structuredContent: controlRoom
    };
  }

  if (name === 'ops_review_item') {
    if (args.action === 'list') {
      const controlRoom = syncControlRoomData(state);
      return {
        content: [{ type: 'text', text: JSON.stringify({ reviewQueue: controlRoom.reviewQueue }, null, 2) }],
        structuredContent: { reviewQueue: controlRoom.reviewQueue }
      };
    }
    if (args.action === 'submit') {
      const check = validateAgainstControlRoomRules({
        kind: args.kind || '工項標題',
        title: args.title || '',
        hours: args.hours
      });
      const item = {
        id: 'REV-' + String((state.customReviewItems || []).length + 1).padStart(3, '0'),
        source: '手動送審',
        kind: args.kind || '工項標題',
        title: String(args.title || '').trim(),
        hours: args.hours ?? null,
        status: check.compliant ? 'pending' : 'rejected',
        compliant: check.compliant,
        notes: check.compliant ? '✅ 符合 control-room.md 規則' : check.findings.join('；')
      };
      state.customReviewItems = [item, ...(state.customReviewItems || [])];
      saveState(state);
      const controlRoom = syncControlRoomData(state);
      return {
        content: [{ type: 'text', text: JSON.stringify({ created: item, check, reviewQueue: controlRoom.reviewQueue }, null, 2) }],
        structuredContent: { created: item, check, reviewQueue: controlRoom.reviewQueue }
      };
    }
    if (args.action === 'decide') {
      const id = String(args.itemId || '');
      const decision = args.decision === 'approved' ? 'approved' : 'rejected';
      state.reviewDecisions = state.reviewDecisions || {};
      state.reviewDecisions[id] = decision;
      const custom = (state.customReviewItems || []).find((x) => x.id === id);
      if (custom) custom.status = decision;
      saveState(state);
      const controlRoom = syncControlRoomData(state);
      return {
        content: [{ type: 'text', text: JSON.stringify({ itemId: id, decision, reviewQueue: controlRoom.reviewQueue }, null, 2) }],
        structuredContent: { itemId: id, decision, reviewQueue: controlRoom.reviewQueue }
      };
    }
    return { isError: true, content: [{ type: 'text', text: `Unsupported action: ${args.action}` }] };
  }

  if (name === 'ops_cospan_dispatch') {
    const ws = args.workspacePath || REPO_PATH;
    const rule = readControlRoomRules(ws);
    const lanes = (config.cospan.lanes || []).map((lane) => ({
      ...lane,
      inheritedRulePath: '.agents/rules/control-room.md',
      inheritedRuleLoaded: rule.found,
      objective: args.objective
    }));
    const payload = {
      cospanEnabled: COSPAN_ENABLED,
      workspacePath: ws,
      inheritedRule: { path: rule.path, found: rule.found, lineCount: rule.lineCount },
      lanes,
      summary: `Cospan 已派工 ${lanes.length} 個平行通道（規則繼承：${rule.found ? '已載入 control-room.md' : '未找到規則檔'}）`
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    };
  }

  if (name === 'ops_load_tool_schema') {
    const group = args.group;
    if (!DEFERRED_TOOLS[group]) {
      return { isError: true, content: [{ type: 'text', text: `Unknown tool group: ${group}` }] };
    }
    const set = new Set(state.loadedDeferredGroups || []);
    set.add(group);
    state.loadedDeferredGroups = Array.from(set);
    saveState(state);
    return {
      content: [{ type: 'text', text: JSON.stringify({ loadedGroup: group, tools: DEFERRED_TOOLS[group] }, null, 2) }],
      structuredContent: { loadedGroup: group, tools: DEFERRED_TOOLS[group] }
    };
  }

  if (name === 'ops_list_workflow_runs') {
    const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
    const runs = runCliJson('gh', ['api', `repos/${GITHUB_REPO}/actions/runs?per_page=${limit}`]);
    return {
      isError: !runs.ok,
      content: [{ type: 'text', text: JSON.stringify(runs.ok ? runs.data : { error: runs.error }, null, 2) }]
    };
  }

  if (name === 'ops_trigger_workflow') {
    const res = runCliRaw('gh', ['workflow', 'run', String(args.workflow), '-R', GITHUB_REPO, '--ref', String(args.ref || 'main')]);
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
    };
  }

  if (name === 'ops_run_check_deploy') {
    const res = runCliRaw('node', [path.join(REPO_PATH, '.agents', 'skills', 'check-deploy', 'check-deploy.mjs')]);
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: res.ok ? res.output : res.error }]
    };
  }

  if (name === 'ops_export_audit_summary') {
    const payload = {
      generatedAt: new Date().toISOString(),
      quota: fetchLiveGitHubQuota(),
      workflows: fetchLiveWorkflows(),
      controlRoom: syncControlRoomData(state)
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function sendResponse(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (method === 'notifications/initialized') return;
  if (method === 'ping') {
    if (id !== undefined) sendResponse({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'initialize') {
    sendResponse({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: {
          tools: { listChanged: true },
          resources: { subscribe: false, listChanged: false },
          experimental: {
            mcpApps: { supportedMimeTypes: ['text/html;profile=mcp-app'] },
            contextMode: { enabled: CONTEXT_MODE, toolLazyLoading: true },
            cospan: { enabled: COSPAN_ENABLED, inheritRules: ['.agents/rules/control-room.md'] }
          }
        },
        serverInfo: { name: 'ops-workbench', version: '1.1.0' }
      }
    });
    return;
  }

  if (method === 'tools/list') {
    const state = loadState();
    sendResponse({ jsonrpc: '2.0', id, result: { tools: getActiveTools(state) } });
    return;
  }

  if (method === 'tools/call') {
    const result = handleToolCall(params?.name, params?.arguments);
    sendResponse({ jsonrpc: '2.0', id, result });
    return;
  }

  if (method === 'resources/list') {
    sendResponse({
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: 'ui://ops-workbench/sidebar',
            name: 'Ops Workbench Live Sidebar',
            description: 'High-contrast light sidebar backed by live gh api & gsheets sync',
            mimeType: 'text/html;profile=mcp-app'
          },
          {
            uri: 'ops://rules/control-room',
            name: 'Jianshan EE Control Room Rules',
            description: 'Inherited rule specification from .agents/rules/control-room.md',
            mimeType: 'text/markdown'
          }
        ]
      }
    });
    return;
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri === 'ui://ops-workbench/sidebar') {
      const html = fs.readFileSync(SIDEBAR_PATH, 'utf8');
      sendResponse({
        jsonrpc: '2.0',
        id,
        result: { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: html }] }
      });
      return;
    }
    if (uri === 'ops://rules/control-room') {
      const rule = readControlRoomRules();
      sendResponse({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'text/markdown', text: rule.found ? rule.content : '# control-room.md not found' }]
        }
      });
      return;
    }
    sendResponse({ jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } });
    return;
  }

  if (id !== undefined) {
    sendResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleMessage(JSON.parse(trimmed));
  } catch (err) {
    sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
  }
});
