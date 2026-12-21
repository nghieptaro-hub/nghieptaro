import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const POSTER_DIR = path.resolve(__dirname, '..', 'fb-reel-poster');
const ACCOUNTS_FILE = path.join(POSTER_DIR, 'accounts.json');
const SCRIPT_FILE = path.join(POSTER_DIR, 'post_reels.mjs');
const PAGES_STORE_FILE = path.join(__dirname, 'fb_poster_pages.json');
const QUEUE_DIR = path.join(__dirname, 'outputs', 'fb_queue');
const LAST_BATCH_FILE = path.join(QUEUE_DIR, 'last_batches.json');

// Active child processes keyed by account name
const activeWorkers = new Map(); // name -> { proc, mode, startedAt, csvPath, statePath }

export function validPosterName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(name);
}

export function isPosterAvailable() {
  return fs.existsSync(SCRIPT_FILE);
}

export function loadPosterAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function savePosterAccounts(list) {
  fs.mkdirSync(POSTER_DIR, { recursive: true });
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function getProfileDir(acc) {
  if (acc.profileDir) return path.resolve(POSTER_DIR, acc.profileDir);
  return path.join(POSTER_DIR, 'profiles', acc.name);
}

function getPageCheckFile(acc) {
  return path.join(POSTER_DIR, 'logs', acc.name, 'page_check.json');
}

export function getPageCheckReport(name) {
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) return { exists: false, results: [], summary: { total: 0, checked: 0, admin: 0, hot: 0, viewOnly: 0, missing: 0, error: 0 } };
  const pcFile = getPageCheckFile(acc);
  if (!fs.existsSync(pcFile)) {
    return { exists: false, results: [], summary: { total: 0, checked: 0, admin: 0, hot: 0, viewOnly: 0, missing: 0, error: 0 } };
  }
  try {
    const data = JSON.parse(fs.readFileSync(pcFile, 'utf8'));
    return { exists: true, ...data };
  } catch {
    return { exists: false, results: [], summary: { total: 0, checked: 0, admin: 0, hot: 0, viewOnly: 0, missing: 0, error: 0 } };
  }
}

function maskProxy(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^[a-zA-Z0-9+.-]+:\/\//.test(s)) {
    const parts = s.split(':');
    if (parts.length === 4) return `http://${parts[0]}:${parts[1]} (auth)`;
    if (parts.length === 2) return `http://${parts[0]}:${parts[1]}`;
  }
  try {
    const u = new URL(s);
    const base = `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
    return u.username ? `${base} (auth)` : base;
  } catch {
    return 'Proxy sai định dạng';
  }
}

function loadPagesStore() {
  if (!fs.existsSync(PAGES_STORE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(PAGES_STORE_FILE, 'utf8')) || {}; } catch { return {}; }
}

function savePagesStore(obj) {
  fs.writeFileSync(PAGES_STORE_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

export function loadLastBatches() {
  if (!fs.existsSync(LAST_BATCH_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(LAST_BATCH_FILE, 'utf8')) || {}; } catch { return {}; }
}

function saveLastBatches(obj) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.writeFileSync(LAST_BATCH_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

export function listPosterAccounts() {
  const list = loadPosterAccounts();
  const pagesStore = loadPagesStore();
  const lastBatches = loadLastBatches();
  return list.map((a) => {
    const profDir = getProfileDir(a);
    const hasProfile = fs.existsSync(path.join(profDir, 'Default'));
    const run = activeWorkers.get(a.name);
    const pcFile = getPageCheckFile(a);
    let pageCheckSummary = null;
    if (fs.existsSync(pcFile)) {
      try {
        const pc = JSON.parse(fs.readFileSync(pcFile, 'utf8'));
        pageCheckSummary = pc.summary || null;
      } catch {}
    }
    const savedPages = Array.isArray(pagesStore[a.name]) ? pagesStore[a.name] : [];
    const lb = lastBatches[a.name] || null;
    return {
      name: a.name,
      enabled: a.enabled !== false,
      hasProfile,
      hasSheet: Boolean(a.sheet && !/^DAN_LINK/i.test(a.sheet)),
      sheetUrl: a.sheet && !/^DAN_LINK/i.test(a.sheet) ? a.sheet : '',
      delaySeconds: Number(a.delaySeconds ?? 60),
      minHoursBetweenPosts: Number(a.minHoursBetweenPosts ?? 6),
      commentPrefix: a.commentPrefix ?? 'NEXT PART :',
      startRow: Number(a.startRow ?? 3),
      skipUnavailable: a.skipUnavailable ?? true,
      hasProxy: Boolean(a.proxy && String(a.proxy).trim()),
      proxyMasked: maskProxy(a.proxy),
      running: Boolean(run),
      runMode: run ? run.mode : null,
      startedAt: run ? run.startedAt : null,
      savedPagesCount: savedPages.length,
      pageCheckSummary,
      lastBatch: lb,
    };
  });
}

export function getSavedPagesForAccount(name) {
  const store = loadPagesStore();
  const list = Array.isArray(store[name]) ? store[name] : [];
  const acc = loadPosterAccounts().find((a) => a.name === name);
  const pcMap = new Map();
  if (acc) {
    const pcFile = getPageCheckFile(acc);
    if (fs.existsSync(pcFile)) {
      try {
        const pc = JSON.parse(fs.readFileSync(pcFile, 'utf8'));
        for (const r of (pc.results || [])) {
          if (r.pageUrl) pcMap.set(r.pageUrl.trim().toLowerCase(), r);
        }
      } catch {}
    }
  }
  return list.map((p) => {
    const check = pcMap.get(String(p.pageUrl || '').trim().toLowerCase()) || null;
    return {
      id: p.id || '',
      pageUrl: p.pageUrl || '',
      label: p.label || (check?.pageName || ''),
      pageName: check?.pageName || '',
      status: check ? check.status : '',
      recentLabels: check ? (check.recentLabels || []) : [],
      maxViews: check ? (check.maxViews ?? 0) : 0,
      avgViews: check ? (check.avgViews ?? null) : null,
      lastPostHoursAgo: check ? (check.lastPostHoursAgo ?? null) : null,
    };
  });
}

export function savePagesForAccount(name, pages) {
  const store = loadPagesStore();
  const clean = [];
  const seen = new Set();
  for (const p of (Array.isArray(pages) ? pages : [])) {
    const pageUrl = String(p.pageUrl || '').trim();
    if (!pageUrl) continue;
    const key = pageUrl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      id: String(p.id || '').trim(),
      pageUrl,
      label: String(p.label || '').trim(),
    });
  }
  store[name] = clean;
  savePagesStore(store);
  return clean;
}

// Lightweight RFC-4180 CSV parser (handles quoted multiline fields safely)
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\n') {
      row.push(cell); rows.push(row); row = []; cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function toCsvExportUrl(sheetUrl) {
  const m = String(sheetUrl || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!m) throw new Error('Link Google Sheet không hợp lệ.');
  const id = m[1];
  const gidMatch = String(sheetUrl).match(/[?&#]gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '0';
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
}

/**
 * Fetch ONLY Page IDs & Page URLs from an account's Google Sheet.
 * Intentionally ignores Row 1 (index 0) so no sensitive header info is ever read or returned.
 */
export async function importPagesFromSheet(name) {
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);
  if (!acc.sheet || /^DAN_LINK/i.test(acc.sheet)) {
    throw new Error(`Nick "${name}" chưa cấu hình link Google Sheet.`);
  }
  const csvUrl = acc.sheet.includes('/export?') ? acc.sheet : toCsvExportUrl(acc.sheet);
  const res = await fetch(csvUrl, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Không tải được Google Sheet (HTTP ${res.status}). Hãy đảm bảo Sheet đang bật quyền xem.`);
  const csvText = await res.text();
  if (/^\s*<!doctype html/i.test(csvText)) {
    throw new Error('Google Sheet đang ở chế độ riêng tư — hãy chia sẻ "Bất kỳ ai có đường liên kết đều xem được".');
  }
  const records = parseCsv(csvText);
  if (records.length < 3) throw new Error('Sheet không đủ dòng dữ liệu (cần tối thiểu 3 dòng).');

  // Row 1 (index 0) is strictly ignored. Row 2 (index 1) is the column header row.
  const headers = records[1].map((h) => String(h || '').trim().toLowerCase());
  const findCol = (cands, fallback) => {
    const idx = headers.findIndex((h) => cands.some((c) => h.includes(c)));
    return idx >= 0 ? idx : fallback;
  };
  const colId = findCol(['id'], 0);
  const colPage = findCol(['page'], 1);

  const pages = [];
  const seen = new Set();
  for (let i = 2; i < records.length; i++) {
    const r = records[i];
    const id = String(r[colId] ?? '').trim();
    const pageUrl = String(r[colPage] ?? '').trim();
    if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) continue;
    const key = pageUrl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    pages.push({ id, pageUrl, label: '' });
  }
  savePagesForAccount(name, pages);
  return getSavedPagesForAccount(name);
}

function csvCell(v) {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Write a local CSV queue file formatted strictly for fb-reel-poster/post_reels.mjs:
 *   Row 1: title placeholder (ignored by post_reels.mjs)
 *   Row 2: ID,Page,Link File,Conten,Chap
 *   Row 3+: distributed video rows
 */
export function writeQueueCsv(accountName, rows, batchId = '') {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const stamp = batchId || new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const csvPath = path.join(QUEUE_DIR, `${accountName}_${stamp}.csv`);
  const statePath = path.join(QUEUE_DIR, `${accountName}_${stamp}.state.json`);
  const lines = [
    'Reel Studio Dispatch Queue,,,,',
    'ID,Page,Link File,Conten,Chap',
  ];
  for (const r of rows) {
    lines.push([
      csvCell(r.id || ''),
      csvCell(r.pageUrl || ''),
      csvCell(r.videoPath || ''),
      csvCell(r.caption || ''),
      csvCell(r.chapUrl || ''),
    ].join(','));
  }
  fs.writeFileSync(csvPath, '\uFEFF' + lines.join('\r\n'), 'utf8');

  const batches = loadLastBatches();
  batches[accountName] = {
    batchId: stamp,
    csvPath,
    statePath,
    count: rows.length,
    createdAt: new Date().toISOString(),
  };
  saveLastBatches(batches);
  return { batchId: stamp, csvPath, statePath, count: rows.length };
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    proc.kill('SIGTERM');
  }
}

export function stopPosterWorker(name) {
  const active = activeWorkers.get(name);
  if (!active) return false;
  killTree(active.proc);
  return true;
}

export function stopAllPosterWorkers() {
  let count = 0;
  for (const [, active] of activeWorkers) {
    killTree(active.proc);
    count++;
  }
  return count;
}

export function spawnPosterWorker({
  name,
  extraArgs = [],
  mode = 'Chạy tự động',
  csvPath = '',
  statePath = '',
  onLog = () => {},
  onStatus = () => {},
}) {
  if (!isPosterAvailable()) throw new Error('Không tìm thấy fb-reel-poster/post_reels.mjs.');
  if (activeWorkers.has(name)) {
    throw new Error(`Nick "${name}" đang chạy rồi — hãy bấm Dừng trước nếu muốn chạy lại.`);
  }
  const args = [SCRIPT_FILE, '--profile', name, ...extraArgs];
  onLog(name, `▶ Bắt đầu [${mode}]...`, 'info');
  const child = spawn(process.execPath, args, {
    cwd: POSTER_DIR,
    env: { ...process.env, NO_COLOR: '1' },
  });
  activeWorkers.set(name, {
    proc: child,
    mode,
    startedAt: new Date().toISOString(),
    csvPath,
    statePath,
  });
  onStatus(listPosterAccounts());

  const handleChunk = (level) => (buf) => {
    const txt = buf.toString('utf8');
    for (const line of txt.split(/\r?\n/)) {
      if (line.trim()) onLog(name, line, level);
    }
  };
  child.stdout.on('data', handleChunk('info'));
  child.stderr.on('data', handleChunk('warn'));
  child.on('error', (err) => {
    onLog(name, `❌ Lỗi khởi chạy: ${err.message}`, 'error');
    activeWorkers.delete(name);
    onStatus(listPosterAccounts());
  });
  child.on('close', (code) => {
    activeWorkers.delete(name);
    onLog(name, code === 0 ? `✅ Hoàn tất [${mode}].` : `⏹ Đã dừng [${mode}] (exit ${code}).`, code === 0 ? 'success' : 'warn');
    onStatus(listPosterAccounts());
  });
  return true;
}

export function openPosterLogin(name) {
  if (!isPosterAvailable()) throw new Error('Không tìm thấy fb-reel-poster/post_reels.mjs.');
  const cmdLine = `start "Đăng nhập FB - ${name}" cmd /k ""${process.execPath}" "${SCRIPT_FILE}" --profile ${name} --login"`;
  spawn('cmd.exe', ['/c', cmdLine], {
    cwd: POSTER_DIR,
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true,
  }).unref();
}

export function openPosterExtensions(name) {
  if (!isPosterAvailable()) throw new Error('Không tìm thấy fb-reel-poster/post_reels.mjs.');
  const cmdLine = `start "Tiện ích FB - ${name}" cmd /k ""${process.execPath}" "${SCRIPT_FILE}" --profile ${name} --extensions"`;
  spawn('cmd.exe', ['/c', cmdLine], {
    cwd: POSTER_DIR,
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true,
  }).unref();
}
