import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { parse as parseCsvSync } from 'csv-parse/sync';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const POSTER_DIR = __dirname;
const CONFIG_FILE = path.join(POSTER_DIR, 'config.json');
const ACCOUNTS_FILE = path.join(POSTER_DIR, 'accounts.json');
const SCRIPT_FILE = path.join(POSTER_DIR, 'post_reels.mjs');
const PAGES_STORE_FILE = path.join(__dirname, 'fb_poster_pages.json');
const POSTED_HISTORY_FILE = path.join(__dirname, 'posted_history.json');
const BLOCKED_PAGES_FILE = path.join(__dirname, 'blocked_pages.json');
const REELS_CACHE_FILE = path.join(__dirname, 'page_reels_cache.json');
const FB_READER_PROFILE_DIR = path.join(__dirname, 'fb-reader-profile');
const QUEUE_DIR = path.join(__dirname, 'queue');
const LAST_BATCH_FILE = path.join(QUEUE_DIR, 'last_batches.json');
const IMPORTED_PACK_FILE = path.join(QUEUE_DIR, 'imported_content_pack.json');

export function getExchangePaths() {
  const cfg = readJsonBomSafe(CONFIG_FILE, {}) || {};
  const customDir = String(cfg.exchangeDir || '').trim();
  const exchangeDir = customDir ? path.resolve(customDir) : path.resolve(__dirname, '..', 'reel-exchange');
  return {
    exchangeDir,
    contentPackFile: path.join(exchangeDir, 'content-pack.json'),
    postedReportFile: path.join(exchangeDir, 'posted-report.json'),
  };
}

export function loadContentPack(customFile = '') {
  const { contentPackFile, exchangeDir } = getExchangePaths();
  const target = customFile ? path.resolve(customFile) : (fs.existsSync(contentPackFile) ? contentPackFile : IMPORTED_PACK_FILE);
  if (!fs.existsSync(target)) {
    return { exists: false, sourceFile: target, exchangeDir, exportedAt: null, items: [], missingCount: 0 };
  }
  const raw = readJsonBomSafe(target, null);
  const rawItems = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  let missingCount = 0;
  const items = rawItems
    .filter((it) => it && typeof it === 'object')
    .map((it, idx) => {
      const videoPath = String(it.videoPath || it.outputPath || it.linkFile || '').trim();
      const existsVideo = Boolean(videoPath && fs.existsSync(videoPath));
      if (!existsVideo) missingCount++;
      const itemId = String(it.itemId || it.id || `pack_${idx + 1}`).trim();
      const caption = String(it.caption || it.content || '').trim();
      const chapUrl = String(it.chapUrl || it.linkChap1 || it.storyLink || '').trim();
      return {
        itemId,
        title: String(it.title || it.name || (videoPath ? path.basename(videoPath) : itemId)).trim(),
        presetId: String(it.presetId || '').trim(),
        presetName: String(it.presetName || '').trim(),
        thumbPath: String(it.thumbPath || '').trim(),
        projectId: String(it.projectId || it.jobId || 'exchange').trim(),
        projectName: String(it.projectName || it.jobTitle || 'Gói từ Reel Studio').trim(),
        videoPath,
        outputPath: videoPath,
        hasVideo: existsVideo,
        caption,
        chapUrl,
        sourceUrl: String(it.sourceUrl || '').trim(),
        uploader: String(it.uploader || '').trim(),
        duration: Number(it.duration || 0) || 0,
        contentStatus: String(it.contentStatus || 'ready').trim(),
        createdAt: it.createdAt || raw?.exportedAt || new Date().toISOString(),
        sourceTool: String(raw?.tool || 'reel-studio'),
      };
    });
  return {
    exists: true,
    sourceFile: target,
    exchangeDir,
    exportedAt: raw?.exportedAt || null,
    items,
    missingCount,
  };
}

export function saveImportedContentPack(items, { exportedAt = null, tool = 'manual-import' } = {}) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const payload = {
    schemaVersion: 1,
    tool,
    exportedAt: exportedAt || new Date().toISOString(),
    items: Array.isArray(items) ? items : [],
  };
  fs.writeFileSync(IMPORTED_PACK_FILE, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

export function parseCsvToPackItems(csvText, sourceLabel = 'CSV Import') {
  const clean = String(csvText || '').replace(/^\uFEFF/, '').trim();
  if (!clean) return [];
  const rows = parseCsvSync(clean, { columns: true, skip_empty_lines: true, relax_column_count: true, trim: true });
  return rows.map((r, i) => {
    const pick = (keys) => {
      for (const k of keys) {
        const hit = Object.keys(r).find((rk) => rk.trim().toLowerCase() === k);
        if (hit && String(r[hit] || '').trim()) return String(r[hit]).trim();
      }
      return '';
    };
    const videoPath = pick(['linkfile', 'videopath', 'video', 'file', 'path', 'outputpath', 'link file']);
    const caption = pick(['content', 'caption', 'text', 'description', 'nội dung']);
    const chapUrl = pick(['chapurl', 'linkchap1', 'chap1', 'link chap 1', 'link chap', 'storylink', 'url']);
    const title = pick(['title', 'name', 'tiêu đề', 'id']) || (videoPath ? path.basename(videoPath) : `CSV_${i + 1}`);
    const itemId = pick(['itemid', 'id']) || `csv_${crypto.createHash('sha1').update(`${videoPath}|${title}|${i}`).digest('hex').slice(0, 10)}`;
    return {
      itemId,
      title,
      projectId: 'csv_import',
      projectName: sourceLabel,
      videoPath,
      outputPath: videoPath,
      hasVideo: Boolean(videoPath && fs.existsSync(videoPath)),
      caption,
      chapUrl,
      sourceUrl: '',
      uploader: '',
      duration: 0,
      contentStatus: 'ready',
      createdAt: new Date().toISOString(),
    };
  }).filter((it) => it.videoPath || it.caption || it.chapUrl);
}

export function buildPostedReport() {
  const history = loadPostedHistory();
  const records = history.map((h) => ({
    id: h.id || '',
    itemId: String(h.itemId || '').trim(),
    videoPath: String(h.videoPath || '').trim(),
    videoName: String(h.videoName || (h.videoPath ? path.basename(h.videoPath) : '')).trim(),
    account: String(h.account || '').trim(),
    pageUrl: String(h.pageUrl || '').trim(),
    pageName: String(h.pageName || '').trim(),
    status: String(h.status || 'dispatched').trim(),
    postedAt: h.postedAt || h.createdAt || new Date().toISOString(),
  }));
  return {
    schemaVersion: 1,
    tool: 'fb-reel-poster',
    exportedAt: new Date().toISOString(),
    total: records.length,
    records,
  };
}

export function exportPostedReportToExchange(customFile = '') {
  const { exchangeDir, postedReportFile } = getExchangePaths();
  const target = customFile ? path.resolve(customFile) : postedReportFile;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = buildPostedReport();
  fs.writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8');
  return { ok: true, filePath: target, exchangeDir, ...payload };
}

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
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8').replace(/^\uFEFF/, ''));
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

function readJsonBomSafe(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function loadPagesStore() {
  return readJsonBomSafe(PAGES_STORE_FILE, {}) || {};
}

function savePagesStore(obj) {
  fs.writeFileSync(PAGES_STORE_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

export function loadLastBatches() {
  return readJsonBomSafe(LAST_BATCH_FILE, {}) || {};
}

function saveLastBatches(obj) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  fs.writeFileSync(LAST_BATCH_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

function getStateFilePath(acc) {
  return acc.stateFile
    ? path.resolve(POSTER_DIR, acc.stateFile)
    : path.join(POSTER_DIR, 'states', `${acc.name}.json`);
}

function readProgressFromStateFile(sf, source = 'sheet') {
  if (!sf || !fs.existsSync(sf)) return { total: 0, done: 0, skipped: 0, error: 0, entries: [], latestTs: 0, source };
  const st = readJsonBomSafe(sf, null);
  const rows = st && st.rows && typeof st.rows === 'object' ? st.rows : {};
  let done = 0;
  let skipped = 0;
  let error = 0;
  let latestTs = 0;
  const entries = [];
  for (const [rowNum, info] of Object.entries(rows)) {
    if (!info || typeof info !== 'object') continue;
    const status = String(info.status || '').toLowerCase();
    if (status === 'done') done++;
    else if (status === 'skipped') skipped++;
    else if (status === 'error') error++;
    const tsRaw = info.finishedAt || info.skippedAt || info.failedAt || '';
    const tsMs = Date.parse(tsRaw || 0) || 0;
    if (tsMs > latestTs) latestTs = tsMs;
    entries.push({
      rowNum: Number(rowNum) || rowNum,
      status,
      id: info.id || '',
      pageUrl: info.pageUrl || '',
      reason: info.reason || info.error || info.message || '',
      finishedAt: tsRaw,
    });
  }
  entries.sort((a, b) => Number(a.rowNum) - Number(b.rowNum));
  return { total: done + skipped + error, done, skipped, error, entries, latestTs, source };
}

function readSheetProgress(acc) {
  return readProgressFromStateFile(getStateFilePath(acc), 'sheet');
}

function readLatestBatchProgress(acc, lb = null) {
  const candidates = [];
  if (lb?.statePath && fs.existsSync(lb.statePath)) {
    candidates.push(lb.statePath);
  }
  if (fs.existsSync(QUEUE_DIR)) {
    const prefix = `${acc.name}_`;
    const files = fs.readdirSync(QUEUE_DIR)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.state.json'))
      .map((f) => {
        const full = path.join(QUEUE_DIR, f);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files.slice(0, 5)) {
      if (!candidates.includes(f.full)) candidates.push(f.full);
    }
  }
  for (const sf of candidates) {
    const p = readProgressFromStateFile(sf, 'batch');
    if (p.total > 0) return p;
  }
  return { total: 0, done: 0, skipped: 0, error: 0, entries: [], latestTs: 0, source: 'batch' };
}

function readBestAccountProgress(acc, lb = null) {
  const sheetProg = readSheetProgress(acc);
  const batchProg = readLatestBatchProgress(acc, lb);
  if (sheetProg.total === 0 && batchProg.total === 0) return sheetProg;
  if (sheetProg.total === 0) return batchProg;
  if (batchProg.total === 0) return sheetProg;
  // Show whichever run finished a row more recently!
  return batchProg.latestTs >= sheetProg.latestTs ? batchProg : sheetProg;
}

export function getAccountSheetProgress(name) {
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) return { total: 0, done: 0, skipped: 0, error: 0, entries: [], source: 'sheet' };
  const lb = loadLastBatches()[name] || null;
  return readBestAccountProgress(acc, lb);
}

function getLocalExtensionInfo() {
  const cfg = readJsonBomSafe(CONFIG_FILE, {}) || {};
  const extPath = String(cfg.localExtensionPath || '').trim();
  if (!extPath || !fs.existsSync(extPath)) {
    return { configured: Boolean(extPath), exists: false, extPath, name: '', version: '' };
  }
  const mfPath = path.join(extPath, 'manifest.json');
  const mf = readJsonBomSafe(mfPath, null);
  return {
    configured: true,
    exists: Boolean(mf && typeof mf === 'object'),
    extPath: path.resolve(extPath),
    name: String(mf?.name || 'Extension'),
    version: String(mf?.version || ''),
  };
}

function normWinPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isExtensionInstalledInProfile(profDir, extPath) {
  const target = normWinPath(extPath);
  if (!target) return false;
  for (const fname of ['Secure Preferences', 'Preferences']) {
    const f = path.join(profDir, 'Default', fname);
    if (!fs.existsSync(f)) continue;
    const j = readJsonBomSafe(f, null);
    const settings = j?.extensions?.settings;
    if (!settings || typeof settings !== 'object') continue;
    for (const info of Object.values(settings)) {
      if (!info || typeof info !== 'object') continue;
      if (normWinPath(info.path) === target) return true;
    }
  }
  return false;
}

function copyTextToClipboard(text) {
  const val = String(text || '');
  if (!val) return false;
  try {
    const proc = spawn('clip.exe', [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const buf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(val, 'utf16le')]);
    proc.stdin.end(buf);
    proc.unref();
    return true;
  } catch {
    return false;
  }
}

export function listPosterAccounts() {
  const list = loadPosterAccounts();
  const pagesStore = loadPagesStore();
  const lastBatches = loadLastBatches();
  const extInfo = getLocalExtensionInfo();
  return list.map((a) => {
    const profDir = getProfileDir(a);
    const hasProfile = fs.existsSync(path.join(profDir, 'Default'));
    const hasMeoExt = extInfo.exists ? isExtensionInstalledInProfile(profDir, extInfo.extPath) : false;
    const run = activeWorkers.get(a.name);
    const pcFile = getPageCheckFile(a);
    let pageCheckSummary = null;
    if (fs.existsSync(pcFile)) {
      try {
        const pc = JSON.parse(fs.readFileSync(pcFile, 'utf8').replace(/^\uFEFF/, ''));
        pageCheckSummary = pc.summary || null;
      } catch {}
    }
    const savedPages = Array.isArray(pagesStore[a.name]) ? pagesStore[a.name] : [];
    const lb = lastBatches[a.name] || null;
    const prog = readBestAccountProgress(a, lb);
    return {
      name: a.name,
      enabled: a.enabled !== false,
      hasProfile,
      extConfigured: extInfo.exists,
      extName: extInfo.name,
      hasMeoExt,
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
      sheetProgress: { total: prog.total, done: prog.done, skipped: prog.skipped, error: prog.error, source: prog.source || 'sheet' },
      lastBatch: lb,
    };
  });
}

export function getSavedPagesForAccount(name) {
  const store = loadPagesStore();
  const blocked = getBlockedPageKeys();
  const list = (Array.isArray(store[name]) ? store[name] : [])
    .filter((p) => !blocked.has(normPageKey(p.pageUrl)));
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
  const blocked = getBlockedPageKeys();
  let blockedSkipped = 0;
  for (let i = 2; i < records.length; i++) {
    const r = records[i];
    const id = String(r[colId] ?? '').trim();
    const pageUrl = String(r[colPage] ?? '').trim();
    if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) continue;
    const key = normPageKey(pageUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    if (blocked.has(key)) {
      blockedSkipped++;
      continue;
    }
    pages.push({ id, pageUrl, label: '' });
  }
  savePagesForAccount(name, pages);
  return { pages: getSavedPagesForAccount(name), blockedSkipped };
}

function parseProxyForScan(rawProxy) {
  let s = String(rawProxy || '').trim();
  if (!s) return null;
  if (!/^[a-z0-9]+:\/\//i.test(s)) {
    const parts = s.split(':');
    if (parts.length === 4) s = `http://${parts[2]}:${parts[3]}@${parts[0]}:${parts[1]}`;
    else s = `http://${s}`;
  }
  try {
    const u = new URL(s);
    if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(u.protocol.toLowerCase())) return null;
    if (!u.hostname || !u.port) return null;
    const cfg = { server: `${u.protocol}//${u.hostname}:${u.port}` };
    if (u.username) cfg.username = decodeURIComponent(u.username);
    if (u.password) cfg.password = decodeURIComponent(u.password);
    return cfg;
  } catch {
    return null;
  }
}

/**
 * Scan Facebook Pages managed by a logged-in VIA profile directly (no Google Sheet needed).
 * Runs headless with the VIA's own Chrome profile & proxy, skips blocked pages, and merges cleanly.
 */
export async function importPagesFromVia(name, { onLog = () => {} } = {}) {
  if (activeWorkers.has(name)) {
    throw new Error(`Nick "${name}" đang chạy tự động — hãy bấm "■ Dừng" trước khi nạp Page từ VIA.`);
  }
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);
  const profDir = getProfileDir(acc);
  if (!fs.existsSync(path.join(profDir, 'Default'))) {
    throw new Error(`Nick "${name}" chưa đăng nhập Facebook — hãy bấm "🔐 Login" trước.`);
  }
  const exe = findChromeExe();
  const proxyCfg = parseProxyForScan(acc.proxy);
  let ctx = null;
  try {
    onLog(`👤 Đang mở ẩn profile "${name}" để quét danh sách Page đang quản lý...`);
    ctx = await chromium.launchPersistentContext(profDir, {
      executablePath: exe,
      headless: true,
      viewport: { width: 1366, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check'],
      ...(proxyCfg ? { proxy: proxyCfg } : {}),
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(25000);

    const checkAuth = async () => {
      const cur = page.url() || '';
      const passCount = await page.locator('input[name="pass"], input[type="password"]').count().catch(() => 0);
      if (/\/(checkpoint|recover|two_step_verification)/i.test(cur)) {
        throw new Error(`Facebook đang yêu cầu xác minh/checkpoint trên "${name}" — hãy mở Login xử lý trực tiếp.`);
      }
      if (/\/login/i.test(cur) || passCount > 0) {
        throw new Error(`Phiên Facebook "${name}" đã hết hạn — vui lòng bấm "🔐 Login" đăng nhập lại.`);
      }
    };

    const extractPagesInDom = async () => page.evaluate(() => {
      const RESERVED = new Set([
        'pages', 'watch', 'marketplace', 'groups', 'events', 'gaming', 'friends',
        'bookmarks', 'notifications', 'messages', 'settings', 'help', 'ads', 'reel',
        'reels', 'stories', 'photo', 'photos', 'video', 'videos', 'login', 'checkpoint',
        'recover', 'latest', 'professional_dashboard', 'business', 'meta_ai', 'memories',
        'saved', 'feeds', 'privacy', 'policies', 'ad_center', 'insights', 'l.php',
        'share', 'sharer', 'policies', 'about', 'directory', 'me', 'home.php', 'hashtag',
        'search', 'payments', 'fundraisers', 'climate', 'blooddonations', 'covid19',
      ]);
      const BAD_LABEL_RE = /^(create|tạo|switch|chuyển|manage|quản lý|promote|quảng cáo|boost|xem thêm|see all|like|thích|follow|theo dõi|invite|mời|view|xem|more|thêm)$/i;
      const root = document.querySelector('[role="main"]') || document.body;
      const found = [];
      const seen = new Set();

      const links = [...root.querySelectorAll('a[href]')];
      for (const a of links) {
        let rawHref = a.getAttribute('href') || '';
        if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) continue;
        let u;
        try { u = new URL(rawHref, 'https://www.facebook.com'); } catch { continue; }
        if (!/(^|\.)facebook\.com$/i.test(u.hostname)) continue;

        let cleanUrl = '';
        let pageId = '';
        const pLower = u.pathname.toLowerCase();
        if (pLower === '/profile.php' || pLower === '/profile.php/') {
          const id = (u.searchParams.get('id') || '').replace(/\D/g, '');
          if (!id || id.length < 6) continue;
          cleanUrl = `https://www.facebook.com/profile.php?id=${id}`;
          pageId = id;
        } else {
          const segs = u.pathname.split('/').filter(Boolean);
          if (segs.length !== 1) continue; // Only top-level vanity Page URLs!
          const seg = segs[0];
          const segLower = seg.toLowerCase();
          if (RESERVED.has(segLower) || segLower.endsWith('.php')) continue;
          // Exclude pure short numeric or obvious non-page tokens
          if (/^\d{1,5}$/.test(seg)) continue;
          cleanUrl = `https://www.facebook.com/${seg}`;
          if (/^\d{6,}$/.test(seg)) pageId = seg;
        }

        const key = pageId ? `id:${pageId}` : cleanUrl.toLowerCase();
        // Extract best human-readable Page name
        const aria = (a.getAttribute('aria-label') || '').trim();
        const txt = (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim();
        let label = '';
        for (const cand of [txt, aria]) {
          if (!cand || cand.length < 2 || cand.length > 90) continue;
          if (BAD_LABEL_RE.test(cand)) continue;
          if (/^switch into |^chuyển sang |^create new page|^tạo trang mới|^see all /i.test(cand)) continue;
          if (/^\d+\s*(followers?|người theo dõi|likes?|lượt thích|unread|chưa đọc|notification|thông báo)/i.test(cand)) continue;
          label = cand;
          break;
        }

        if (seen.has(key)) {
          const existing = found.find((x) => x.key === key);
          if (existing && !existing.label && label) existing.label = label;
          continue;
        }
        seen.add(key);
        found.push({ key, id: pageId, pageUrl: cleanUrl, label });
      }
      return found.filter((x) => x.label || x.id);
    }).catch(() => []);

    await page.goto('https://www.facebook.com/pages/?category=your_pages&ref=bookmarks', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForTimeout(3200);
    await checkAuth();

    const collectedMap = new Map();
    const absorb = (arr) => {
      for (const item of arr) {
        if (!collectedMap.has(item.key)) {
          collectedMap.set(item.key, item);
        } else {
          const cur = collectedMap.get(item.key);
          if (!cur.label && item.label) cur.label = item.label;
          if (!cur.id && item.id) cur.id = item.id;
        }
      }
    };

    // Scroll to load all managed Pages on your_pages
    let stableRounds = 0;
    let lastCount = 0;
    for (let s = 0; s < 14; s++) {
      absorb(await extractPagesInDom());
      if (collectedMap.size === lastCount) {
        stableRounds++;
        if (stableRounds >= 3 && s >= 2) break;
      } else {
        stableRounds = 0;
        lastCount = collectedMap.size;
      }
      await page.evaluate(() => window.scrollBy(0, 900)).catch(() => {});
      await page.waitForTimeout(1000);
    }

    // Fallback: try "Pages" bookmarks / "See all profiles" switcher if your_pages was empty
    if (collectedMap.size === 0) {
      await page.goto('https://www.facebook.com/pages/?category=top', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      await page.waitForTimeout(2500);
      await checkAuth();
      absorb(await extractPagesInDom());
    }

    const discovered = [...collectedMap.values()];
    if (discovered.length === 0) {
      throw new Error(`Chưa tìm thấy Page nào trên tài khoản "${name}". Hãy đảm bảo nick này có quản lý Page hoặc dán list thủ công.`);
    }

    const blocked = getBlockedPageKeys();
    const existingList = loadPagesStore()[name] || [];
    const existingByKey = new Map();
    for (const ep of existingList) {
      existingByKey.set(normPageKey(ep.pageUrl), ep);
    }

    const merged = [...existingList];
    const mergedKeys = new Set(existingByKey.keys());
    let added = 0;
    let blockedSkipped = 0;

    for (const d of discovered) {
      const k = normPageKey(d.pageUrl);
      if (blocked.has(k)) {
        blockedSkipped++;
        continue;
      }
      if (mergedKeys.has(k)) {
        const cur = existingByKey.get(k);
        if (cur && !cur.label && d.label) cur.label = d.label;
        if (cur && !cur.id && d.id) cur.id = d.id;
        continue;
      }
      mergedKeys.add(k);
      merged.push({
        id: d.id || '',
        pageUrl: d.pageUrl,
        label: d.label || '',
      });
      added++;
    }

    savePagesForAccount(name, merged);
    const finalPages = getSavedPagesForAccount(name);
    onLog(`✅ Đã quét ${discovered.length} Page từ VIA "${name}" (+${added} mới${blockedSkipped ? `, bỏ ${blockedSkipped} Page chặn` : ''}).`);
    return {
      ok: true,
      found: discovered.length,
      added,
      blockedSkipped,
      count: finalPages.length,
      pages: finalPages,
    };
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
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

/**
 * Write a dedicated CSV for --check-pages using the VIA's "A. PAGE ĐÍCH" list
 * WITHOUT touching last_batches.json or any dispatch queue state.
 */
export function writeCheckPagesCsv(accountName, pages) {
  fs.mkdirSync(QUEUE_DIR, { recursive: true });
  const csvPath = path.join(QUEUE_DIR, `${accountName}_check_pages.csv`);
  const lines = [
    'Reel Studio Check Pages Queue,,,,',
    'ID,Page,Link File,Conten,Chap',
  ];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    lines.push([
      csvCell(p.id || p.label || `P${i + 1}`),
      csvCell(p.pageUrl || ''),
      '',
      '',
      '',
    ].join(','));
  }
  fs.writeFileSync(csvPath, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return csvPath;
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

export function resetPosterSheetState(name) {
  if (activeWorkers.has(name)) {
    throw new Error(`Hãy dừng "${name}" trước khi reset tiến độ chạy.`);
  }
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);
  let removedCount = 0;
  // 1. Delete Google Sheet state file
  const sf = acc.stateFile
    ? path.resolve(POSTER_DIR, acc.stateFile)
    : path.join(POSTER_DIR, 'states', `${acc.name}.json`);
  if (fs.existsSync(sf)) {
    try { fs.unlinkSync(sf); removedCount++; } catch {}
  }
  // 2. Delete ALL batch .state.json files for this VIA (keep .csv pairs & posted_history.json intact!)
  if (fs.existsSync(QUEUE_DIR)) {
    const prefix = `${acc.name}_`;
    for (const f of fs.readdirSync(QUEUE_DIR)) {
      if (f.startsWith(prefix) && f.endsWith('.state.json')) {
        try { fs.unlinkSync(path.join(QUEUE_DIR, f)); removedCount++; } catch {}
      }
    }
  }
  return removedCount;
}

/**
 * Completely wipe all runtime/session data for ONE VIA so a brand-new Facebook account
 * can log into a spotless Chrome profile. Keeps the VIA slot & proxy/sheet config intact.
 */
export function wipePosterAccountData(name) {
  if (activeWorkers.has(name)) {
    throw new Error(`Hãy bấm "■ Dừng" cho "${name}" trước khi xóa dữ liệu.`);
  }
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);

  const cleared = [];

  // 1. Chrome profile (cookies, sessions, history, cache, extensions, localStorage)
  const profDir = getProfileDir(acc);
  if (fs.existsSync(profDir)) {
    try {
      fs.rmSync(profDir, { recursive: true, force: true });
      cleared.push('Chrome profile');
    } catch (err) {
      throw new Error(`Không xóa được thư mục Chrome profile của "${name}" (có thể cửa sổ Chrome đang mở — hãy đóng hẳn rồi bấm lại!). Chi tiết: ${err?.message || err}`);
    }
  }

  // 2. Sheet progress state file
  const sf = getStateFilePath(acc);
  if (fs.existsSync(sf)) {
    try { fs.unlinkSync(sf); cleared.push('tiến độ Sheet'); } catch {}
  }

  // 3. Page Check report & logs folder
  const logsDir = path.join(POSTER_DIR, 'logs', acc.name);
  if (fs.existsSync(logsDir)) {
    try { fs.rmSync(logsDir, { recursive: true, force: true }); cleared.push('báo cáo Check Page & logs'); } catch {}
  }

  // 4. Saved Pages store
  const pagesStore = loadPagesStore();
  if (Object.prototype.hasOwnProperty.call(pagesStore, name)) {
    delete pagesStore[name];
    savePagesStore(pagesStore);
    cleared.push('danh sách Page');
  }

  // 5. Last dispatch batch & queue CSV/state files for this VIA
  const batches = loadLastBatches();
  if (Object.prototype.hasOwnProperty.call(batches, name)) {
    delete batches[name];
    saveLastBatches(batches);
  }
  if (fs.existsSync(QUEUE_DIR)) {
    let qCount = 0;
    const prefix = `${name}_`;
    for (const f of fs.readdirSync(QUEUE_DIR)) {
      if (f.startsWith(prefix) && (f.endsWith('.csv') || f.endsWith('.state.json'))) {
        try { fs.unlinkSync(path.join(QUEUE_DIR, f)); qCount++; } catch {}
      }
    }
    if (qCount > 0) cleared.push(`${qCount} file hàng chờ`);
  }

  // 6. Posted history entries for this VIA
  const hist = loadPostedHistory();
  const nextHist = hist.filter((h) => h.account !== name);
  if (nextHist.length !== hist.length) {
    savePostedHistory(nextHist);
    cleared.push(`${hist.length - nextHist.length} dòng lịch sử đăng`);
  }

  // 7. Cached Sheet rows for this VIA
  _sheetRowsCache.delete(name);

  return { ok: true, cleared };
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
  const extInfo = getLocalExtensionInfo();
  const copiedToClipboard = extInfo.exists ? copyTextToClipboard(extInfo.extPath) : false;
  const cmdLine = `start "Tiện ích FB - ${name}" cmd /k ""${process.execPath}" "${SCRIPT_FILE}" --profile ${name} --extensions"`;
  spawn('cmd.exe', ['/c', cmdLine], {
    cwd: POSTER_DIR,
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true,
  }).unref();
  return { ok: true, extPath: extInfo.extPath, extName: extInfo.name, copiedToClipboard };
}

/**
 * Open a VIA's exact Chrome profile directly with plain Google Chrome — NO Playwright,
 * NO CDP debugger, NO automation flags — so sites like Meofb work normally.
 */
export function openPosterNormalChrome(name) {
  if (activeWorkers.has(name)) {
    throw new Error(`Nick "${name}" đang chạy tự động — hãy bấm "■ Dừng" trước khi mở Chrome thường (tránh khóa profile).`);
  }
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);
  const chromeExe = findChromeExe();
  if (!chromeExe) throw new Error('Không tìm thấy Google Chrome trên máy.');
  const profDir = getProfileDir(acc);
  fs.mkdirSync(profDir, { recursive: true });

  const args = [
    `--user-data-dir=${profDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];

  // If VIA uses a proxy, forward host:port (never log or echo proxy credentials!)
  let hasAuthProxy = false;
  const rawProxy = String(acc.proxy || '').trim();
  if (rawProxy) {
    let norm = rawProxy;
    if (!/^[a-z0-9]+:\/\//i.test(norm)) {
      const parts = norm.split(':');
      if (parts.length === 4) norm = `http://${parts[2]}:${parts[3]}@${parts[0]}:${parts[1]}`;
      else norm = `http://${norm}`;
    }
    try {
      const u = new URL(norm);
      if (u.hostname && u.port) {
        args.push(`--proxy-server=${u.protocol}//${u.hostname}:${u.port}`);
        hasAuthProxy = Boolean(u.username || u.password);
      }
    } catch {
      // ignore malformed proxy here; Chrome still opens
    }
  }
  const extInfo = getLocalExtensionInfo();
  const extInstalled = extInfo.exists ? isExtensionInstalledInProfile(profDir, extInfo.extPath) : false;
  let copiedToClipboard = false;
  args.push('https://www.facebook.com/');
  if (extInfo.exists && !extInstalled) {
    // Branded Google Chrome 137+ removed --load-extension and signs Secure Preferences with HMAC.
    // Open chrome://extensions alongside FB and copy localExtensionPath so the user installs once in seconds.
    copiedToClipboard = copyTextToClipboard(extInfo.extPath);
    args.push('chrome://extensions');
  }

  const child = spawn(chromeExe, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return {
    ok: true,
    hasAuthProxy,
    extConfigured: extInfo.exists,
    extInstalled,
    extName: extInfo.name,
    extPath: extInfo.extPath,
    copiedToClipboard,
  };
}

/**
 * Parse Facebook cookies from common formats without logging or persisting raw values:
 * - Cookie header string: "c_user=...; xs=...; fr=...; datr=..."
 * - Full VIA line containing a cookie segment separated by "|" (extracts ONLY the cookie part)
 * - JSON array (Cookie-Editor / J2TEAM / EditThisCookie / Playwright) or { cookies: [...] }
 * - Netscape cookies.txt (tab-separated, including #HttpOnly_ lines)
 */
export function parseFacebookCookies(rawInput) {
  const input = String(rawInput || '').replace(/^\uFEFF/, '').trim();
  if (!input) {
    throw new Error('Bạn chưa dán cookie Facebook.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const defaultExpires = nowSec + 180 * 24 * 60 * 60; // 180 days so Chrome persists cookies across restarts
  const isFbDomain = (d) => {
    const clean = String(d || '').trim().toLowerCase();
    return !clean || /(^|\.)facebook\.com$/.test(clean) || /(^|\.)fb\.com$/.test(clean);
  };
  const normSameSite = (ss) => {
    const v = String(ss || '').trim().toLowerCase();
    if (v === 'no_restriction' || v === 'none') return 'None';
    if (v === 'lax') return 'Lax';
    if (v === 'strict') return 'Strict';
    return undefined;
  };
  const normExpires = (val) => {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return defaultExpires;
    const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    return sec > nowSec ? sec : sec;
  };
  const HTTP_ONLY_NAMES = new Set(['xs', 'fr', 'datr', 'sb', 'ps_l', 'ps_n', 'spin', 'oo', 'dbln']);
  const cookies = [];

  // 1) JSON array or { cookies: [...] }
  if (input.startsWith('[') || input.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(input);
    } catch {
      throw new Error('Cookie JSON không hợp lệ (kiểm tra lại định dạng copy từ Cookie-Editor / J2TEAM).');
    }
    const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.cookies) ? parsed.cookies : null);
    if (!arr) throw new Error('JSON cookie phải là mảng [...] hoặc object có trường "cookies".');
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || '').trim();
      if (!name || item.value === undefined || item.value === null) continue;
      const value = String(item.value);
      const domainRaw = String(item.domain || '.facebook.com').trim();
      if (!isFbDomain(domainRaw)) continue;
      const domain = domainRaw.startsWith('.') || !domainRaw.includes('facebook.com') ? domainRaw : `.${domainRaw}`;
      const sameSite = normSameSite(item.sameSite);
      const secure = sameSite === 'None' ? true : (item.secure !== undefined ? Boolean(item.secure) : true);
      const entry = {
        name,
        value,
        domain: domain || '.facebook.com',
        path: String(item.path || '/').trim() || '/',
        httpOnly: item.httpOnly !== undefined ? Boolean(item.httpOnly) : HTTP_ONLY_NAMES.has(name),
        secure,
        expires: normExpires(item.expirationDate ?? item.expires),
      };
      if (sameSite) entry.sameSite = sameSite;
      cookies.push(entry);
    }
  } else if (input.includes('\t')) {
    // 2) Netscape cookies.txt
    const lines = input.split(/\r?\n/);
    for (let rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;
      let httpOnly = false;
      if (line.startsWith('#HttpOnly_')) {
        httpOnly = true;
        line = line.slice('#HttpOnly_'.length);
      } else if (line.startsWith('#')) {
        continue;
      }
      const cols = line.split('\t');
      if (cols.length < 7) continue;
      const domainRaw = cols[0].trim();
      if (!isFbDomain(domainRaw)) continue;
      const pathVal = cols[2].trim() || '/';
      const secure = cols[3].trim().toUpperCase() === 'TRUE';
      const expires = normExpires(cols[4].trim());
      const name = cols[5].trim();
      const value = cols.slice(6).join('\t');
      if (!name) continue;
      cookies.push({
        name,
        value,
        domain: domainRaw || '.facebook.com',
        path: pathVal,
        httpOnly: httpOnly || HTTP_ONLY_NAMES.has(name),
        secure,
        expires,
        sameSite: secure ? 'None' : 'Lax',
      });
    }
  } else {
    // 3) Header string "c_user=...; xs=...;" (or full VIA line "UID|PASS|2FA|COOKIE|...")
    let headerStr = input;
    if (input.includes('|')) {
      const segs = input.split('|').map((s) => s.trim()).filter(Boolean);
      const cookieSeg = segs.find((s) => /\bc_user=\d+/i.test(s) && /\bxs=/i.test(s))
        || segs.find((s) => s.includes(';') && s.includes('='));
      if (cookieSeg) headerStr = cookieSeg;
    }
    headerStr = headerStr.replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, '; ').trim();
    const parts = headerStr.split(';');
    for (const part of parts) {
      const seg = part.trim();
      if (!seg) continue;
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const name = seg.slice(0, eq).trim();
      const value = seg.slice(eq + 1).trim();
      if (!name || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
      cookies.push({
        name,
        value,
        domain: '.facebook.com',
        path: '/',
        httpOnly: HTTP_ONLY_NAMES.has(name),
        secure: true,
        sameSite: 'None',
        expires: defaultExpires,
      });
    }
  }

  // Deduplicate keeping last value per name|domain|path
  const map = new Map();
  for (const c of cookies) {
    map.set(`${c.name}|${c.domain}|${c.path}`, c);
  }
  const deduped = [...map.values()];
  if (deduped.length === 0) {
    throw new Error('Không đọc được cookie Facebook hợp lệ nào. Hỗ trợ: chuỗi "c_user=...; xs=...;", JSON (Cookie-Editor/J2TEAM) hoặc Netscape.');
  }
  const cUser = deduped.find((c) => c.name === 'c_user' && String(c.value).trim());
  const xs = deduped.find((c) => c.name === 'xs' && String(c.value).trim());
  if (!cUser || !xs) {
    const missing = [!cUser ? 'c_user' : '', !xs ? 'xs' : ''].filter(Boolean).join(', ');
    throw new Error(`Cookie thiếu trường bắt buộc: ${missing}. Hãy copy đầy đủ cookie Facebook đang đăng nhập.`);
  }
  const expiredAuth = [cUser, xs].some((c) => c.expires && c.expires > 0 && c.expires < nowSec);
  if (expiredAuth) {
    throw new Error('Cookie "c_user" hoặc "xs" đã hết hạn (expirationDate nằm ở quá khứ).');
  }
  const uid = /^\d+$/.test(String(cUser.value).trim()) ? String(cUser.value).trim() : '';
  return { cookies: deduped, uid, cookieNames: deduped.map((c) => c.name) };
}

/**
 * Inject Facebook cookies directly into a VIA's Chrome persistent profile and verify login.
 * Never logs, writes to config, or returns raw cookie values.
 */
export async function loginPosterWithCookie(name, rawCookie, {
  clearExisting = true,
  verify = true,
  onLog = () => {},
} = {}) {
  if (activeWorkers.has(name)) {
    throw new Error(`Nick "${name}" đang chạy tự động — hãy bấm "■ Dừng" trước khi nạp cookie.`);
  }
  const acc = loadPosterAccounts().find((a) => a.name === name);
  if (!acc) throw new Error(`Không tìm thấy nick "${name}".`);

  const { cookies, uid } = parseFacebookCookies(rawCookie);
  const profDir = getProfileDir(acc);
  fs.mkdirSync(profDir, { recursive: true });
  const proxyCfg = parseProxyForScan(acc.proxy);

  onLog(`🍪 Đang nạp ${cookies.length} cookie vào Chrome profile "${name}"${uid ? ` (UID: ${uid})` : ''}...`);
  let ctx = null;
  try {
    const launchBase = {
      headless: true,
      viewport: { width: 1366, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check'],
      ...(proxyCfg ? { proxy: proxyCfg } : {}),
    };
    try {
      ctx = await chromium.launchPersistentContext(profDir, { ...launchBase, channel: 'chrome' });
    } catch (firstErr) {
      const msg = String(firstErr?.message || '');
      if (/ProcessSingleton|already in use|user data directory/i.test(msg)) throw firstErr;
      ctx = await chromium.launchPersistentContext(profDir, { ...launchBase, executablePath: findChromeExe() });
    }

    if (clearExisting) {
      await ctx.clearCookies({ domain: /facebook\.com$/i }).catch(() => {});
    }
    await ctx.addCookies(cookies);

    if (!verify) {
      const page = ctx.pages()[0] || (await ctx.newPage());
      await page.goto('https://www.facebook.com/robots.txt', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1000);
      return {
        ok: true,
        status: 'saved',
        uid,
        cookieCount: cookies.length,
        message: `Đã nạp ${cookies.length} cookie vào "${name}"${uid ? ` (UID: ${uid})` : ''} (chưa kiểm tra online).`,
      };
    }

    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(25000);
    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2600);

    const cur = page.url() || '';
    const passVisible = await page.locator('input[name="pass"], input[type="password"]').first().isVisible().catch(() => false);
    const afterCookies = await ctx.cookies('https://www.facebook.com').catch(() => []);
    const hasCUser = afterCookies.some((c) => c.name === 'c_user' && String(c.value).trim());
    const hasXs = afterCookies.some((c) => c.name === 'xs' && String(c.value).trim());

    // Wait briefly so Chrome flushes cookie SQLite store to disk before close
    await page.waitForTimeout(1200);

    if (/\/(checkpoint|recover|two_step_verification)/i.test(cur)) {
      return {
        ok: true,
        status: 'checkpoint',
        uid,
        cookieCount: cookies.length,
        message: `Đã nạp ${cookies.length} cookie (UID: ${uid || '—'}), nhưng Facebook đang yêu cầu xác minh/checkpoint — hãy bấm "🌐 Mở" hoặc "🔐 Login" để xử lý.`,
      };
    }
    if (/\/login/i.test(cur) || passVisible || !hasCUser || !hasXs) {
      return {
        ok: false,
        status: 'invalid',
        uid,
        cookieCount: cookies.length,
        message: `Cookie không hợp lệ hoặc đã hết hạn (Facebook vẫn hiện trang đăng nhập trên "${name}").`,
      };
    }

    const accountNameHint = await page.evaluate(() => {
      const a = document.querySelector('a[aria-label*="Trang cá nhân"], a[aria-label*="Profile"], svg[aria-label*="Trang cá nhân"], svg[aria-label*="Profile"]');
      if (a) return (a.getAttribute('aria-label') || '').trim();
      return '';
    }).catch(() => '');

    return {
      ok: true,
      status: 'ok',
      uid,
      cookieCount: cookies.length,
      accountHint: accountNameHint ? accountNameHint.slice(0, 60) : '',
      message: `✅ Đăng nhập bằng cookie thành công cho "${name}"${uid ? ` (UID: ${uid})` : ''} — đã lưu ${cookies.length} cookie vào Chrome profile!`,
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/ProcessSingleton|already in use|user data directory|Target page, context or browser has been closed/i.test(msg)) {
      throw new Error(`Chrome profile của "${name}" đang mở — hãy đóng cửa sổ Chrome đó rồi thử nạp cookie lại.`);
    }
    throw err;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}

// ================= PER-PAGE POSTED HISTORY & REAL REELS SCANNER =================
function findChromeExe() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

export function normPageKey(u) {
  const s = String(u || '').trim().toLowerCase();
  if (!s) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (/profile\.php/i.test(parsed.pathname)) {
      const id = parsed.searchParams.get('id');
      if (id) return `id:${id.replace(/\D/g, '')}`;
    }
    const host = parsed.hostname.replace(/^(www\.|m\.|web\.|mbasic\.)/i, '');
    const p = parsed.pathname.replace(/\/+$/, '');
    return `${host}${p}`;
  } catch {
    return s.replace(/\/+$/, '');
  }
}

export function loadPostedHistory() {
  const raw = readJsonBomSafe(POSTED_HISTORY_FILE, []);
  return Array.isArray(raw) ? raw : [];
}

// ================= GLOBAL PAGE BLACKLIST (persists across dead/replaced VIAs) =================
export function loadBlockedPages() {
  const raw = readJsonBomSafe(BLOCKED_PAGES_FILE, []);
  return Array.isArray(raw) ? raw : [];
}

function saveBlockedPages(list) {
  fs.writeFileSync(BLOCKED_PAGES_FILE, JSON.stringify(list, null, 2), 'utf8');
}

export function getBlockedPageKeys() {
  return new Set(loadBlockedPages().map((b) => normPageKey(b.pageUrl || b.key)).filter(Boolean));
}

export function addBlockedPages(entries = [], defaultReason = 'Đã lọc/xóa') {
  const list = loadBlockedPages();
  const byKey = new Map(list.map((b) => [normPageKey(b.pageUrl || b.key), b]));
  const now = new Date().toISOString();
  let added = 0;
  for (const e of entries) {
    const pageUrl = String(e?.pageUrl || '').trim();
    const key = normPageKey(pageUrl);
    if (!key) continue;
    if (byKey.has(key)) {
      const ex = byKey.get(key);
      if (e.pageName && !ex.pageName) ex.pageName = String(e.pageName).trim();
      if (e.reason) ex.reason = String(e.reason).trim();
      continue;
    }
    const rec = {
      key,
      pageUrl,
      pageName: String(e?.pageName || e?.id || '').trim(),
      reason: String(e?.reason || defaultReason).trim(),
      fromAccount: String(e?.fromAccount || '').trim(),
      blockedAt: now,
    };
    list.unshift(rec);
    byKey.set(key, rec);
    added++;
  }
  saveBlockedPages(list);

  // Strip newly blocked Pages from EVERY VIA's saved list immediately
  const blockedSet = new Set(byKey.keys());
  const store = loadPagesStore();
  let storeChanged = false;
  for (const accName of Object.keys(store)) {
    const orig = Array.isArray(store[accName]) ? store[accName] : [];
    const filtered = orig.filter((p) => !blockedSet.has(normPageKey(p.pageUrl)));
    if (filtered.length !== orig.length) {
      store[accName] = filtered;
      storeChanged = true;
    }
  }
  if (storeChanged) savePagesStore(store);

  return { added, total: list.length, blocked: list };
}

export function removeBlockedPage(pageUrl) {
  const key = normPageKey(pageUrl);
  const list = loadBlockedPages();
  const next = list.filter((b) => normPageKey(b.pageUrl || b.key) !== key);
  if (next.length === list.length) return { removed: false, blocked: list };
  saveBlockedPages(next);
  return { removed: true, blocked: next };
}

export function clearAllBlockedPages() {
  const list = loadBlockedPages();
  saveBlockedPages([]);
  return { removed: list.length, blocked: [] };
}

function savePostedHistory(list) {
  fs.writeFileSync(POSTED_HISTORY_FILE, JSON.stringify(list, null, 2), 'utf8');
}

export function recordPostedHistory(accountName, rows, contentsByItemId = new Map(), status = 'dispatched') {
  const hist = loadPostedHistory();
  const now = Date.now();
  const iso = new Date(now).toISOString();
  let added = 0;

  for (const r of (Array.isArray(rows) ? rows : [])) {
    const pageUrl = String(r.pageUrl || '').trim();
    const videoPath = String(r.videoPath || '').trim();
    if (!pageUrl || !videoPath) continue;
    const pKey = normPageKey(pageUrl);
    // Avoid duplicating exact same dispatch within 60 seconds
    const dup = hist.find((h) =>
      normPageKey(h.pageUrl) === pKey
      && h.account === accountName
      && h.videoPath === videoPath
      && (now - Date.parse(h.postedAt || 0)) < 60000
    );
    if (dup) continue;

    const src = r.itemId ? contentsByItemId.get(String(r.itemId)) : null;
    hist.unshift({
      historyId: `ph_${now}_${crypto.randomBytes(3).toString('hex')}`,
      postedAt: iso,
      status,
      account: accountName,
      pageId: String(r.id || '').trim(),
      pageUrl,
      itemId: String(r.itemId || src?.itemId || ''),
      reelId: String(src?.reelId || ''),
      reelUrl: String(src?.reelUrl || ''),
      title: String(src?.title || r.videoName || path.basename(videoPath, path.extname(videoPath))),
      presetName: String(src?.presetName || ''),
      project: String(src?.project || ''),
      videoPath,
      sourceVideoPath: String(src?.sourceVideoPath || ''),
      caption: String(r.caption ?? src?.cleanCaption ?? ''),
      chapUrl: String(r.chapUrl ?? src?.chapUrl ?? ''),
      scrapedTitle: String(src?.scrapedTitle || ''),
      scrapedJsonPath: String(src?.scrapedJsonPath || ''),
      scrapedTxtPath: String(src?.scrapedTxtPath || ''),
      sourceUrls: Array.isArray(src?.sourceUrls) ? [...src.sourceUrls] : [],
    });
    added++;
  }

  if (added > 0) {
    savePostedHistory(hist.slice(0, 2000));
  }
  return added;
}

export function deletePostedHistoryItem(historyId) {
  const hist = loadPostedHistory();
  const next = hist.filter((h) => h.historyId !== historyId);
  if (next.length === hist.length) return false;
  savePostedHistory(next);
  return true;
}

/**
 * Restore the exact previous (Page ↔ Video + Caption + Link Chap 1) pairs for one VIA.
 * Prefers the newest multi-row queue CSV in outputs/fb_queue/<name>_*.csv (so a quick
 * 1-video "Đăng lại ngay" click never hides yesterday's full 44-row batch!), then falls
 * back to any 1-row CSV, then to posted_history.json grouped by Page.
 */
export function loadPreviousPairsForAccount(name) {
  const accName = String(name || '').trim();
  if (!validPosterName(accName)) throw new Error('Tên VIA không hợp lệ.');

  const blockedKeys = getBlockedPageKeys();
  const hist = loadPostedHistory();
  const metaByFile = new Map();
  for (const h of hist) {
    if (!h.videoPath) continue;
    const fk = String(h.videoPath).toLowerCase();
    if (!metaByFile.has(fk)) {
      metaByFile.set(fk, {
        itemId: String(h.itemId || ''),
        presetName: String(h.presetName || ''),
        title: String(h.title || ''),
      });
    }
  }

  const readCsvBatchRows = (csvPath) => {
    try {
      const text = fs.readFileSync(csvPath, 'utf8');
      const records = parseCsv(text);
      if (records.length < 3) return [];
      const headers = records[1].map((h) => String(h || '').trim().toLowerCase());
      const findCol = (cands, fb) => {
        const i = headers.findIndex((h) => cands.some((c) => h.includes(c)));
        return i >= 0 ? i : fb;
      };
      const colId = findCol(['id'], 0);
      const colPage = findCol(['page'], 1);
      const colFile = findCol(['link file', 'file', 'video'], 2);
      const colCap = findCol(['conten', 'content', 'caption'], 3);
      const colChap = findCol(['chap', 'link chap', 'comment'], 4);
      const out = [];
      for (let i = 2; i < records.length; i++) {
        const r = records[i];
        const pageUrl = String(r[colPage] ?? '').trim();
        const videoPath = String(r[colFile] ?? '').trim();
        if (!pageUrl || !videoPath) continue;
        out.push({
          id: String(r[colId] ?? '').trim() || `R${i - 1}`,
          pageUrl,
          videoPath,
          caption: String(r[colCap] ?? '').replace(/\r\n/g, '\n').trim(),
          chapUrl: String(r[colChap] ?? '').trim(),
        });
      }
      return out;
    } catch {
      return [];
    }
  };

  let rawRows = [];
  let source = '';
  let sourceLabel = '';
  let batchTime = '';

  if (fs.existsSync(QUEUE_DIR)) {
    const prefix = `${accName}_`;
    const candidates = fs.readdirSync(QUEUE_DIR)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.csv'))
      .map((f) => {
        const full = path.join(QUEUE_DIR, f);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { f, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    let firstSingle = null;
    for (const c of candidates) {
      const parsed = readCsvBatchRows(c.full);
      if (parsed.length >= 2) {
        rawRows = parsed;
        source = 'queue_csv';
        batchTime = new Date(c.mtimeMs).toISOString();
        sourceLabel = `${c.f} (${new Date(c.mtimeMs).toLocaleString('vi-VN')})`;
        break;
      }
      if (!firstSingle && parsed.length === 1) {
        firstSingle = { c, parsed };
      }
    }
    if (rawRows.length === 0 && firstSingle) {
      rawRows = firstSingle.parsed;
      source = 'queue_csv';
      batchTime = new Date(firstSingle.c.mtimeMs).toISOString();
      sourceLabel = `${firstSingle.c.f} (${new Date(firstSingle.c.mtimeMs).toLocaleString('vi-VN')})`;
    }
  }

  // Fallback to posted_history.json (newest entry per Page for this VIA)
  if (rawRows.length === 0) {
    const seenPage = new Set();
    const accKey = accName.toLowerCase();
    for (const h of hist) {
      if (String(h.account || '').trim().toLowerCase() !== accKey) continue;
      const pk = normPageKey(h.pageUrl);
      if (!pk || seenPage.has(pk)) continue;
      if (!h.videoPath) continue;
      seenPage.add(pk);
      rawRows.push({
        id: String(h.pageId || '').trim() || `R${rawRows.length + 1}`,
        pageUrl: String(h.pageUrl || '').trim(),
        videoPath: String(h.videoPath || '').trim(),
        caption: String(h.caption || '').trim(),
        chapUrl: String(h.chapUrl || '').trim(),
        itemId: String(h.itemId || ''),
        presetName: String(h.presetName || ''),
        videoName: String(h.title || ''),
      });
    }
    if (rawRows.length > 0) {
      source = 'posted_history';
      sourceLabel = 'lịch sử đăng gần nhất theo từng Page';
    }
  }

  if (rawRows.length === 0) {
    return {
      ok: true,
      account: accName,
      source: 'none',
      sourceLabel: '',
      batchTime: '',
      rows: [],
      skippedBlocked: 0,
      skippedMissingVideo: 0,
    };
  }

  let skippedBlocked = 0;
  let skippedMissingVideo = 0;
  const rows = [];
  for (let i = 0; i < rawRows.length; i++) {
    const r = rawRows[i];
    if (blockedKeys.has(normPageKey(r.pageUrl))) {
      skippedBlocked++;
      continue;
    }
    if (!fs.existsSync(r.videoPath)) {
      skippedMissingVideo++;
      continue;
    }
    const meta = metaByFile.get(String(r.videoPath).toLowerCase()) || {};
    rows.push({
      account: accName,
      id: r.id || `R${i + 1}`,
      pageUrl: r.pageUrl,
      videoPath: r.videoPath,
      videoName: r.videoName || meta.title || path.basename(r.videoPath, path.extname(r.videoPath)),
      presetName: r.presetName || meta.presetName || '',
      caption: r.caption || '',
      chapUrl: r.chapUrl || '',
      itemId: r.itemId || meta.itemId || '',
    });
  }

  return {
    ok: true,
    account: accName,
    source,
    sourceLabel,
    batchTime,
    rows,
    skippedBlocked,
    skippedMissingVideo,
  };
}

export function getPostedHistoryStats() {
  const hist = loadPostedHistory();
  const pagesByItem = {}; // itemId -> Set(pageUrl)
  const itemsByPage = {}; // normPageUrl -> Set(itemId / videoPath)
  const viaPagesByItem = {}; // itemId -> { account -> Set(pageUrl) }
  for (const h of hist) {
    const pKey = normPageKey(h.pageUrl);
    const acc = String(h.account || '').trim();
    if (h.itemId) {
      if (!pagesByItem[h.itemId]) pagesByItem[h.itemId] = new Set();
      pagesByItem[h.itemId].add(pKey);
      if (acc) {
        if (!viaPagesByItem[h.itemId]) viaPagesByItem[h.itemId] = {};
        if (!viaPagesByItem[h.itemId][acc]) viaPagesByItem[h.itemId][acc] = new Set();
        viaPagesByItem[h.itemId][acc].add(pKey);
      }
    }
    if (pKey) {
      if (!itemsByPage[pKey]) itemsByPage[pKey] = new Set();
      if (h.itemId) itemsByPage[pKey].add(h.itemId);
      if (h.videoPath) itemsByPage[pKey].add(h.videoPath);
    }
  }
  const postedCountByItem = {};
  for (const [k, s] of Object.entries(pagesByItem)) postedCountByItem[k] = s.size;
  const postedKeysByPage = {};
  for (const [k, s] of Object.entries(itemsByPage)) postedKeysByPage[k] = [...s];
  const postedViasByItem = {};
  for (const [itemId, accMap] of Object.entries(viaPagesByItem)) {
    postedViasByItem[itemId] = {};
    for (const [acc, set] of Object.entries(accMap)) {
      postedViasByItem[itemId][acc] = set.size;
    }
  }
  return { postedCountByItem, postedKeysByPage, postedViasByItem };
}

/**
 * Scan all dispatch queue state files (outputs/fb_queue/*.state.json) and Sheet state files
 * (state.json / states/<nick>.json) to compute the real latest post status & last successful
 * post timestamp for every (account, pageUrl) and globally per pageUrl.
 */
export function getPageDispatchStatuses() {
  const byAccPage = {}; // `${acc}|${pKey}` -> { latestStatus, latestAt, latestTs, lastSuccessAt, lastSuccessTs, reason, source }
  const lastSuccessByPage = {}; // pKey -> { at, ts, account, source }

  const ingestRow = (accName, pageUrl, statusRaw, finishedAt, reason, source) => {
    const pKey = normPageKey(pageUrl);
    if (!pKey) return;
    const accKey = String(accName || '').trim().toLowerCase();
    const status = String(statusRaw || '').toLowerCase();
    const ts = Date.parse(finishedAt || '') || 0;
    const key = `${accKey}|${pKey}`;
    if (!byAccPage[key]) {
      byAccPage[key] = {
        latestStatus: '',
        latestAt: '',
        latestTs: 0,
        lastSuccessAt: '',
        lastSuccessTs: 0,
        reason: '',
        source: '',
      };
    }
    const rec = byAccPage[key];
    if (ts >= rec.latestTs && (status === 'done' || status === 'error' || status === 'skipped')) {
      rec.latestStatus = status;
      rec.latestAt = finishedAt || '';
      rec.latestTs = ts;
      rec.reason = String(reason || '').slice(0, 180);
      rec.source = source;
    }
    if (status === 'done' && ts >= rec.lastSuccessTs) {
      rec.lastSuccessAt = finishedAt || '';
      rec.lastSuccessTs = ts;
    }
    if (status === 'done') {
      if (!lastSuccessByPage[pKey] || ts >= lastSuccessByPage[pKey].ts) {
        lastSuccessByPage[pKey] = { at: finishedAt || '', ts, account: accName, source };
      }
    }
  };

  // 1. Dispatch queue state files: outputs/fb_queue/<account>_<stamp>.state.json
  if (fs.existsSync(QUEUE_DIR)) {
    const files = fs.readdirSync(QUEUE_DIR).filter((f) => f.endsWith('.state.json'));
    for (const f of files) {
      const m = f.match(/^(.+)_\d{14}\.state\.json$/);
      const accName = m ? m[1] : f.split('_')[0];
      const st = readJsonBomSafe(path.join(QUEUE_DIR, f), null);
      const rows = st && st.rows && typeof st.rows === 'object' ? st.rows : {};
      for (const info of Object.values(rows)) {
        if (!info || typeof info !== 'object') continue;
        const tsRaw = info.finishedAt || info.skippedAt || info.failedAt || '';
        ingestRow(accName, info.pageUrl, info.status, tsRaw, info.reason || info.error || info.message || '', 'dispatch');
      }
    }
  }

  // 2. Google Sheet state files configured in accounts.json
  const scannedStateFiles = new Set();
  const accs = loadPosterAccounts();
  for (const acc of accs) {
    const sf = getStateFilePath(acc);
    scannedStateFiles.add(path.resolve(sf).toLowerCase());
    const prog = readSheetProgress(acc);
    for (const e of prog.entries) {
      ingestRow(acc.name, e.pageUrl, e.status, e.finishedAt, e.reason || '', 'sheet');
    }
  }

  // 3. Fallback scan of fb-reel-poster/states/*.json and root state.json (handles renamed/custom state files!)
  const statesDir = path.join(POSTER_DIR, 'states');
  if (fs.existsSync(statesDir)) {
    for (const f of fs.readdirSync(statesDir).filter((x) => x.endsWith('.json'))) {
      const full = path.resolve(statesDir, f);
      if (scannedStateFiles.has(full.toLowerCase())) continue;
      scannedStateFiles.add(full.toLowerCase());
      const accName = path.basename(f, '.json');
      const st = readJsonBomSafe(full, null);
      const rows = st && st.rows && typeof st.rows === 'object' ? st.rows : {};
      for (const info of Object.values(rows)) {
        if (!info || typeof info !== 'object') continue;
        const tsRaw = info.finishedAt || info.skippedAt || info.failedAt || '';
        ingestRow(accName, info.pageUrl, info.status, tsRaw, info.reason || info.error || info.message || '', 'sheet');
      }
    }
  }
  const rootState = path.resolve(POSTER_DIR, 'state.json');
  if (fs.existsSync(rootState) && !scannedStateFiles.has(rootState.toLowerCase())) {
    const st = readJsonBomSafe(rootState, null);
    const rows = st && st.rows && typeof st.rows === 'object' ? st.rows : {};
    for (const info of Object.values(rows)) {
      if (!info || typeof info !== 'object') continue;
      const tsRaw = info.finishedAt || info.skippedAt || info.failedAt || '';
      ingestRow('nick1', info.pageUrl, info.status, tsRaw, info.reason || info.error || info.message || '', 'sheet');
    }
  }

  const dispatchStatusByAccPage = {};
  for (const [k, v] of Object.entries(byAccPage)) {
    dispatchStatusByAccPage[k] = {
      latestStatus: v.latestStatus,
      latestAt: v.latestAt,
      lastSuccessAt: v.lastSuccessAt,
      reason: v.reason,
      source: v.source,
    };
  }
  const cleanLastByPage = {};
  for (const [k, v] of Object.entries(lastSuccessByPage)) {
    cleanLastByPage[k] = { at: v.at, account: v.account, source: v.source };
  }
  return { dispatchStatusByAccPage, lastSuccessByPage: cleanLastByPage };
}

function loadReelsCache() {
  if (!fs.existsSync(REELS_CACHE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(REELS_CACHE_FILE, 'utf8')) || {}; } catch { return {}; }
}

function saveReelsCache(obj) {
  fs.writeFileSync(REELS_CACHE_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

// Cache parsed Google Sheet rows per account for 60s so opening Page history modals is instant
// Row 1 (index 0) is strictly ignored.
const _sheetRowsCache = new Map(); // accName -> { ts, rows: [{rowNum,id,pageUrl,videoPath,caption,chapUrl}] }

async function loadSheetRowsCached(acc) {
  if (!acc || !acc.sheet || /^DAN_LINK/i.test(acc.sheet)) return [];
  const cached = _sheetRowsCache.get(acc.name);
  if (cached && Date.now() - cached.ts < 60000) return cached.rows;
  try {
    const csvUrl = acc.sheet.includes('/export?') ? acc.sheet : toCsvExportUrl(acc.sheet);
    const res = await fetch(csvUrl, { redirect: 'follow' });
    if (!res.ok) return cached ? cached.rows : [];
    const csvText = await res.text();
    if (/^\s*<!doctype html/i.test(csvText)) return cached ? cached.rows : [];
    const records = parseCsv(csvText);
    if (records.length < 3) return [];
    const headers = records[1].map((h) => String(h || '').trim().toLowerCase());
    const findCol = (cands, fallback) => {
      const idx = headers.findIndex((h) => cands.some((c) => h.includes(c)));
      return idx >= 0 ? idx : fallback;
    };
    const colId = findCol(['id'], 0);
    const colPage = findCol(['page'], 1);
    const colFile = findCol(['link file', 'file', 'video'], 2);
    const colContent = findCol(['conten', 'content', 'caption'], 3);
    const colChap = findCol(['chap', 'link chap', 'comment'], 4);
    const rows = [];
    for (let i = 2; i < records.length; i++) {
      const r = records[i];
      const pageUrl = String(r[colPage] ?? '').trim();
      const videoPath = String(r[colFile] ?? '').trim();
      if (!pageUrl && !videoPath) continue;
      rows.push({
        rowNum: i + 1,
        id: String(r[colId] ?? '').trim(),
        pageUrl,
        videoPath,
        caption: String(r[colContent] ?? '').replace(/\r\n/g, '\n').trim(),
        chapUrl: String(r[colChap] ?? '').trim(),
      });
    }
    _sheetRowsCache.set(acc.name, { ts: Date.now(), rows });
    return rows;
  } catch {
    return cached ? cached.rows : [];
  }
}

export async function getPagePostedHistory(pageUrl) {
  const pKey = normPageKey(pageUrl);
  const direct = loadPostedHistory()
    .filter((h) => normPageKey(h.pageUrl) === pKey)
    .map((h) => ({
      ...h,
      source: h.source || 'dispatch',
      hasVideo: Boolean(h.videoPath && fs.existsSync(h.videoPath)),
      hasSourceVideo: Boolean(h.sourceVideoPath && fs.existsSync(h.sourceVideoPath)),
      thumbUrl: h.videoPath && fs.existsSync(h.videoPath) ? `/api/video-thumb?path=${encodeURIComponent(h.videoPath)}` : '',
    }));

  // Also pull videos already posted directly from Google Sheets (state.json / states/<nick>.json)!
  const sheetEntries = [];
  const accs = loadPosterAccounts();
  for (const acc of accs) {
    const prog = readSheetProgress(acc);
    const matchingDone = prog.entries.filter((e) => e.status === 'done' && normPageKey(e.pageUrl) === pKey);
    if (matchingDone.length === 0) continue;
    const rows = await loadSheetRowsCached(acc);
    for (const stRow of matchingDone) {
      const rowData = rows.find((r) => r.rowNum === Number(stRow.rowNum))
        || rows.find((r) => normPageKey(r.pageUrl) === pKey);
      const vidPath = rowData?.videoPath || '';
      const hasVid = Boolean(vidPath && fs.existsSync(vidPath));
      sheetEntries.push({
        historyId: `sheet_${acc.name}_${stRow.rowNum}`,
        postedAt: stRow.finishedAt || '',
        status: 'sheet_done',
        source: 'sheet',
        rowNum: stRow.rowNum,
        account: acc.name,
        pageId: rowData?.id || stRow.id || '',
        pageUrl: stRow.pageUrl || pageUrl,
        itemId: '',
        reelId: '',
        reelUrl: '',
        title: vidPath ? path.basename(vidPath, path.extname(vidPath)) : `Dòng Sheet #${stRow.rowNum}`,
        presetName: `Google Sheet · Dòng ${stRow.rowNum}`,
        project: '',
        videoPath: vidPath,
        sourceVideoPath: '',
        caption: rowData?.caption || '',
        chapUrl: rowData?.chapUrl || '',
        hasVideo: hasVid,
        hasSourceVideo: false,
        thumbUrl: hasVid ? `/api/video-thumb?path=${encodeURIComponent(vidPath)}` : '',
      });
    }
  }

  const sorted = [...direct, ...sheetEntries].sort((a, b) => (Date.parse(b.postedAt || 0) || 0) - (Date.parse(a.postedAt || 0) || 0));
  // Deduplicate repeated dispatches of the exact same video+page+account (keep latest + repeatCount)
  const deduped = [];
  const seenMap = new Map();
  for (const h of sorted) {
    const fileKey = h.videoPath ? path.basename(h.videoPath).toLowerCase() : String(h.title || '').toLowerCase();
    const key = `${h.account || ''}|${fileKey}|${h.source || ''}`;
    if (seenMap.has(key)) {
      const existing = seenMap.get(key);
      existing.repeatCount = (existing.repeatCount || 1) + 1;
      continue;
    }
    const item = { ...h, repeatCount: 1 };
    seenMap.set(key, item);
    deduped.push(item);
  }
  const cache = loadReelsCache();
  return {
    pageUrl,
    history: deduped,
    cachedScan: cache[pKey] || null,
  };
}

function toReelsTabUrl(pageUrl) {
  try {
    const u = new URL(String(pageUrl || '').trim());
    if (/profile\.php/i.test(u.pathname)) {
      u.searchParams.set('sk', 'reels_tab');
      return u.toString();
    }
    u.pathname = u.pathname.replace(/\/+$/, '') + '/reels/';
    u.search = '';
    return u.toString();
  } catch {
    return String(pageUrl || '').trim();
  }
}

function parseViewLabelToNum(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return 0;
  const m = s.match(/([\d.,]+)(K|M|B|N|TR|TY|TỶ)?/i);
  if (!m) return 0;
  let numStr = m[1];
  const suf = (m[2] || '').toUpperCase();
  if (suf) {
    numStr = numStr.replace(',', '.');
    const mult = suf === 'K' || suf === 'N' ? 1e3
      : suf === 'M' || suf === 'TR' ? 1e6
      : suf === 'B' || suf === 'TY' || suf === 'TỶ' ? 1e9
      : 1;
    const n = parseFloat(numStr);
    return Number.isFinite(n) ? Math.round(n * mult) : 0;
  }
  const n = parseInt(numStr.replace(/[.,]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

export async function scanPageReels({
  pageUrl,
  accountName = '',
  maxReels = 12,
  onLog = () => {},
}) {
  const cleanUrl = String(pageUrl || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) throw new Error('Link Page không hợp lệ.');

  // Choose an idle logged-in Chrome profile (prefer the Page's own VIA profile, fallback to fb-reader-profile)
  let profileDir = '';
  let usedProfile = '';
  if (accountName && !activeWorkers.has(accountName)) {
    const acc = loadPosterAccounts().find((a) => a.name === accountName);
    if (acc) {
      const pd = getProfileDir(acc);
      if (fs.existsSync(path.join(pd, 'Default'))) {
        profileDir = pd;
        usedProfile = accountName;
      }
    }
  }
  if (!profileDir && fs.existsSync(path.join(FB_READER_PROFILE_DIR, 'Default'))) {
    profileDir = FB_READER_PROFILE_DIR;
    usedProfile = 'fb-reader-profile';
  }
  if (!profileDir) {
    throw new Error('Chưa có hồ sơ Chrome Facebook rảnh để quét — hãy đăng nhập FB ở Cài đặt hoặc chờ VIA chạy xong.');
  }

  const targetUrl = toReelsTabUrl(cleanUrl);
  const exe = findChromeExe();
  let ctx = null;
  try {
    onLog(`🔎 Đang quét ẩn danh sách Reels của Page (${usedProfile}): ${targetUrl}`);
    ctx = await chromium.launchPersistentContext(profileDir, {
      executablePath: exe,
      headless: true,
      viewport: { width: 1280, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(25000);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2600);

    const cur = page.url();
    const passCount = await page.locator('input[name="pass"], input[type="password"]').count().catch(() => 0);
    if (/\/(checkpoint|recover|two_step_verification)/i.test(cur)) {
      throw new Error(`Facebook đang yêu cầu xác minh/checkpoint trên "${usedProfile}" — hãy mở Login xử lý trực tiếp.`);
    }
    if (/\/login/i.test(cur) || passCount > 0) {
      throw new Error(`Phiên Facebook "${usedProfile}" đã hết hạn — vui lòng đăng nhập lại.`);
    }

    // Light scroll to load recent Reels tiles
    await page.evaluate(() => window.scrollBy(0, 700)).catch(() => {});
    await page.waitForTimeout(1200);

    const rawItems = await page.evaluate((limit) => {
      const seen = new Set();
      const out = [];
      const links = [...document.querySelectorAll('a[href*="/reel/"]')];
      for (const a of links) {
        const href = a.getAttribute('href') || a.href || '';
        const m = href.match(/\/reel\/(\d+)/);
        if (!m) continue;
        const id = m[1];
        if (seen.has(id)) continue;
        seen.add(id);

        const img = a.querySelector('img');
        const thumb = img ? (img.currentSrc || img.src || '') : '';
        const rawText = (a.innerText || '').replace(/\s+/g, ' ').trim();
        const aria = (a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        // Extract view token like "12.4K", "1,2 Tr", "532", "8.1K views"
        const vm = rawText.match(/(\d+(?:[.,]\d+)?\s*(?:K|M|B|N|Tr|Tỷ|Ty)?)(?:\s*(?:views?|lượt xem|plays?))?$/i)
          || rawText.match(/(\d+(?:[.,]\d+)?\s*(?:K|M|B|N|Tr|Tỷ|Ty))/i);
        const viewsLabel = vm ? vm[1].trim() : '';

        out.push({
          reelId: id,
          reelUrl: `https://www.facebook.com/reel/${id}`,
          viewsLabel,
          label: (aria || rawText).slice(0, 140),
          thumb,
        });
        if (out.length >= limit) break;
      }
      return out;
    }, Math.max(3, Math.min(24, Number(maxReels) || 12)));

    const reels = rawItems
      .map((it) => ({
        ...it,
        views: parseViewLabelToNum(it.viewsLabel),
      }))
      .sort((a, b) => (b.views || 0) - (a.views || 0));

    const payload = {
      pageUrl: cleanUrl,
      targetUrl,
      scannedAt: new Date().toISOString(),
      usedProfile,
      reels,
    };
    const cache = loadReelsCache();
    cache[normPageKey(cleanUrl)] = payload;
    saveReelsCache(cache);
    onLog(`✅ Đã quét được ${reels.length} Reels trên Page.`);
    return payload;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
}
