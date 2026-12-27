import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  POSTER_DIR,
  isPosterAvailable,
  validPosterName,
  loadPosterAccounts,
  savePosterAccounts,
  listPosterAccounts,
  getPageCheckReport,
  getAccountSheetProgress,
  getPageDispatchStatuses,
  getSavedPagesForAccount,
  savePagesForAccount,
  importPagesFromSheet,
  importPagesFromVia,
  writeQueueCsv,
  writeCheckPagesCsv,
  spawnPosterWorker,
  stopPosterWorker,
  stopAllPosterWorkers,
  resetPosterSheetState,
  wipePosterAccountData,
  openPosterLogin,
  loginPosterWithCookie,
  openPosterExtensions,
  openPosterNormalChrome,
  loadLastBatches,
  loadBlockedPages,
  getBlockedPageKeys,
  normPageKey,
  addBlockedPages,
  removeBlockedPage,
  clearAllBlockedPages,
  recordPostedHistory,
  getPagePostedHistory,
  getPostedHistoryStats,
  deletePostedHistoryItem,
  loadPreviousPairsForAccount,
  scanPageReels,
  getExchangePaths,
  loadContentPack,
  saveImportedContentPack,
  parseCsvToPackItems,
  buildPostedReport,
  exportPostedReportToExchange,
} from './poster_core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3456);
const UI_FILE = path.join(__dirname, 'ui', 'index.html');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const VERSION_FILE = path.join(__dirname, 'version.json');
const DEFAULT_UPDATE_URL = 'https://raw.githubusercontent.com/nghieptaro-hub/nghieptaro/main/fb-reel-poster';
const ALLOWED_UPDATE_FILES = [
  'post_reels.mjs',
  'poster_core.mjs',
  'server.mjs',
  'ui/index.html',
  'Start_Tool.bat',
];

function loadLocalVersion() {
  if (!fs.existsSync(VERSION_FILE)) return { version: '2.0.0', note: '', files: ALLOWED_UPDATE_FILES };
  try {
    const raw = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return raw && raw.version ? raw : { version: '2.0.0', note: '', files: ALLOWED_UPDATE_FILES };
  } catch {
    return { version: '2.0.0', note: '', files: ALLOWED_UPDATE_FILES };
  }
}

function getUpdateBaseUrl() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
      const u = String(cfg.updateUrl || '').trim();
      if (/^https?:\/\//i.test(u)) return u.replace(/\/+$/, '');
    }
  } catch {}
  return DEFAULT_UPDATE_URL;
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

async function checkRemoteUpdate() {
  const local = loadLocalVersion();
  const baseUrl = getUpdateBaseUrl();
  const res = await fetch(`${baseUrl}/version.json?t=${Date.now()}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Không đọc được version.json trên server update (HTTP ${res.status}).`);
  const remote = await res.json();
  if (!remote || !remote.version) throw new Error('File version.json trên GitHub không hợp lệ.');
  const files = (Array.isArray(remote.files) ? remote.files : ALLOWED_UPDATE_FILES)
    .filter((f) => ALLOWED_UPDATE_FILES.includes(f));
  const hasUpdate = compareVersions(remote.version, local.version) > 0;
  return {
    localVersion: local.version,
    remoteVersion: remote.version,
    hasUpdate,
    note: String(remote.note || ''),
    files,
    baseUrl,
  };
}

async function applyRemoteUpdate() {
  const info = await checkRemoteUpdate();
  if (!info.hasUpdate) return { ok: true, alreadyLatest: true, ...info };
  if (info.files.length === 0) throw new Error('Danh sách file cập nhật trống.');

  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 15);
  const tmpDir = path.join(__dirname, 'backups', `_tmp_${stamp}`);
  const backupDir = path.join(__dirname, 'backups', `v${info.localVersion}_${stamp}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  // Download all allowlisted files into temp first so partial failures never corrupt the live app
  const downloaded = [];
  try {
    for (const rel of info.files) {
      const r = await fetch(`${info.baseUrl}/${rel}?t=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`Tải "${rel}" thất bại (HTTP ${r.status}).`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 10) throw new Error(`File "${rel}" tải về bị rỗng.`);
      const tmpPath = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
      fs.writeFileSync(tmpPath, buf);
      downloaded.push(rel);
    }

    // Backup existing files
    for (const rel of downloaded) {
      const oldPath = path.join(__dirname, rel);
      if (fs.existsSync(oldPath)) {
        const bakPath = path.join(backupDir, rel);
        fs.mkdirSync(path.dirname(bakPath), { recursive: true });
        fs.copyFileSync(oldPath, bakPath);
      }
    }

    // Replace atomically
    for (const rel of downloaded) {
      const tmpPath = path.join(tmpDir, rel);
      const dstPath = path.join(__dirname, rel);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(tmpPath, dstPath);
    }

    fs.writeFileSync(VERSION_FILE, JSON.stringify({
      version: info.remoteVersion,
      note: info.note,
      files: downloaded,
    }, null, 2), 'utf8');

    return {
      ok: true,
      fromVersion: info.localVersion,
      toVersion: info.remoteVersion,
      note: info.note,
      updatedCount: downloaded.length,
      updatedFiles: downloaded,
      backupDir,
      restartRequired: true,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const sseClients = new Set();
const fbLogsBuffer = [];
const MAX_LOGS = 600;

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function pushFbLog(name, text, level = 'info') {
  const clean = String(text || '').trimEnd();
  if (!clean) return;
  for (const line of clean.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = {
      ts: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
      name,
      text: line,
      level,
    };
    fbLogsBuffer.push(entry);
    if (fbLogsBuffer.length > MAX_LOGS) fbLogsBuffer.shift();
    broadcast('fb_log', entry);
  }
}

function broadcastFbStatus(accounts = null) {
  broadcast('fb_status', {
    available: isPosterAvailable(),
    accounts: accounts || listPosterAccounts(),
    blockedPagesCount: loadBlockedPages().length,
    ...getPostedHistoryStats(),
    ...getPageDispatchStatuses(),
  });
}

function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Dữ liệu gửi lên quá lớn.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function parseProxyForTest(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split(':');
  if (!/^[a-zA-Z0-9+.-]+:\/\//.test(s) && parts.length === 4) {
    const [host, port, username, password] = parts;
    if (!host || !/^\d+$/.test(port)) throw new Error('Proxy sai định dạng (host:port:user:pass).');
    return { server: `http://${host}:${port}`, username, password };
  }
  if (!/^[a-zA-Z0-9+.-]+:\/\//.test(s) && parts.length === 2) {
    const [host, port] = parts;
    if (!host || !/^\d+$/.test(port)) throw new Error('Proxy sai định dạng (host:port).');
    return { server: `http://${host}:${port}` };
  }
  const u = new URL(s);
  const proto = u.protocol.toLowerCase();
  if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(proto)) {
    throw new Error(`Giao thức proxy không hỗ trợ: ${proto}`);
  }
  const cfg = { server: `${proto}//${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

function buildContentsResponse() {
  const pack = loadContentPack();
  const projectsMap = new Map();
  const items = pack.items.map((it) => {
    const vp = it.videoPath || it.outputPath || '';
    const thumbUrl = (it.hasVideo && vp)
      ? `/api/video-thumb?path=${encodeURIComponent(vp)}`
      : (it.thumbPath && fs.existsSync(it.thumbPath) ? `/api/video-thumb?thumb=${encodeURIComponent(it.thumbPath)}` : '');
    return {
      ...it,
      project: it.projectName || 'Gói từ Reel Studio',
      cleanCaption: it.caption || '',
      hasOutputVideo: it.hasVideo,
      videoPath: vp,
      outputPath: vp,
      thumbUrl,
    };
  });
  for (const it of items) {
    const pid = it.projectId || 'exchange';
    if (!projectsMap.has(pid)) {
      projectsMap.set(pid, { id: pid, name: it.project || 'Gói từ Reel Studio', count: 0 });
    }
    projectsMap.get(pid).count++;
  }
  return {
    items,
    contents: items,
    projects: [...projectsMap.values()],
    packInfo: {
      exists: pack.exists,
      sourceFile: pack.sourceFile,
      exchangeDir: pack.exchangeDir,
      exportedAt: pack.exportedAt,
      total: items.length,
      missingCount: pack.missingCount,
    },
  };
}

function findFfmpegExe() {
  const candidates = [
    path.resolve(__dirname, '..', 'reel-studio', 'tools', 'bin', 'ffmpeg.exe'),
    path.join(__dirname, 'tools', 'bin', 'ffmpeg.exe'),
    'ffmpeg',
  ];
  return candidates.find((c) => c === 'ffmpeg' || fs.existsSync(c)) || 'ffmpeg';
}

const STUDIO_THUMBS_DIR = path.resolve(__dirname, '..', 'reel-studio', 'thumbs');
const LOCAL_THUMBS_DIR = path.join(__dirname, 'thumbs');

function safeOpenFolder(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  spawn('explorer.exe', [targetDir], { detached: true, stdio: 'ignore' }).unref();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    // Serve standalone UI
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      if (!fs.existsSync(UI_FILE)) return sendJson(res, 404, { error: 'Không tìm thấy ui/index.html' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return fs.createReadStream(UI_FILE).pipe(res);
    }

    // SSE live events
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': ok\n\n');
      sseClients.add(res);
      res.write(`event: fb_status\ndata: ${JSON.stringify({
        available: isPosterAvailable(),
        accounts: listPosterAccounts(),
        blockedPagesCount: loadBlockedPages().length,
        ...getPostedHistoryStats(),
        ...getPageDispatchStatuses(),
      })}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Basic info
    if (req.method === 'GET' && p === '/api/info') {
      let version = '2.0.0';
      try { version = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')).version || version; } catch {}
      const ex = getExchangePaths();
      const pack = loadContentPack();
      const repExists = fs.existsSync(ex.postedReportFile);
      return sendJson(res, 200, {
        name: 'FB Reel Poster',
        version,
        port: PORT,
        posterDir: POSTER_DIR,
        exchangeDir: ex.exchangeDir,
        contentPackFile: ex.contentPackFile,
        contentPackExists: pack.exists,
        contentPackCount: pack.items.length,
        contentPackExportedAt: pack.exportedAt,
        contentPackMissing: pack.missingCount,
        postedReportFile: ex.postedReportFile,
        postedReportExists: repExists,
      });
    }

    // ================= VERSION & AUTO-UPDATE APIs (GitHub raw) =================
    if (req.method === 'GET' && p === '/api/version') {
      const v = loadLocalVersion();
      return sendJson(res, 200, { ...v, updateUrl: getUpdateBaseUrl() });
    }
    if (req.method === 'GET' && p === '/api/update/check') {
      try {
        return sendJson(res, 200, await checkRemoteUpdate());
      } catch (err) {
        return sendJson(res, 502, { error: err?.message || String(err) });
      }
    }
    if (req.method === 'POST' && p === '/api/update/apply') {
      const activeCnt = listPosterAccounts().filter((a) => a.running).length;
      if (activeCnt > 0) {
        return sendJson(res, 409, { error: `Đang có ${activeCnt} VIA chạy đăng bài — hãy bấm "■ Dừng tất cả" trước khi cập nhật.` });
      }
      try {
        const resUp = await applyRemoteUpdate();
        if (!resUp.alreadyLatest) {
          pushFbLog('UPDATE', `🚀 Đã cập nhật từ v${resUp.fromVersion} → v${resUp.toVersion} (${resUp.updatedCount} file). Đóng và mở lại FB Reel Poster để áp dụng!`, 'success');
        }
        return sendJson(res, 200, resUp);
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || String(err) });
      }
    }

    // ================= EXCHANGE APIs (Studio <-> Poster on 1 PC) =================
    if (req.method === 'GET' && p === '/api/exchange/info') {
      const ex = getExchangePaths();
      const pack = loadContentPack();
      const rep = buildPostedReport();
      return sendJson(res, 200, {
        exchangeDir: ex.exchangeDir,
        contentPackFile: ex.contentPackFile,
        contentPackExists: pack.exists,
        contentPackCount: pack.items.length,
        contentPackMissing: pack.missingCount,
        contentPackExportedAt: pack.exportedAt,
        postedReportFile: ex.postedReportFile,
        postedReportExists: fs.existsSync(ex.postedReportFile),
        localHistoryCount: rep.total,
      });
    }

    if (req.method === 'GET' && p === '/api/contents') {
      return sendJson(res, 200, buildContentsResponse());
    }

    if (req.method === 'POST' && p === '/api/exchange/import-pack') {
      const body = await readJsonBody(req);
      // Case A: refresh straight from reel-exchange/content-pack.json (default)
      if (!body.pack && !body.csvText && !body.filePath) {
        const resPack = buildContentsResponse();
        if (!resPack.packInfo.exists) {
          return sendJson(res, 404, {
            error: `Chưa tìm thấy file "${resPack.packInfo.sourceFile}". Hãy mở Reel Studio và bấm "📤 Xuất sang Poster" trước (hoặc chọn file .json/.csv thủ công).`,
          });
        }
        pushFbLog('EXCHANGE', `📥 Đã nạp ${resPack.contents.length} video từ Reel Studio${resPack.packInfo.missingCount ? ` (${resPack.packInfo.missingCount} file thiếu trên đĩa)` : ''}.`, 'info');
        return sendJson(res, 200, { ok: true, ...resPack });
      }
      // Case B: custom local file path
      if (body.filePath) {
        const fp = String(body.filePath).trim();
        if (!fp || !fs.existsSync(fp)) return sendJson(res, 404, { error: `Không tìm thấy file: ${fp}` });
        if (/\.csv$/i.test(fp)) {
          const items = parseCsvToPackItems(fs.readFileSync(fp, 'utf8'), path.basename(fp));
          saveImportedContentPack(items, { tool: 'csv-import' });
        } else {
          const loaded = loadContentPack(fp);
          saveImportedContentPack(loaded.items, { exportedAt: loaded.exportedAt, tool: 'json-import' });
        }
        const ex = getExchangePaths();
        const out = loadContentPack(path.join(POSTER_DIR, 'queue', 'imported_content_pack.json'));
        // Also write into exchange folder so subsequent refreshes stay synced
        fs.mkdirSync(ex.exchangeDir, { recursive: true });
        fs.writeFileSync(ex.contentPackFile, JSON.stringify({
          schemaVersion: 1,
          tool: 'imported-file',
          exportedAt: out.exportedAt || new Date().toISOString(),
          items: out.items,
        }, null, 2), 'utf8');
        const resPack = buildContentsResponse();
        pushFbLog('EXCHANGE', `📥 Đã nạp ${resPack.contents.length} video từ file "${path.basename(fp)}".`, 'success');
        return sendJson(res, 200, { ok: true, ...resPack });
      }
      // Case C: uploaded JSON pack or CSV text
      if (body.csvText) {
        const items = parseCsvToPackItems(String(body.csvText), String(body.sourceLabel || 'CSV Import'));
        if (items.length === 0) return sendJson(res, 400, { error: 'File CSV không có dòng hợp lệ nào (cần cột video/linkFile, caption hoặc chapUrl).' });
        const ex = getExchangePaths();
        fs.mkdirSync(ex.exchangeDir, { recursive: true });
        fs.writeFileSync(ex.contentPackFile, JSON.stringify({
          schemaVersion: 1,
          tool: 'csv-upload',
          exportedAt: new Date().toISOString(),
          items,
        }, null, 2), 'utf8');
        const resPack = buildContentsResponse();
        pushFbLog('EXCHANGE', `📥 Đã nạp ${resPack.contents.length} video từ CSV "${body.sourceLabel || 'upload'}".`, 'success');
        return sendJson(res, 200, { ok: true, ...resPack });
      }
      if (body.pack) {
        const rawArr = Array.isArray(body.pack) ? body.pack : (Array.isArray(body.pack.items) ? body.pack.items : null);
        if (!rawArr) return sendJson(res, 400, { error: 'File JSON không đúng chuẩn content-pack (thiếu mảng items).' });
        const ex = getExchangePaths();
        fs.mkdirSync(ex.exchangeDir, { recursive: true });
        fs.writeFileSync(ex.contentPackFile, JSON.stringify({
          schemaVersion: 1,
          tool: body.pack.tool || 'json-upload',
          exportedAt: body.pack.exportedAt || new Date().toISOString(),
          items: rawArr,
        }, null, 2), 'utf8');
        const resPack = buildContentsResponse();
        pushFbLog('EXCHANGE', `📥 Đã nạp ${resPack.contents.length} video từ gói JSON (${resPack.packInfo.missingCount} file thiếu).`, 'success');
        return sendJson(res, 200, { ok: true, ...resPack });
      }
      return sendJson(res, 400, { error: 'Yêu cầu import không hợp lệ.' });
    }

    if (req.method === 'POST' && p === '/api/exchange/export-report') {
      const rep = exportPostedReportToExchange();
      pushFbLog('EXCHANGE', `📤 Đã xuất báo cáo ${rep.total} bản ghi đã đăng về "${rep.filePath}".`, 'success');
      return sendJson(res, 200, rep);
    }

    if (req.method === 'GET' && p === '/api/exchange/export-report/download') {
      const rep = buildPostedReport();
      const buf = Buffer.from(JSON.stringify(rep, null, 2), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="posted-report-${new Date().toISOString().slice(0, 10)}.json"`,
        'Content-Length': buf.length,
      });
      return res.end(buf);
    }

    // Serve cached thumbnail from Reel Studio (or generate on demand with ffmpeg)
    if (req.method === 'GET' && p === '/api/video-thumb') {
      const thumbDirect = String(url.searchParams.get('thumb') || '').trim();
      const videoPath = String(url.searchParams.get('path') || '').trim();
      const pack = loadContentPack();

      if (thumbDirect) {
        const normThumb = path.resolve(thumbDirect).toLowerCase();
        const allowedThumb = pack.items.some((it) => it.thumbPath && path.resolve(it.thumbPath).toLowerCase() === normThumb);
        if (allowedThumb && fs.existsSync(thumbDirect)) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
          return fs.createReadStream(thumbDirect).pipe(res);
        }
      }

      if (!videoPath || !fs.existsSync(videoPath)) return sendJson(res, 404, { error: 'Video not found' });
      const normV = path.resolve(videoPath).toLowerCase();
      const matchItem = pack.items.find((it) => it.videoPath && path.resolve(it.videoPath).toLowerCase() === normV);
      if (!matchItem) return sendJson(res, 403, { error: 'Video not in pack' });

      // 1) Explicit thumbPath exported by Reel Studio
      if (matchItem.thumbPath && fs.existsSync(matchItem.thumbPath)) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        return fs.createReadStream(matchItem.thumbPath).pipe(res);
      }

      // 2) Reuse Reel Studio's cached md5(path|mtimeMs).jpg directly
      const stat = fs.statSync(videoPath);
      const hash = crypto.createHash('md5').update(`${videoPath}|${stat.mtimeMs}`).digest('hex');
      const studioThumb = path.join(STUDIO_THUMBS_DIR, `${hash}.jpg`);
      if (fs.existsSync(studioThumb)) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        return fs.createReadStream(studioThumb).pipe(res);
      }

      // 3) Check local poster cache, else extract frame via ffmpeg
      const localThumb = path.join(LOCAL_THUMBS_DIR, `${hash}.jpg`);
      if (!fs.existsSync(localThumb)) {
        fs.mkdirSync(LOCAL_THUMBS_DIR, { recursive: true });
        await new Promise((resolve) => {
          const c = spawn(findFfmpegExe(), ['-y', '-ss', '0.5', '-i', videoPath, '-frames:v', '1', '-vf', 'scale=260:-1', '-q:v', '4', localThumb], { windowsHide: true });
          c.on('close', resolve);
          c.on('error', resolve);
        });
      }
      if (!fs.existsSync(localThumb)) return sendJson(res, 404, { error: 'Thumb failed' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(localThumb).pipe(res);
    }

    // Stream video preview only if path belongs to loaded pack / history
    if (req.method === 'GET' && p === '/api/video-preview') {
      const target = String(url.searchParams.get('path') || '').trim();
      if (!target || !fs.existsSync(target)) return sendJson(res, 404, { error: 'Không tìm thấy video.' });
      const pack = loadContentPack();
      const normT = path.resolve(target).toLowerCase();
      const allowed = pack.items.some((it) => it.videoPath && path.resolve(it.videoPath).toLowerCase() === normT);
      if (!allowed) return sendJson(res, 403, { error: 'Video không nằm trong gói content hiện tại.' });
      const stat = fs.statSync(target);
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Number(m[2]) : stat.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': 'video/mp4',
        });
        return fs.createReadStream(target, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': stat.size });
      return fs.createReadStream(target).pipe(res);
    }

    // ================= FB REEL POSTER APIs =================
    if (req.method === 'GET' && p === '/api/poster/accounts') {
      return sendJson(res, 200, {
        available: isPosterAvailable(),
        accounts: listPosterAccounts(),
        logs: fbLogsBuffer.slice(-200),
        blockedPagesCount: loadBlockedPages().length,
        ...getPostedHistoryStats(),
        ...getPageDispatchStatuses(),
      });
    }

    if (req.method === 'GET' && p === '/api/poster/blocked-pages') {
      return sendJson(res, 200, { blocked: loadBlockedPages() });
    }
    if (req.method === 'POST' && p === '/api/poster/blocked-pages') {
      const body = await readJsonBody(req);
      const entries = Array.isArray(body.pages) ? body.pages : [];
      const resBlk = addBlockedPages(entries, body.reason || 'Đã lọc/xóa');
      broadcastFbStatus();
      return sendJson(res, 200, { ok: true, ...resBlk });
    }
    if (req.method === 'DELETE' && p === '/api/poster/blocked-pages') {
      const all = url.searchParams.get('all') === '1';
      const pageUrl = url.searchParams.get('pageUrl') || '';
      const resUnblk = all ? clearAllBlockedPages() : removeBlockedPage(pageUrl);
      broadcastFbStatus();
      return sendJson(res, 200, { ok: true, ...resUnblk });
    }

    if (req.method === 'GET' && p === '/api/poster/dispatch-statuses') {
      return sendJson(res, 200, getPageDispatchStatuses());
    }

    if (req.method === 'POST' && p === '/api/poster/accounts') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      if (!validPosterName(name)) {
        return sendJson(res, 400, { error: 'Tên nick không hợp lệ (chỉ chữ, số, _, - và tối đa 32 ký tự).' });
      }
      const list = loadPosterAccounts();
      const idx = list.findIndex((a) => a.name === name);
      const prev = idx >= 0 ? list[idx] : {};
      const next = {
        ...prev,
        name,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : (prev.enabled !== false),
        sheet: body.sheetUrl !== undefined ? String(body.sheetUrl).trim() : (prev.sheet || ''),
        startRow: Number(body.startRow ?? prev.startRow ?? 3) || 3,
        delaySeconds: Math.max(5, Number(body.delaySeconds ?? prev.delaySeconds ?? 60) || 60),
        minHoursBetweenPosts: Math.max(0, Number(body.minHoursBetweenPosts ?? prev.minHoursBetweenPosts ?? 6)),
        commentPrefix: body.commentPrefix !== undefined ? String(body.commentPrefix) : (prev.commentPrefix ?? 'NEXT PART :'),
        skipUnavailable: body.skipUnavailable !== undefined ? Boolean(body.skipUnavailable) : (prev.skipUnavailable ?? true),
      };
      if (body.clearProxy) next.proxy = '';
      else if (typeof body.proxy === 'string' && body.proxy.trim()) next.proxy = body.proxy.trim();

      if (idx >= 0) list[idx] = next;
      else list.push(next);
      savePosterAccounts(list);
      const out = listPosterAccounts();
      broadcastFbStatus(out);
      return sendJson(res, 200, { ok: true, accounts: out });
    }

    const posterDelMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)$/);
    if (req.method === 'DELETE' && posterDelMatch) {
      const name = decodeURIComponent(posterDelMatch[1]);
      const cur = listPosterAccounts().find((a) => a.name === name);
      if (!cur) return sendJson(res, 404, { error: 'Không tìm thấy nick.' });
      if (cur.running) return sendJson(res, 409, { error: 'Hãy dừng nick trước khi xóa.' });
      const list = loadPosterAccounts().filter((a) => a.name !== name);
      savePosterAccounts(list);
      const out = listPosterAccounts();
      broadcastFbStatus(out);
      return sendJson(res, 200, { ok: true, accounts: out });
    }

    const posterProgMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/progress$/);
    if (req.method === 'GET' && posterProgMatch) {
      const name = decodeURIComponent(posterProgMatch[1]);
      if (!validPosterName(name)) return sendJson(res, 400, { error: 'Tên nick không hợp lệ.' });
      return sendJson(res, 200, { name, ...getAccountSheetProgress(name) });
    }

    const posterPcMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/page-check$/);
    if (req.method === 'GET' && posterPcMatch) {
      const name = decodeURIComponent(posterPcMatch[1]);
      if (!validPosterName(name)) return sendJson(res, 400, { error: 'Tên nick không hợp lệ.' });
      return sendJson(res, 200, getPageCheckReport(name));
    }

    const posterPagesMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/pages$/);
    if (posterPagesMatch && req.method === 'GET') {
      const name = decodeURIComponent(posterPagesMatch[1]);
      return sendJson(res, 200, { name, pages: getSavedPagesForAccount(name) });
    }
    if (posterPagesMatch && req.method === 'POST') {
      const name = decodeURIComponent(posterPagesMatch[1]);
      const body = await readJsonBody(req);
      savePagesForAccount(name, body.pages || []);
      const pages = getSavedPagesForAccount(name);
      broadcastFbStatus();
      return sendJson(res, 200, { ok: true, name, pages });
    }

    const posterImportMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/import-sheet-pages$/);
    if (req.method === 'POST' && posterImportMatch) {
      const name = decodeURIComponent(posterImportMatch[1]);
      try {
        const { pages, blockedSkipped } = await importPagesFromSheet(name);
        broadcastFbStatus();
        return sendJson(res, 200, { ok: true, name, count: pages.length, blockedSkipped, pages });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    const posterImportViaMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/import-via-pages$/);
    if (req.method === 'POST' && posterImportViaMatch) {
      const name = decodeURIComponent(posterImportViaMatch[1]);
      try {
        const rImp = await importPagesFromVia(name, {
          onLog: (m) => pushFbLog(name, m, 'info'),
        });
        broadcastFbStatus();
        return sendJson(res, 200, { ...rImp, name });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (req.method === 'POST' && p === '/api/poster/stop-all') {
      const stopped = stopAllPosterWorkers();
      pushFbLog('SYSTEM', `Đã gửi lệnh dừng ${stopped} nick đang chạy.`, 'warn');
      broadcastFbStatus();
      return sendJson(res, 200, { ok: true, stopped });
    }

    if (req.method === 'POST' && p === '/api/poster/run-all-sheets') {
      const body = await readJsonBody(req).catch(() => ({}));
      const namesFilter = Array.isArray(body.names) ? new Set(body.names.map(String)) : null;
      const list = loadPosterAccounts();
      const started = [];
      const skipped = [];
      for (const acc of list) {
        if (namesFilter && !namesFilter.has(acc.name)) continue;
        if (!acc.sheet || /^DAN_LINK/i.test(acc.sheet)) {
          skipped.push({ name: acc.name, reason: 'Chưa điền Sheet' });
          continue;
        }
        try {
          spawnPosterWorker({
            name: acc.name,
            extraArgs: ['--continue-on-error'],
            mode: 'Chạy đăng từ Sheet',
            onLog: pushFbLog,
            onStatus: broadcastFbStatus,
          });
          started.push(acc.name);
        } catch (err) {
          skipped.push({ name: acc.name, reason: err?.message || String(err) });
        }
      }
      return sendJson(res, 200, { ok: true, started, skipped });
    }

    const posterLoginCookieMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/login-cookie$/);
    if (req.method === 'POST' && posterLoginCookieMatch) {
      const name = decodeURIComponent(posterLoginCookieMatch[1]);
      if (!validPosterName(name)) return sendJson(res, 400, { error: 'Tên nick không hợp lệ.' });
      const acc = loadPosterAccounts().find((a) => a.name === name);
      if (!acc) return sendJson(res, 404, { error: `Không tìm thấy nick "${name}".` });
      try {
        const body = await readJsonBody(req);
        const rawCookie = String(body.cookie || '');
        const clearExisting = body.clearExisting !== false;
        const verify = body.verify !== false;
        const rCookie = await loginPosterWithCookie(name, rawCookie, {
          clearExisting,
          verify,
          onLog: (m) => pushFbLog(name, m, 'info'),
        });
        pushFbLog(
          name,
          rCookie.message,
          rCookie.status === 'ok' ? 'success' : (rCookie.status === 'invalid' ? 'error' : 'warn'),
        );
        broadcastFbStatus();
        return sendJson(res, rCookie.ok ? 200 : 400, rCookie);
      } catch (err) {
        const msg = err?.message || String(err);
        pushFbLog(name, `❌ Nạp cookie thất bại: ${msg}`, 'error');
        return sendJson(res, 400, { ok: false, error: msg });
      }
    }

    const posterActMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/(login|extensions|open-chrome|check-pages|stop|resume-batch|run-sheet|test-sheet|dry-run|retry-skipped|reset-state|wipe-data)$/);
    if (req.method === 'POST' && posterActMatch) {
      const name = decodeURIComponent(posterActMatch[1]);
      const action = posterActMatch[2];
      const acc = loadPosterAccounts().find((a) => a.name === name);
      if (!acc) return sendJson(res, 404, { error: `Không tìm thấy nick "${name}".` });
      try {
        if (action === 'stop') {
          stopPosterWorker(name);
          pushFbLog(name, 'Đang gửi lệnh dừng...', 'warn');
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'reset-state') {
          const removedCount = resetPosterSheetState(name);
          pushFbLog(name, removedCount > 0 ? `↺ Đã reset sạch tiến độ chạy (${removedCount} file trạng thái Sheet/Batch) về 0 — vẫn giữ nguyên cặp video & lịch sử đăng!` : 'Chưa có file tiến độ cũ nào để xóa.', 'warn');
          broadcastFbStatus();
          return sendJson(res, 200, { ok: true, removed: removedCount > 0, removedCount });
        }
        if (action === 'wipe-data') {
          const resWipe = wipePosterAccountData(name);
          const summary = resWipe.cleared.length ? resWipe.cleared.join(', ') : 'không có dữ liệu cũ';
          pushFbLog(name, `🧹 Đã xóa sạch toàn bộ dữ liệu VIA (${summary}) — Chrome sẵn sàng đăng nhập nick mới!`, 'warn');
          broadcastFbStatus();
          return sendJson(res, 200, resWipe);
        }
        if (action === 'login') {
          openPosterLogin(name);
          pushFbLog(name, 'Đã mở cửa sổ Chrome đăng nhập FB riêng — đăng nhập xong nhấn Enter ở cửa sổ đen để lưu phiên.', 'info');
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'extensions') {
          const rExt = openPosterExtensions(name);
          const extra = rExt.copiedToClipboard ? ` Đã copy sẵn "${rExt.extPath}" — bấm Load unpacked → Ctrl+V → Enter → Select Folder.` : '';
          pushFbLog(name, `Đã mở cửa sổ cài tiện ích (Extension) cho profile này.${extra}`, 'info');
          return sendJson(res, 200, rExt);
        }
        if (action === 'open-chrome') {
          const rOpen = openPosterNormalChrome(name);
          let msg = `🌐 Đã mở Chrome thường (không Playwright/automation) cho profile "${name}" — nhớ đóng cửa sổ trước khi chạy đăng bài tự động.`;
          if (rOpen.extConfigured && !rOpen.extInstalled) {
            msg += ` Profile chưa cài ${rOpen.extName} → đã mở kèm chrome://extensions${rOpen.copiedToClipboard ? ` và copy sẵn đường dẫn "${rOpen.extPath}"` : ''}. Bật Developer mode → Load unpacked → Ctrl+V → Enter → Select Folder (chỉ cần làm 1 lần).`;
          } else if (rOpen.extInstalled) {
            msg += ` (${rOpen.extName} đã có sẵn.)`;
          }
          if (rOpen.hasAuthProxy) msg += ' (Nếu Proxy hỏi mật khẩu, hãy tự đăng nhập.)';
          pushFbLog(name, msg, rOpen.extConfigured && !rOpen.extInstalled ? 'warn' : 'info');
          return sendJson(res, 200, rOpen);
        }
        if (action === 'check-pages') {
          const savedPages = getSavedPagesForAccount(name).filter((pg) => pg.pageUrl);
          if (savedPages.length > 0) {
            const chkCsv = writeCheckPagesCsv(name, savedPages);
            pushFbLog(name, `🔎 Check ${savedPages.length} Page trực tiếp từ mục "A. PAGE ĐÍCH CỦA ${name}" (không cần Google Sheet)...`, 'info');
            spawnPosterWorker({
              name,
              extraArgs: ['--check-pages', '--sheet', chkCsv],
              mode: `Check ${savedPages.length} Page (mục A)`,
              onLog: pushFbLog,
              onStatus: broadcastFbStatus,
            });
            return sendJson(res, 200, { ok: true, source: 'saved_pages', count: savedPages.length });
          }
          if (acc.sheet && !/^DAN_LINK/i.test(acc.sheet)) {
            spawnPosterWorker({
              name,
              extraArgs: ['--check-pages'],
              mode: 'Check Page còn/mất & view',
              onLog: pushFbLog,
              onStatus: broadcastFbStatus,
            });
            return sendJson(res, 200, { ok: true, source: 'sheet' });
          }
          return sendJson(res, 400, { error: `Nick "${name}" chưa có Page nào trong mục "A. PAGE ĐÍCH" (bấm "👤 Nạp Page từ VIA" / "Nạp Page từ Sheet" / "📋 Dán list Page" trước)!` });
        }
        if (['run-sheet', 'test-sheet', 'dry-run', 'retry-skipped'].includes(action)) {
          if (!acc.sheet || /^DAN_LINK/i.test(acc.sheet)) {
            return sendJson(res, 400, { error: `Nick "${name}" chưa điền link Google Sheet (bấm ✏️ Sửa để dán link).` });
          }
          if (action === 'run-sheet') {
            spawnPosterWorker({ name, extraArgs: ['--continue-on-error'], mode: 'Chạy đăng từ Sheet', onLog: pushFbLog, onStatus: broadcastFbStatus });
          } else if (action === 'test-sheet') {
            spawnPosterWorker({ name, extraArgs: ['--limit', '1'], mode: 'Test Sheet 1 bài', onLog: pushFbLog, onStatus: broadcastFbStatus });
          } else if (action === 'dry-run') {
            spawnPosterWorker({ name, extraArgs: ['--dry-run'], mode: 'Kiểm tra dữ liệu Sheet', onLog: pushFbLog, onStatus: broadcastFbStatus });
          } else if (action === 'retry-skipped') {
            spawnPosterWorker({ name, extraArgs: ['--retry-skipped', '--continue-on-error'], mode: 'Thử lại dòng bỏ qua', onLog: pushFbLog, onStatus: broadcastFbStatus });
          }
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'resume-batch') {
          const lb = loadLastBatches()[name];
          if (!lb || !lb.csvPath || !fs.existsSync(lb.csvPath)) {
            return sendJson(res, 404, { error: `Nick "${name}" chưa có batch phân phối gần nhất để chạy tiếp.` });
          }
          const extra = ['--sheet', lb.csvPath, '--state', lb.statePath, '--start', '3', '--continue-on-error'];
          spawnPosterWorker({
            name,
            extraArgs: extra,
            mode: `Tiếp batch (${lb.count} bài)`,
            csvPath: lb.csvPath,
            statePath: lb.statePath,
            onLog: pushFbLog,
            onStatus: broadcastFbStatus,
          });
          return sendJson(res, 200, { ok: true, batch: lb });
        }
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    const prevPairsMatch = p.match(/^\/api\/poster\/accounts\/([^/]+)\/previous-pairs$/);
    if (req.method === 'GET' && prevPairsMatch) {
      const name = decodeURIComponent(prevPairsMatch[1]);
      if (!validPosterName(name)) return sendJson(res, 400, { error: 'Tên nick không hợp lệ.' });
      try {
        return sendJson(res, 200, loadPreviousPairsForAccount(name));
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (req.method === 'GET' && p === '/api/poster/pages/history') {
      const pageUrl = String(url.searchParams.get('pageUrl') || '').trim();
      if (!pageUrl) return sendJson(res, 400, { error: 'Thiếu pageUrl.' });
      return sendJson(res, 200, await getPagePostedHistory(pageUrl));
    }

    const delHistMatch = p.match(/^\/api\/poster\/pages\/history\/([^/]+)$/);
    if (req.method === 'DELETE' && delHistMatch) {
      const hid = decodeURIComponent(delHistMatch[1]);
      const ok = deletePostedHistoryItem(hid);
      if (!ok) return sendJson(res, 404, { error: 'Không tìm thấy bản ghi.' });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/poster/pages/scan-reels') {
      const body = await readJsonBody(req);
      const pageUrl = String(body.pageUrl || '').trim();
      const accountName = String(body.accountName || '').trim();
      if (!/^https?:\/\//i.test(pageUrl)) return sendJson(res, 400, { error: 'Link Page không hợp lệ.' });
      try {
        const resScan = await scanPageReels({
          pageUrl,
          accountName,
          maxReels: Number(body.maxReels || 12),
          onLog: (m) => pushFbLog(accountName || 'SCAN', m, 'info'),
        });
        return sendJson(res, 200, { ok: true, ...resScan });
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    if (req.method === 'POST' && p === '/api/poster/dispatch') {
      const body = await readJsonBody(req);
      const assignments = Array.isArray(body.assignments) ? body.assignments : [];
      const startNow = Boolean(body.startNow);
      const testOne = Boolean(body.testOne);
      const delaySecOverride = body.delaySeconds ? Math.max(5, Number(body.delaySeconds)) : 0;
      const minHoursOverride = body.minHoursBetweenPosts !== undefined && body.minHoursBetweenPosts !== '' ? Math.max(0, Number(body.minHoursBetweenPosts)) : null;

      if (assignments.length === 0) {
        return sendJson(res, 400, { error: 'Chưa có dòng phân phối nào — hãy bấm "Tự động ghép cặp" trước!' });
      }

      const blockedKeys = getBlockedPageKeys();
      let blockedDropped = 0;
      const byAcc = new Map();
      for (const a of assignments) {
        const nick = String(a.account || '').trim();
        const pageUrl = String(a.pageUrl || '').trim();
        const videoPath = String(a.videoPath || '').trim();
        if (!nick || !pageUrl || !videoPath) continue;
        if (blockedKeys.has(normPageKey(pageUrl))) {
          blockedDropped++;
          continue;
        }
        if (!byAcc.has(nick)) byAcc.set(nick, []);
        byAcc.get(nick).push(a);
      }
      if (byAcc.size === 0) {
        return sendJson(res, 400, {
          error: blockedDropped > 0
            ? `Toàn bộ ${blockedDropped} dòng đều thuộc Danh sách Page bị chặn nên đã bị bỏ qua.`
            : 'Các dòng phân phối thiếu VIA, Link Page hoặc File Video.',
        });
      }

      const stamp = `${new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 17)}_${crypto.randomBytes(2).toString('hex')}`;
      const results = [];
      const accList = loadPosterAccounts();
      const pack = loadContentPack();
      const contentsByItemId = new Map(pack.items.map((it) => [String(it.itemId), it]));

      for (const [nick, rows] of byAcc) {
        const acc = accList.find((x) => x.name === nick);
        if (!acc) {
          results.push({ account: nick, ok: false, error: `Không tìm thấy nick "${nick}"` });
          continue;
        }
        const batch = writeQueueCsv(nick, rows, stamp);
        recordPostedHistory(nick, rows, contentsByItemId, startNow ? 'dispatched' : 'csv_saved');
        let started = false;
        let startError = '';
        if (startNow) {
          const extra = ['--sheet', batch.csvPath, '--state', batch.statePath, '--start', '3'];
          if (delaySecOverride > 0) extra.push('--delay', String(delaySecOverride));
          if (minHoursOverride !== null) extra.push('--min-hours', String(minHoursOverride));
          if (testOne) extra.push('--limit', '1');
          else extra.push('--continue-on-error');
          try {
            spawnPosterWorker({
              name: nick,
              extraArgs: extra,
              mode: testOne ? 'Chạy thử 1 bài' : `Đăng batch (${batch.count} bài)`,
              csvPath: batch.csvPath,
              statePath: batch.statePath,
              onLog: pushFbLog,
              onStatus: (accs) => {
                // Auto-sync posted-report.json whenever a run updates status
                try { exportPostedReportToExchange(); } catch {}
                broadcastFbStatus(accs);
              },
            });
            started = true;
          } catch (err) {
            startError = err?.message || String(err);
          }
        }
        results.push({ account: nick, ok: !startError, started, startError, ...batch });
      }

      // Auto-sync report to exchange folder so Reel Studio can read anytime
      try { exportPostedReportToExchange(); } catch {}
      broadcastFbStatus();
      return sendJson(res, 200, { ok: true, results, blockedDropped });
    }

    // ================= STANDALONE UTILITIES =================
    if (req.method === 'POST' && p === '/api/test-proxy') {
      const body = await readJsonBody(req);
      let proxyCfg;
      try { proxyCfg = parseProxyForTest(body.proxy); } catch (err) { return sendJson(res, 400, { error: err.message }); }
      if (!proxyCfg) return sendJson(res, 400, { error: 'Chưa nhập proxy.' });
      let browser;
      const t0 = Date.now();
      try {
        browser = await chromium.launch({ channel: 'chrome', headless: true, proxy: proxyCfg });
        const page = await browser.newPage();
        await page.goto('https://api.ipify.org?format=json', { timeout: 15000, waitUntil: 'domcontentloaded' });
        const data = JSON.parse((await page.textContent('body')) || '{}');
        if (!data.ip) throw new Error('Không đọc được IP từ proxy.');
        return sendJson(res, 200, { ok: true, ip: data.ip, ms: Date.now() - t0, server: proxyCfg.server });
      } catch (err) {
        return sendJson(res, 502, { error: `Proxy không kết nối được: ${err?.message || err}` });
      } finally {
        if (browser) await browser.close().catch(() => {});
      }
    }

    if (req.method === 'POST' && p === '/api/open-folder') {
      const body = await readJsonBody(req).catch(() => ({}));
      const which = String(body.which || 'poster');
      if (which === 'exchange') safeOpenFolder(getExchangePaths().exchangeDir);
      else if (which === 'queue') safeOpenFolder(path.join(POSTER_DIR, 'queue'));
      else safeOpenFolder(POSTER_DIR);
      return sendJson(res, 200, { ok: true });
    }

    const imgMatch = p.match(/^\/api\/screenshot\/([^/]+)\/([^/]+)$/);
    if (req.method === 'GET' && imgMatch) {
      const name = decodeURIComponent(imgMatch[1]);
      const file = path.basename(decodeURIComponent(imgMatch[2]));
      if (!validPosterName(name) || !file.toLowerCase().endsWith('.png')) {
        return sendJson(res, 400, { error: 'Invalid screenshot path' });
      }
      const full = path.join(POSTER_DIR, 'logs', name, file);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream(full).pipe(res);
    }

    // Update exchangeDir setting if user changes it
    if (req.method === 'POST' && p === '/api/config') {
      const body = await readJsonBody(req);
      const cfg = fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')) : {};
      if (body.exchangeDir !== undefined) cfg.exchangeDir = String(body.exchangeDir).trim();
      if (body.localExtensionPath !== undefined) cfg.localExtensionPath = String(body.localExtensionPath).trim();
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true, config: cfg, exchange: getExchangePaths() });
    }

    sendJson(res, 404, { error: 'API not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// Periodically refresh account status (picks up state.json changes)
setInterval(() => {
  if (sseClients.size > 0) broadcastFbStatus();
}, 4000);

server.listen(PORT, '127.0.0.1', () => {
  const ex = getExchangePaths();
  console.log(`\n================================================`);
  console.log(`  FB Reel Poster Pro (Độc lập) đang chạy tại:`);
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`  Thư mục trao đổi: ${ex.exchangeDir}`);
  console.log(`================================================\n`);
});

process.on('SIGINT', () => {
  stopAllPosterWorkers();
  process.exit(0);
});
