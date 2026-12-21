import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3456);
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const VERSION_FILE = path.join(__dirname, 'version.json');
const DEFAULT_UPDATE_URL = 'https://raw.githubusercontent.com/nghieptaro-hub/nghieptaro/main';
const ALLOWED_UPDATE_FILES = ['post_reels.mjs', 'server.mjs', 'ui/index.html'];
const SCRIPT_FILE = path.join(__dirname, 'post_reels.mjs');
const UI_FILE = path.join(__dirname, 'ui', 'index.html');

// Active child processes keyed by account name
const running = new Map(); // name -> { proc, mode, startedAt }
const logsBuffer = []; // recent { ts, name, text, level }
const MAX_LOGS = 600;
const sseClients = new Set();

function pushLog(name, text, level = 'info') {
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
    logsBuffer.push(entry);
    if (logsBuffer.length > MAX_LOGS) logsBuffer.shift();
    broadcast('log', entry);
  }
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function validName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(name);
}

function parseProxyConfig(raw) {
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
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('Proxy sai định dạng. Hỗ trợ: http://ip:port, socks5://ip:port, http://user:pass@ip:port, ip:port:user:pass');
  }
  const proto = u.protocol.toLowerCase();
  if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(proto)) {
    throw new Error(`Giao thức proxy không hỗ trợ: ${proto}`);
  }
  if (!u.hostname || !u.port) throw new Error('Proxy cần đầy đủ host và port.');
  const cfg = { server: `${proto}//${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

function formatProxyMasked(raw) {
  if (!raw || !String(raw).trim()) return '';
  try {
    const cfg = parseProxyConfig(raw);
    if (!cfg) return '';
    return cfg.username ? `${cfg.server} (auth)` : cfg.server;
  } catch {
    return 'Proxy sai định dạng';
  }
}

function loadAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveAccounts(list) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(list, null, 2), 'utf8');
}

function loadGlobalConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveGlobalConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function loadLocalVersion() {
  if (!fs.existsSync(VERSION_FILE)) return { version: '1.0.0', note: '' };
  try {
    return JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
  } catch {
    return { version: '1.0.0', note: '' };
  }
}

function getUpdateBaseUrl() {
  const cfg = loadGlobalConfig();
  return String(cfg.updateUrl || DEFAULT_UPDATE_URL).trim().replace(/\/+$/, '');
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

async function fetchRemoteVersion() {
  const baseUrl = getUpdateBaseUrl();
  const res = await fetch(`${baseUrl}/version.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Chưa tải được version.json từ GitHub (HTTP ${res.status}). Hãy đảm bảo đã upload file lên repo.`);
  }
  const remote = await res.json();
  if (!remote || !remote.version) {
    throw new Error('File version.json trên GitHub không hợp lệ.');
  }
  return { baseUrl, remote };
}

function checkJsSyntax(filePath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', filePath], { cwd: __dirname });
    let errText = '';
    child.stderr.on('data', (c) => { errText += c.toString('utf8'); });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Lỗi cú pháp ở ${path.basename(filePath)}: ${errText.trim()}`));
    });
    child.on('error', reject);
  });
}

function copyToClipboardWin(text) {
  if (!text) return;
  try {
    const p = spawn('clip.exe', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    p.stdin.write(String(text));
    p.stdin.end();
  } catch {
    // ignore clipboard error
  }
}

function openExtensionsWindow(name) {
  const cfg = loadGlobalConfig();
  const localExt = String(cfg.localExtensionPath || '').trim();
  if (localExt) copyToClipboardWin(localExt);
  const cmdLine = `start "Tiện ích Chrome - ${name}" cmd /k ""${process.execPath}" "${SCRIPT_FILE}" --profile ${name} --extensions"`;
  spawn('cmd.exe', ['/c', cmdLine], {
    cwd: __dirname,
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true,
  }).unref();
  pushLog(
    name,
    localExt
      ? `Đã mở cửa sổ tiện ích (tự bật Developer mode & chép đường dẫn "${localExt}" vào clipboard).`
      : 'Đã mở cửa sổ Chrome cài/quản lý tiện ích mở rộng.',
    'info'
  );
}

function getProfileDir(acc) {
  return acc.profileDir
    ? path.resolve(__dirname, acc.profileDir)
    : path.join(__dirname, 'profiles', acc.name);
}

function getStateFile(acc) {
  return acc.stateFile
    ? path.resolve(__dirname, acc.stateFile)
    : path.join(__dirname, 'states', `${acc.name}.json`);
}

function getLogsDir(acc) {
  return path.join(__dirname, 'logs', acc.name);
}

function getAccountStatus(acc) {
  const profileDir = getProfileDir(acc);
  const stateFile = getStateFile(acc);
  const logsDir = getLogsDir(acc);

  const hasProfile = fs.existsSync(path.join(profileDir, 'Default'));
  let done = 0;
  let skipped = 0;
  let errors = 0;
  let totalTracked = 0;
  let lastError = null;
  const rows = [];

  if (fs.existsSync(stateFile)) {
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      for (const [rowNum, info] of Object.entries(st.rows || {})) {
        totalTracked++;
        if (info.status === 'done') done++;
        else if (info.status === 'skipped') skipped++;
        else if (info.status === 'error') {
          errors++;
          lastError = { rowNum: Number(rowNum), error: info.error || '', screenshot: info.screenshot ? path.basename(info.screenshot) : null };
        }
        rows.push({
          rowNum: Number(rowNum),
          status: info.status,
          id: info.id || '',
          reason: info.reason || info.error || '',
          at: info.finishedAt || info.skippedAt || info.failedAt || '',
        });
      }
      rows.sort((a, b) => a.rowNum - b.rowNum);
    } catch {
      // ignore corrupted state read
    }
  }

  let latestScreenshot = null;
  let pageCheckSummary = null;
  if (fs.existsSync(logsDir)) {
    try {
      const pngs = fs.readdirSync(logsDir)
        .filter((f) => f.toLowerCase().endsWith('.png'))
        .map((f) => ({ name: f, mtime: fs.statSync(path.join(logsDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (pngs.length > 0) latestScreenshot = `/api/screenshot/${encodeURIComponent(acc.name)}/${encodeURIComponent(pngs[0].name)}`;
      const pcFile = path.join(logsDir, 'page_check.json');
      if (fs.existsSync(pcFile)) {
        const pc = JSON.parse(fs.readFileSync(pcFile, 'utf8'));
        pageCheckSummary = { checkedAt: pc.checkedAt, finished: pc.finished, ...(pc.summary || {}) };
      }
    } catch {
      // ignore
    }
  }

  const active = running.get(acc.name);
  const sheetConfigured = Boolean(acc.sheet && !/^DAN_LINK/i.test(acc.sheet));

  return {
    ...acc,
    hasProfile,
    hasProxy: Boolean(acc.proxy && String(acc.proxy).trim()),
    proxyDisplay: formatProxyMasked(acc.proxy),
    sheetConfigured,
    running: Boolean(active),
    runMode: active ? active.mode : null,
    startedAt: active ? active.startedAt : null,
    stats: { done, skipped, errors, totalTracked },
    lastError,
    latestScreenshot,
    pageCheckSummary,
    rows,
  };
}

function broadcastAccounts() {
  broadcast('accounts', loadAccounts().map(getAccountStatus));
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    proc.kill('SIGTERM');
  }
}

function spawnWorker(name, extraArgs, modeLabel) {
  if (running.has(name)) {
    throw new Error(`"${name}" đang chạy (${running.get(name).mode}). Hãy dừng trước.`);
  }
  const args = [SCRIPT_FILE, '--profile', name, ...extraArgs];
  const proc = spawn(process.execPath, args, {
    cwd: __dirname,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  running.set(name, { proc, mode: modeLabel, startedAt: new Date().toISOString() });
  pushLog(name, `▶ Bắt đầu [${modeLabel}]...`, 'info');
  broadcastAccounts();

  proc.stdout.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    const level = /❌|Lỗi/i.test(s) ? 'error' : (/✅|Hoàn tất/i.test(s) ? 'success' : (/⏭️|Bỏ qua|⚠️/i.test(s) ? 'warn' : 'info'));
    pushLog(name, s, level);
  });
  proc.stderr.on('data', (chunk) => {
    pushLog(name, chunk.toString('utf8'), 'error');
  });
  proc.on('exit', (code) => {
    running.delete(name);
    pushLog(name, `■ Đã kết thúc [${modeLabel}] (mã thoát: ${code ?? 0}).`, code === 0 ? 'info' : 'warn');
    broadcastAccounts();
  });

  return proc;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
      if (body.length > 1024 * 1024) reject(new Error('Body quá lớn'));
    });
    req.on('end', () => {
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    // Serve UI
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(UI_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // SSE real-time stream
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write(`event: init\ndata: ${JSON.stringify({ accounts: loadAccounts().map(getAccountStatus), logs: logsBuffer })}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // GET accounts
    if (req.method === 'GET' && p === '/api/accounts') {
      return sendJson(res, 200, loadAccounts().map(getAccountStatus));
    }

    // SAVE (create or update) account
    if (req.method === 'POST' && p === '/api/accounts') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      if (!validName(name)) {
        return sendJson(res, 400, { error: 'Tên nick chỉ được chứa chữ, số, _, - (1–32 ký tự).' });
      }
      const list = loadAccounts();
      const idx = list.findIndex((a) => a.name === name);
      const existing = idx >= 0 ? list[idx] : {};
      const updated = {
        ...existing,
        name,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : (existing.enabled ?? true),
        sheet: body.sheet !== undefined ? String(body.sheet).trim() : (existing.sheet || ''),
        proxy: body.proxy !== undefined ? String(body.proxy).trim() : (existing.proxy || ''),
        startRow: Number(body.startRow ?? existing.startRow ?? 3),
        endRow: body.endRow ? Number(body.endRow) : undefined,
        delaySeconds: Number(body.delaySeconds ?? existing.delaySeconds ?? 60),
        minHoursBetweenPosts: body.minHoursBetweenPosts !== undefined ? Number(body.minHoursBetweenPosts) : Number(existing.minHoursBetweenPosts ?? 6),
        notifTimeoutSeconds: Number(body.notifTimeoutSeconds ?? existing.notifTimeoutSeconds ?? 360),
        commentPrefix: body.commentPrefix !== undefined ? String(body.commentPrefix) : (existing.commentPrefix ?? 'NEXT PART :'),
        skipUnavailable: body.skipUnavailable !== undefined ? Boolean(body.skipUnavailable) : (existing.skipUnavailable ?? true),
        continueOnError: body.continueOnError !== undefined ? Boolean(body.continueOnError) : (existing.continueOnError ?? false),
      };
      if (updated.proxy) {
        try {
          parseProxyConfig(updated.proxy);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      if (updated.endRow === undefined) delete updated.endRow;
      if (idx >= 0) list[idx] = updated;
      else list.push(updated);
      saveAccounts(list);
      broadcastAccounts();
      return sendJson(res, 200, getAccountStatus(updated));
    }

    // DELETE account config (does not delete Chrome profile unless requested)
    const delMatch = p.match(/^\/api\/accounts\/([^/]+)$/);
    if (req.method === 'DELETE' && delMatch) {
      const name = decodeURIComponent(delMatch[1]);
      if (running.has(name)) {
        return sendJson(res, 409, { error: `Hãy dừng "${name}" trước khi xóa.` });
      }
      const list = loadAccounts().filter((a) => a.name !== name);
      saveAccounts(list);
      broadcastAccounts();
      return sendJson(res, 200, { ok: true });
    }

    // Global settings (local extension folder + Web Store URLs)
    if (req.method === 'GET' && p === '/api/settings') {
      const cfg = loadGlobalConfig();
      const localExtensionPath = String(cfg.localExtensionPath || '').trim();
      const hasManifest = Boolean(localExtensionPath && fs.existsSync(path.join(localExtensionPath, 'manifest.json')));
      return sendJson(res, 200, {
        localExtensionPath,
        hasManifest,
        extensionUrls: Array.isArray(cfg.extensionUrls) ? cfg.extensionUrls : [],
      });
    }

    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readJsonBody(req);
      const rawUrls = Array.isArray(body.extensionUrls) ? body.extensionUrls : [];
      const cleaned = [];
      for (const item of rawUrls) {
        const u = String(item || '').trim();
        if (!u) continue;
        if (!/^https?:\/\//i.test(u)) {
          return sendJson(res, 400, { error: `Link tiện ích không hợp lệ (cần bắt đầu bằng http:// hoặc https://): "${u}"` });
        }
        cleaned.push(u);
      }
      const cfg = loadGlobalConfig();
      if (body.localExtensionPath !== undefined) {
        const lp = String(body.localExtensionPath || '').trim();
        if (lp && !fs.existsSync(lp)) {
          return sendJson(res, 400, { error: `Không tìm thấy thư mục: "${lp}"` });
        }
        cfg.localExtensionPath = lp;
      }
      cfg.extensionUrls = cleaned;
      saveGlobalConfig(cfg);
      const localExtensionPath = String(cfg.localExtensionPath || '').trim();
      const hasManifest = Boolean(localExtensionPath && fs.existsSync(path.join(localExtensionPath, 'manifest.json')));
      return sendJson(res, 200, { localExtensionPath, hasManifest, extensionUrls: cleaned });
    }

    // Auto-update from GitHub raw URL (code files only — never touches accounts/config/profiles/states)
    if (req.method === 'GET' && p === '/api/check-update') {
      const local = loadLocalVersion();
      const { baseUrl, remote } = await fetchRemoteVersion();
      const hasUpdate = compareVersions(remote.version, local.version) > 0;
      return sendJson(res, 200, {
        currentVersion: local.version,
        latestVersion: remote.version,
        note: remote.note || '',
        hasUpdate,
        updateUrl: baseUrl,
      });
    }

    if (req.method === 'POST' && p === '/api/apply-update') {
      if (running.size > 0) {
        return sendJson(res, 409, { error: 'Hãy bấm "Dừng tất cả" trước khi cập nhật tool.' });
      }
      const local = loadLocalVersion();
      const { baseUrl, remote } = await fetchRemoteVersion();
      const filesToUpdate = (Array.isArray(remote.files) ? remote.files : ALLOWED_UPDATE_FILES)
        .filter((f) => ALLOWED_UPDATE_FILES.includes(f));
      if (filesToUpdate.length === 0) {
        return sendJson(res, 400, { error: 'Không có file hợp lệ để cập nhật.' });
      }

      // Download & verify into temp folder before touching live files
      const tmpDir = path.join(__dirname, 'backup', `.tmp_${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      try {
        for (const rel of filesToUpdate) {
          const urlFile = `${baseUrl}/${rel}?t=${Date.now()}`;
          const resFile = await fetch(urlFile, { cache: 'no-store' });
          if (!resFile.ok) throw new Error(`Không tải được "${rel}" (HTTP ${resFile.status}).`);
          const content = await resFile.text();
          if (content.length < 100) throw new Error(`File "${rel}" tải về quá ngắn / lỗi.`);
          const tmpPath = path.join(tmpDir, rel);
          fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
          fs.writeFileSync(tmpPath, content, 'utf8');
          if (rel.endsWith('.mjs')) {
            await checkJsSyntax(tmpPath);
          }
        }

        // Backup existing files
        const backupDir = path.join(__dirname, 'backup', `v${local.version}_${Date.now()}`);
        fs.mkdirSync(backupDir, { recursive: true });
        for (const rel of [...filesToUpdate, 'version.json']) {
          const oldPath = path.join(__dirname, rel);
          if (fs.existsSync(oldPath)) {
            const bakPath = path.join(backupDir, rel);
            fs.mkdirSync(path.dirname(bakPath), { recursive: true });
            fs.copyFileSync(oldPath, bakPath);
          }
        }

        // Replace live code files
        for (const rel of filesToUpdate) {
          const tmpPath = path.join(tmpDir, rel);
          const dstPath = path.join(__dirname, rel);
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(tmpPath, dstPath);
        }
        fs.writeFileSync(VERSION_FILE, JSON.stringify({
          version: remote.version,
          note: remote.note || '',
          files: filesToUpdate,
        }, null, 2), 'utf8');

        pushLog('SYSTEM', `✅ Đã cập nhật từ v${local.version} lên v${remote.version}! Hãy đóng và mở lại FB Reel Poster.`, 'success');
        return sendJson(res, 200, {
          ok: true,
          fromVersion: local.version,
          toVersion: remote.version,
          note: remote.note || '',
          backupDir,
          restartRequired: true,
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Native Windows folder picker for selecting a local unpacked extension folder
    if (req.method === 'POST' && p === '/api/pick-folder') {
      const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Chon thu muc tien ich Chrome (chua file manifest.json)'
$dlg.ShowNewFolderButton = $false
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`;
      const picked = await new Promise((resolve) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], { windowsHide: false });
        let out = '';
        child.stdout.on('data', (c) => { out += c.toString('utf8'); });
        child.on('close', () => resolve(out.trim()));
        child.on('error', () => resolve(''));
      });
      const hasManifest = Boolean(picked && fs.existsSync(path.join(picked, 'manifest.json')));
      return sendJson(res, 200, { path: picked, hasManifest });
    }

    // GET latest Page Check report for an account
    const pcMatch = p.match(/^\/api\/accounts\/([^/]+)\/page-check$/);
    if (req.method === 'GET' && pcMatch) {
      const name = decodeURIComponent(pcMatch[1]);
      if (!validName(name)) return sendJson(res, 400, { error: 'Tên nick không hợp lệ.' });
      const pcFile = path.join(__dirname, 'logs', name, 'page_check.json');
      if (!fs.existsSync(pcFile)) {
        return sendJson(res, 200, { exists: false, results: [], summary: { total: 0, checked: 0, admin: 0, viewOnly: 0, missing: 0, error: 0 } });
      }
      const data = JSON.parse(fs.readFileSync(pcFile, 'utf8'));
      return sendJson(res, 200, { exists: true, ...data });
    }

    // Per-account actions
    const actionMatch = p.match(/^\/api\/accounts\/([^/]+)\/(login|extensions|dry-run|check-pages|run|test|stop|retry-skipped|reset-state)$/);
    if (req.method === 'POST' && actionMatch) {
      const name = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      const acc = loadAccounts().find((a) => a.name === name);
      if (!acc) return sendJson(res, 404, { error: `Không tìm thấy nick "${name}".` });

      if (action === 'stop') {
        const active = running.get(name);
        if (active) {
          pushLog(name, 'Đang gửi lệnh dừng...', 'warn');
          killProcessTree(active.proc);
        }
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'reset-state') {
        if (running.has(name)) return sendJson(res, 409, { error: 'Hãy dừng nick trước khi reset tiến độ.' });
        const sf = getStateFile(acc);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
        pushLog(name, 'Đã xóa file tiến độ (state) để chạy lại từ đầu.', 'warn');
        broadcastAccounts();
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'login') {
        // Open Chrome profile in a visible window so user logs in & presses Enter in console OR closes Chrome.
        const cmdLine = `start "Đăng nhập FB - ${name}" cmd /k ""${process.execPath}" "${SCRIPT_FILE}" --profile ${name} --login"`;
        spawn('cmd.exe', ['/c', cmdLine], {
          cwd: __dirname,
          detached: true,
          stdio: 'ignore',
          windowsVerbatimArguments: true,
        }).unref();
        pushLog(name, 'Đã mở cửa sổ đăng nhập Facebook riêng — đăng nhập xong nhấn Enter ở cửa sổ đen để lưu phiên.', 'info');
        return sendJson(res, 200, { ok: true });
      }

      if (action === 'extensions') {
        if (running.has(name)) {
          return sendJson(res, 409, { error: `Hãy dừng "${name}" trước khi mở cài đặt tiện ích.` });
        }
        openExtensionsWindow(name);
        return sendJson(res, 200, { ok: true });
      }

      if (!acc.sheet || /^DAN_LINK/i.test(acc.sheet)) {
        return sendJson(res, 400, { error: `Nick "${name}" chưa điền link Google Sheet hợp lệ.` });
      }

      if (action === 'dry-run') {
        spawnWorker(name, ['--dry-run'], 'Kiểm tra Sheet');
      } else if (action === 'check-pages') {
        spawnWorker(name, ['--check-pages'], 'Check Page còn/mất');
      } else if (action === 'test') {
        spawnWorker(name, ['--limit', '1'], 'Chạy thử 1 bài');
      } else if (action === 'retry-skipped') {
        spawnWorker(name, ['--retry-skipped'], 'Thử lại dòng bỏ qua');
      } else if (action === 'run') {
        spawnWorker(name, [], 'Chạy tự động');
      }
      return sendJson(res, 200, { ok: true });
    }

    // Test proxy connectivity via headless Chrome
    if (req.method === 'POST' && p === '/api/check-proxy') {
      const body = await readJsonBody(req);
      const raw = String(body.proxy || '').trim();
      if (!raw) return sendJson(res, 400, { error: 'Bạn chưa nhập proxy.' });
      const proxyCfg = parseProxyConfig(raw);
      const t0 = Date.now();
      let browser;
      try {
        browser = await chromium.launch({
          channel: 'chrome',
          headless: true,
          proxy: proxyCfg,
        });
        const page = await browser.newPage();
        await page.goto('https://api.ipify.org?format=json', { timeout: 15000, waitUntil: 'domcontentloaded' });
        const text = await page.textContent('body');
        const data = JSON.parse(text || '{}');
        if (!data.ip) throw new Error('Không đọc được IP từ proxy.');
        return sendJson(res, 200, { ok: true, ip: data.ip, ms: Date.now() - t0, server: proxyCfg.server });
      } catch (err) {
        return sendJson(res, 502, { error: `Proxy không kết nối được: ${err?.message || err}` });
      } finally {
        if (browser) await browser.close().catch(() => {});
      }
    }

    if (req.method === 'POST' && p === '/api/open-extensions-all') {
      const body = await readJsonBody(req);
      const onlyEnabled = Boolean(body.onlyEnabled);
      const list = loadAccounts().filter((a) => (!onlyEnabled || a.enabled) && !running.has(a.name));
      if (list.length === 0) {
        return sendJson(res, 400, { error: 'Không có nick nào rảnh để mở cửa sổ tiện ích.' });
      }
      list.forEach((acc, idx) => {
        setTimeout(() => openExtensionsWindow(acc.name), idx * 1500);
      });
      return sendJson(res, 200, { opened: list.map((a) => a.name) });
    }

    // Global actions: run-all / stop-all / open-folder
    if (req.method === 'POST' && p === '/api/run-all') {
      const body = await readJsonBody(req);
      const stagger = Number(body.stagger ?? 15);
      const list = loadAccounts().filter((a) => a.enabled && a.sheet && !/^DAN_LINK/i.test(a.sheet) && !running.has(a.name));
      if (list.length === 0) {
        return sendJson(res, 400, { error: 'Không có nick nào đang bật & sẵn sàng để chạy.' });
      }
      list.forEach((acc, idx) => {
        const extra = stagger > 0 && idx > 0 ? ['--initial-delay', String(idx * stagger)] : [];
        spawnWorker(acc.name, extra, idx > 0 && stagger > 0 ? `Chạy song song (trễ ${idx * stagger}s)` : 'Chạy song song');
      });
      return sendJson(res, 200, { started: list.map((a) => a.name) });
    }

    if (req.method === 'POST' && p === '/api/stop-all') {
      for (const [name, active] of running.entries()) {
        pushLog(name, 'Đang dừng tất cả...', 'warn');
        killProcessTree(active.proc);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/open-folder') {
      spawn('explorer.exe', [__dirname], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true });
    }

    // Serve error screenshot
    const imgMatch = p.match(/^\/api\/screenshot\/([^/]+)\/([^/]+)$/);
    if (req.method === 'GET' && imgMatch) {
      const name = decodeURIComponent(imgMatch[1]);
      const file = path.basename(decodeURIComponent(imgMatch[2]));
      if (!validName(name) || !file.toLowerCase().endsWith('.png')) {
        return sendJson(res, 400, { error: 'Invalid screenshot path' });
      }
      const full = path.join(__dirname, 'logs', name, file);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return fs.createReadStream(full).pipe(res);
    }

    sendJson(res, 404, { error: 'API not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// Periodically refresh account status (picks up state.json changes)
setInterval(() => {
  if (sseClients.size > 0) broadcastAccounts();
}, 4000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n================================================`);
  console.log(`  FB Reel Poster GUI đang chạy tại:`);
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`  (Giữ cửa sổ này mở trong lúc dùng tool)`);
  console.log(`================================================\n`);
});

process.on('SIGINT', () => {
  for (const active of running.values()) killProcessTree(active.proc);
  process.exit(0);
});
