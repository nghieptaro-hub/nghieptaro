import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { parse } from 'csv-parse/sync';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(__dirname, 'config.json');
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');

// ---- CLI args ----
function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const PROFILE_NAME = args.profile ? String(args.profile).trim() : '';
if (PROFILE_NAME && !/^[a-zA-Z0-9_-]+$/.test(PROFILE_NAME)) {
  console.error(`Tên --profile không hợp lệ: "${PROFILE_NAME}". Chỉ dùng chữ, số, _, -`);
  process.exit(1);
}

const readJsonSafe = (file, fallback) => {
  if (!fs.existsSync(file)) return fallback;
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
};
const baseConfig = readJsonSafe(CONFIG_FILE, {});
const accountsList = readJsonSafe(ACCOUNTS_FILE, []);
const accountEntry = PROFILE_NAME
  ? (Array.isArray(accountsList) ? accountsList.find((a) => a.name === PROFILE_NAME) : accountsList[PROFILE_NAME]) || {}
  : {};
const fileConfig = { ...baseConfig, ...accountEntry };

const PROFILE_DIR = accountEntry.profileDir
  ? path.resolve(__dirname, accountEntry.profileDir)
  : (PROFILE_NAME ? path.join(__dirname, 'profiles', PROFILE_NAME) : path.join(__dirname, 'chrome-profile'));
const STATE_FILE = args.state
  ? path.resolve(String(args.state))
  : (accountEntry.stateFile
    ? path.resolve(__dirname, accountEntry.stateFile)
    : (PROFILE_NAME ? path.join(__dirname, 'states', `${PROFILE_NAME}.json`) : path.join(__dirname, 'state.json')));
const LOGS_DIR = PROFILE_NAME
  ? path.join(__dirname, 'logs', PROFILE_NAME)
  : path.join(__dirname, 'logs');
const RUN_LOG_FILE = path.join(LOGS_DIR, 'run.log');

fs.mkdirSync(path.dirname(PROFILE_DIR), { recursive: true });
fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });

const SHEET_SOURCE = args.sheet || fileConfig.sheet || '';
const START_ROW = Number(args.start || fileConfig.startRow || 4);
const END_ROW = args.end ? Number(args.end) : (fileConfig.endRow ? Number(fileConfig.endRow) : Infinity);
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const DELAY_SEC = Number(args.delay || fileConfig.delaySeconds || 60);
const MIN_HOURS_BETWEEN_POSTS = args['min-hours'] !== undefined
  ? Number(args['min-hours'])
  : Number(fileConfig.minHoursBetweenPosts ?? 6);
const INITIAL_DELAY_SEC = Number(args['initial-delay'] || fileConfig.initialDelaySeconds || 0);
const COMMENT_PREFIX = fileConfig.commentPrefix ?? 'NEXT PART :';
const DRY_RUN = Boolean(args['dry-run']);
const LOGIN_ONLY = Boolean(args.login);
const EXTENSIONS_ONLY = Boolean(args.extensions);
const CHECK_PAGES = Boolean(args['check-pages']);
const CHECK_CONCURRENCY = Math.max(1, Math.min(8, Number(args['check-concurrency'] || fileConfig.checkConcurrency || 4)));
const HEADLESS = Boolean(args.headless); // keep false for Facebook posting
const NOTIF_TIMEOUT_SEC = Number(args['notif-timeout'] || fileConfig.notifTimeoutSeconds || 240);
const RAW_PROXY = args.proxy !== undefined ? String(args.proxy).trim() : String(fileConfig.proxy || '').trim();
const SKIP_UNAVAILABLE = args['skip-unavailable'] !== undefined
  ? Boolean(args['skip-unavailable'])
  : (fileConfig.skipUnavailable ?? true);
const CONTINUE_ON_ERROR = args['stop-on-error']
  ? false
  : (args['continue-on-error'] !== undefined
    ? Boolean(args['continue-on-error'])
    : Boolean(fileConfig.continueOnError));
const MAX_CONSECUTIVE_ERRORS = Math.max(1, Number(args['max-consecutive-errors'] || fileConfig.maxConsecutiveErrors || 4));
const RETRY_SKIPPED = Boolean(args['retry-skipped']);

class SkipRowError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkipRowError';
  }
}

function parseProxyConfig(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  // Format: host:port:user:pass
  const parts = s.split(':');
  if (!/^[a-zA-Z0-9+.-]+:\/\//.test(s) && parts.length === 4) {
    const [host, port, username, password] = parts;
    if (!host || !/^\d+$/.test(port)) throw new Error(`Proxy không hợp lệ (host:port:user:pass): "${host}:${port}"`);
    return { server: `http://${host}:${port}`, username, password };
  }

  // Format: host:port
  if (!/^[a-zA-Z0-9+.-]+:\/\//.test(s) && parts.length === 2) {
    const [host, port] = parts;
    if (!host || !/^\d+$/.test(port)) throw new Error(`Proxy không hợp lệ (host:port): "${s}"`);
    return { server: `http://${host}:${port}` };
  }

  // Format: http(s)://[user:pass@]host:port or socks5://[user:pass@]host:port
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('Định dạng proxy không hợp lệ. Hỗ trợ: http://ip:port, socks5://ip:port, http://user:pass@ip:port, ip:port:user:pass');
  }
  const proto = u.protocol.toLowerCase();
  if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(proto)) {
    throw new Error(`Giao thức proxy không hỗ trợ: ${proto}`);
  }
  if (!u.hostname || !u.port) {
    throw new Error('Proxy cần đầy đủ host và port.');
  }
  const cfg = { server: `${proto}//${u.hostname}:${u.port}` };
  if (u.username) cfg.username = decodeURIComponent(u.username);
  if (u.password) cfg.password = decodeURIComponent(u.password);
  return cfg;
}

function formatProxyMasked(proxyCfg) {
  if (!proxyCfg) return 'Kết nối trực tiếp (không proxy)';
  return proxyCfg.username ? `${proxyCfg.server} (có xác thực)` : proxyCfg.server;
}

function log(msg) {
  const ts = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  const prefix = PROFILE_NAME ? `[${ts}][${PROFILE_NAME}]` : `[${ts}]`;
  const line = `${prefix} ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(RUN_LOG_FILE, `${line}\n`, 'utf8');
  } catch {
    // ignore log write failure
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function askEnter(promptText) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(promptText, () => { rl.close(); resolve(); }));
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { rows: {} };
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { rows: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

function toCsvExportUrl(sheetUrl) {
  const m = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!m) throw new Error(`Không nhận diện được ID Google Sheet từ URL: ${sheetUrl}`);
  const id = m[1];
  const gidMatch = sheetUrl.match(/[?#&]gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '0';
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
}

async function loadSheetRows(source) {
  if (!source) {
    throw new Error('Chưa cấu hình URL Google Sheet hoặc file CSV (--sheet <url|path> hoặc trong config.json).');
  }
  let csvText;
  if (/^https?:\/\//i.test(source)) {
    const csvUrl = source.includes('/export?') ? source : toCsvExportUrl(source);
    log(`Đang tải dữ liệu trang tính...`);
    const res = await fetch(csvUrl, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`Không tải được trang tính (HTTP ${res.status}). Hãy đảm bảo link đúng và đã bật quyền xem "Bất kỳ ai có đường liên kết".`);
    }
    csvText = await res.text();
  } else {
    const fullPath = path.resolve(source);
    if (!fs.existsSync(fullPath)) throw new Error(`Không tìm thấy file CSV: ${fullPath}`);
    csvText = fs.readFileSync(fullPath, 'utf8');
  }

  // Row 1 (index 0) is intentionally IGNORED (contains sheet title / sensitive info).
  // Row 2 (index 1) is the header row: ID, Page, Link File, Conten, Chap
  const records = parse(csvText, {
    bom: true,
    relax_column_count: true,
    skip_empty_lines: false,
  });

  if (records.length < 3) {
    throw new Error(`Trang tính chỉ có ${records.length} dòng, không đủ dữ liệu.`);
  }

  const headers = records[1].map((h) => String(h || '').trim().toLowerCase());
  const findCol = (candidates, fallbackIdx) => {
    const idx = headers.findIndex((h) => candidates.some((c) => h.includes(c)));
    return idx >= 0 ? idx : fallbackIdx;
  };

  const colId = findCol(['id'], 0);
  const colPage = findCol(['page'], 1);
  const colFile = findCol(['link file', 'file', 'video'], 2);
  const colContent = findCol(['conten', 'content', 'caption'], 3);
  const colChap = findCol(['chap', 'link chap', 'comment'], 4);

  const rows = [];
  for (let i = 2; i < records.length; i++) {
    const r = records[i];
    const rowNum = i + 1; // 1-based spreadsheet row number
    const id = String(r[colId] ?? '').trim();
    const pageUrl = String(r[colPage] ?? '').trim();
    const linkFile = String(r[colFile] ?? '').trim();
    const content = String(r[colContent] ?? '').replace(/\r\n/g, '\n').trim();
    const chapUrl = String(r[colChap] ?? '').trim();

    if (!pageUrl && !linkFile && !content && !chapUrl) continue;
    rows.push({ rowNum, id, pageUrl, linkFile, content, chapUrl });
  }
  return rows;
}

async function checkForBlockOrLogin(page) {
  const url = page.url();
  if (/facebook\.com\/(login|checkpoint|recover|two_step_verification)/i.test(url)) {
    return `Phát hiện trang đăng nhập/checkpoint/xác minh (${url}). Vui lòng tự hoàn tất trên cửa sổ Chrome.`;
  }
  const hasCaptcha = await page.locator('iframe[src*="captcha"], iframe[src*="recaptcha"], text=/verify you are human|xác nhận bạn là người/i').first().isVisible().catch(() => false);
  if (hasCaptcha) {
    return 'Phát hiện CAPTCHA / xác minh bảo mật. Vui lòng tự hoàn tất trên cửa sổ Chrome.';
  }
  return null;
}

async function waitForUserIfBlocked(page) {
  const issue = await checkForBlockOrLogin(page);
  if (!issue) return;
  log(`⚠️ TẠM DỪNG: ${issue}`);
  if (!process.stdin.isTTY) {
    // Spawned from Reel Studio (no terminal to press Enter) — poll automatically up to 180s
    log('⏳ Đang tự chờ bạn hoàn tất trên cửa sổ Chrome (tối đa 3 phút, xong sẽ tự chạy tiếp)...');
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await sleep(3000);
      const stillBlocked = await checkForBlockOrLogin(page);
      if (!stillBlocked) {
        log('✅ Đã vượt qua bước đăng nhập/xác minh — tự động tiếp tục đăng bài!');
        await sleep(2000);
        return;
      }
    }
    throw new Error(`Hết 3 phút chờ trên trang đăng nhập/xác minh Facebook: ${issue}`);
  }
  await askEnter('Sau khi bạn xử lý xong trong cửa sổ Chrome, nhấn Enter để tiếp tục... ');
}

async function dismissOptionalPopups(page) {
  // Handle "Speak with people directly" -> "Not now"
  const notNowBtn = page.getByRole('button', { name: /^(Not now|Lúc khác|Để sau)$/i }).first();
  if (await notNowBtn.isVisible().catch(() => false)) {
    log('Đóng popup gợi ý ("Not now")...');
    await notNowBtn.click().catch(() => {});
    await sleep(1000);
  }
}

const IDENTITY_CONFIRM_RE = /Confirm your identity before you can publish|Open the Facebook app on your phone and follow the instructions|Xác nhận danh tính trước khi (?:bạn )?có thể đăng|Mở ứng dụng Facebook trên điện thoại/i;

async function throwIfIdentityConfirmRequired(page) {
  const matched = await page.evaluate((reSrc) => {
    const re = new RegExp(reSrc, 'i');
    const txt = document.body?.innerText || '';
    return re.test(txt);
  }, IDENTITY_CONFIRM_RE.source).catch(() => false);
  if (!matched) return;
  // Best-effort close modal so next Page opens cleanly
  await page.locator('[role="dialog"] [aria-label="Close"], [role="dialog"] [aria-label="Đóng"]').first().click({ timeout: 3000 }).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(500);
  throw new SkipRowError('Page yêu cầu xác nhận danh tính trước khi đăng ("Confirm your identity before you can publish as this Page") — tự bỏ qua Page này.');
}

async function dismissAnnouncementPopups(page) {
  // Close harmless FB announcement dialogs (e.g., "Page Published" after appeal) that cover the Create post modal.
  const closed = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 120 && r.height > 80;
    });
    for (const d of dialogs) {
      const txt = (d.innerText || '').trim();
      if (!txt) continue;
      // Never touch the composer dialog itself!
      if (/Create post|Create reel|Tạo bài viết|Tạo thước phim|Uploaded media|Your reel is safe/i.test(txt)) continue;
      if (!/Page Published|Trang đã được đăng|reviewing your appeal|has been published|Welcome to your new Page|Chào mừng đến với Trang|Now you're managing|Bạn hiện đang quản lý|You are now acting as/i.test(txt)) continue;
      const closeBtn = [...d.querySelectorAll('button, [role="button"]')].find((b) => /^(Use Page|Use this Page|Sử dụng Trang|Sử dụng Trang này|Continue|Tiếp tục|Done|Xong|Skip|Bỏ qua|Close|Đóng|OK|Got it|Đã hiểu|Not now|Lúc khác)$/i.test((b.textContent || b.getAttribute('aria-label') || '').trim()))
        || d.querySelector('[aria-label="Close"], [aria-label="Đóng"]');
      if (closeBtn) {
        closeBtn.click();
        return txt.slice(0, 60).replace(/\s+/g, ' ');
      }
    }
    return '';
  }).catch(() => '');
  if (closed) {
    log(`Đã tự đóng popup thông báo Facebook: "${closed}"`);
    await sleep(900);
  }
  return Boolean(closed);
}

async function switchIntoPageIfNeeded(page) {
  const isAlreadyManaging = async () => {
    const hasComposer = await page.locator(
      '[role="button"]:has-text("What\'s on your mind"), [role="button"]:has-text("Bạn đang nghĩ gì")'
    ).first().isVisible().catch(() => false);
    if (hasComposer) return true;
    const hasSideHint = await page.locator('text=/Switch into .* Page|Chuyển sang Trang/i').first().isVisible().catch(() => false);
    return !hasSideHint;
  };

  const findSwitchButton = async () => {
    const switchNow = page.locator(
      'button:has-text("Switch Now"), [role="button"]:has-text("Switch Now"), button:has-text("Chuyển ngay"), [role="button"]:has-text("Chuyển ngay")'
    ).first();
    if (await switchNow.isVisible().catch(() => false)) return switchNow;
    const sideHint = await page.locator('text=/Switch into .* Page|Chuyển sang Trang/i').first().isVisible().catch(() => false);
    if (sideHint) {
      const sideBtn = page.locator('[role="button"], button').filter({ hasText: /^(Switch|Chuyển|Switch Now|Chuyển ngay)$/i }).first();
      if (await sideBtn.isVisible().catch(() => false)) return sideBtn;
    }
    const exactSwitchRole = page.getByRole('button', { name: /^(Switch Now|Switch|Chuyển ngay|Chuyển)$/i }).first();
    if (await exactSwitchRole.isVisible().catch(() => false)) return exactSwitchRole;
    return null;
  };

  // Wait briefly for either composer or Switch button to render
  let targetBtn = null;
  const waitDeadline = Date.now() + 5000;
  while (Date.now() < waitDeadline) {
    await dismissAnnouncementPopups(page);
    targetBtn = await findSwitchButton();
    if (targetBtn) break;
    const hasComposer = await page.locator(
      '[role="button"]:has-text("What\'s on your mind"), [role="button"]:has-text("Bạn đang nghĩ gì")'
    ).first().isVisible().catch(() => false);
    if (hasComposer) return;
    await sleep(400);
  }

  if (!targetBtn) return;

  for (let attempt = 1; attempt <= 3; attempt++) {
    await dismissAnnouncementPopups(page);
    const btn = await findSwitchButton();
    if (!btn) break;
    log(`Đang chuyển sang quản lý Page ("Switch", lần ${attempt}/3)...`);
    try {
      if (attempt === 1) {
        await btn.click({ timeout: 8000 });
      } else if (attempt === 2) {
        await btn.scrollIntoViewIfNeeded().catch(() => {});
        await btn.click({ force: true, timeout: 8000 });
      } else {
        await page.evaluate(() => {
          const all = [...document.querySelectorAll('button, [role="button"]')];
          const hit = all.find((b) => {
            const t = (b.textContent || b.getAttribute('aria-label') || '').trim();
            if (!/^(Switch Now|Switch|Chuyển ngay|Chuyển)$/i.test(t)) return false;
            const r = b.getBoundingClientRect();
            return r.width > 20 && r.height > 15;
          });
          if (hit) hit.click();
        }).catch(() => {});
      }
    } catch {
      // retry next attempt
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await sleep(3000);

    // Handle confirmation modal if Facebook asks to confirm Switch
    const confirmSwitch = page.getByRole('dialog').locator('button, [role="button"]').filter({ hasText: /^(Switch|Chuyển|Switch Now|Chuyển ngay)$/i }).first();
    if (await confirmSwitch.isVisible().catch(() => false)) {
      log('Xác nhận bấm "Switch" trong popup...');
      await confirmSwitch.click({ timeout: 8000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      await sleep(3500);
    }

    await dismissAnnouncementPopups(page);
    await waitForUserIfBlocked(page);

    if (await isAlreadyManaging()) {
      log('✅ Đã chuyển sang quyền quản lý Page.');
      return;
    }
  }
  log('⚠️ Chưa xác nhận chuyển được sang quyền quản lý Page sau 3 lần bấm "Switch".');
}

async function tryAttachVideo(page, scope, videoPath, methodOrder = ['dialog-input', 'filechooser', 'input-last', 'input-first']) {
  for (const method of methodOrder) {
    try {
      if (method === 'filechooser') {
        const mediaBtn = scope.locator(
          '[role="button"]:has-text("Add photos or videos"), [role="button"]:has-text("Thêm ảnh hoặc video"), '
          + '[role="button"]:has-text("Add video"), [role="button"]:has-text("Thêm video"), '
          + '[aria-label*="Photo/video" i], [aria-label*="Ảnh/video" i], [aria-label*="Add photo" i], '
          + '[role="button"]:has-text("Photo/video"), [role="button"]:has-text("Ảnh/video"), '
          + 'div:has-text("Add photos or videos"), div:has-text("Thêm ảnh hoặc video")'
        ).first();
        const visibleBtn = await mediaBtn.isVisible().catch(() => false);
        if (!visibleBtn) continue;
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 8000 }),
          mediaBtn.click({ timeout: 6000 }),
        ]);
        await chooser.setFiles(videoPath);
        return 'filechooser';
      }
      if (method === 'filechooser-force') {
        // Click the exact visible text block for the dropzone (handles nested divs without role="button")
        const dropText = page.getByText(/Add photos or videos|Thêm ảnh hoặc video/i).first();
        if (!(await dropText.isVisible().catch(() => false))) continue;
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 8000 }),
          dropText.click({ force: true, timeout: 6000 }),
        ]);
        await chooser.setFiles(videoPath);
        return 'filechooser-force';
      }
      if (method === 'dialog-input') {
        const vidIn = scope.locator('input[type="file"][accept*="video" i]').first();
        if ((await vidIn.count()) > 0) {
          await vidIn.setInputFiles(videoPath);
          return 'dialog-input(video)';
        }
        const anyIn = scope.locator('input[type="file"]').first();
        if ((await anyIn.count()) > 0) {
          await anyIn.setInputFiles(videoPath);
          return 'dialog-input(any)';
        }
      }
      if (method === 'input-last') {
        const vidIns = page.locator('input[type="file"][accept*="video" i]');
        const c = await vidIns.count();
        if (c > 0) {
          await vidIns.nth(c - 1).setInputFiles(videoPath);
          return `input-last(video ${c})`;
        }
      }
      if (method === 'input-first') {
        const vidIns = page.locator('input[type="file"][accept*="video" i]');
        const c = await vidIns.count();
        if (c > 0) {
          await vidIns.first().setInputFiles(videoPath);
          return `input-first(video ${c})`;
        }
        const anyIn = page.locator('input[type="file"]');
        const ac = await anyIn.count();
        if (ac > 0) {
          await anyIn.nth(ac - 1).setInputFiles(videoPath);
          return `input-last(any ${ac})`;
        }
      }
    } catch {
      // Try next strategy cleanly
    }
  }
  return '';
}

async function openCreatePostAndAttachVideo(page, videoPath) {
  await dismissAnnouncementPopups(page);
  const composerTrigger = page.locator(
    '[role="button"]:has-text("What\'s on your mind"), [role="button"]:has-text("Bạn đang nghĩ gì")'
  ).first();

  await composerTrigger.waitFor({ state: 'visible', timeout: 25000 });
  await dismissAnnouncementPopups(page);
  await composerTrigger.click();

  // Facebook uses either a modal dialog (Flow A) OR a full-page Create post / Create reel composer (Flow B/C).
  const dialog = page.getByRole('dialog').filter({
    hasText: /Create post|Tạo bài viết/i,
  }).first();
  const fullPageHeading = page.getByText(/^(Create post|Create reel|Tạo bài viết|Tạo thước phim)$/i).first();
  const fullPageMedia = page.getByText(/Add photos or videos|Thêm ảnh hoặc video/i).first();

  let scope = dialog;
  let mode = 'create-post';
  const openDeadline = Date.now() + 20000;
  let opened = false;
  while (Date.now() < openDeadline) {
    if (await dialog.isVisible().catch(() => false)) {
      scope = dialog;
      mode = 'create-post';
      opened = true;
      break;
    }
    if (
      (await fullPageHeading.isVisible().catch(() => false))
      && (
        (await fullPageMedia.isVisible().catch(() => false))
        || (await page.locator('input[type="file"]').count()) > 0
      )
    ) {
      log('Phát hiện giao diện toàn màn hình "Create post" (Flow C).');
      scope = page;
      mode = 'create-reel';
      opened = true;
      break;
    }
    await sleep(500);
  }
  if (!opened) {
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
  }
  await sleep(1000);

  const isFlowC = mode === 'create-reel' || /\/post\/create|\/reels\/create/i.test(page.url() || '');
  log(`Đang đính kèm video: ${path.basename(videoPath)}`);
  // On Flow C (/post/create), prefer clicking the real dropzone via filechooser first so React binds the file properly;
  // otherwise Facebook may ignore a silent setInputFiles on a stale hidden input from the underlying Page feed!
  const firstMethod = isFlowC
    ? ['filechooser-force', 'filechooser', 'input-last', 'input-first']
    : ['dialog-input', 'filechooser', 'input-last', 'input-first'];
  let usedMethod = await tryAttachVideo(page, scope, videoPath, firstMethod);
  if (usedMethod) {
    log(`↳ Phương thức đính kèm: ${usedMethod}`);
  } else {
    throw new Error(`Không tìm thấy ô/nút đính kèm video trên giao diện Facebook để tải "${path.basename(videoPath)}".`);
  }

  // Wait for REAL proof that the video finished uploading before allowing caption/post!
  // NEVER return without confirming video attachment (prevents text-only posts!).
  log('Đang chờ video đính kèm & tải lên 100%...');
  const startedWaitAt = Date.now();
  const deadline = startedWaitAt + 180000; // 3 minutes max when upload is actively progressing
  let videoConfirmed = false;
  let loggedDiag = false;
  let attachRetryStep = 0;
  let lastSignalAt = 0;
  const baseNameLower = path.basename(videoPath).toLowerCase();

  while (Date.now() < deadline) {
    await throwIfIdentityConfirmRequired(page);
    await dismissAnnouncementPopups(page);
    const check = await page.evaluate((bName) => {
      const isFullCreatePage = /\/post\/create|\/reels\/create/i.test(location.pathname || '');
      const allDlgs = isFullCreatePage
        ? []
        : [...document.querySelectorAll('[role="dialog"]')].filter((d) => {
            const r = d.getBoundingClientRect();
            return r.width >= 120 && r.height >= 120;
          });
      const createDlgs = allDlgs.filter((d) => /Create post|Tạo bài viết/i.test(d.innerText || d.textContent || ''));
      const activeDlgs = createDlgs.length > 0 ? createDlgs : allDlgs;
      const bodyTxt = document.body?.innerText || '';
      const dlgTxt = activeDlgs.map((d) => `${d.innerText || ''}\n${d.textContent || ''}`).join('\n');
      const txt = activeDlgs.length > 0 ? `${dlgTxt}\n${bodyTxt}` : bodyTxt;
      const scopeTxt = activeDlgs.length > 0 ? dlgTxt : bodyTxt;

      // Exact FB upload progress signals (safe against false positives!)
      const hasPctUploading = /\b([1-9]|[1-9]\d)%\b/.test(scopeTxt) && !/\b100%/.test(scopeTxt);
      const hasUploadingText = /\b(uploading|đang tải lên|processing video|đang xử lý video)\b/i.test(scopeTxt);
      const has100 = /\b100%/.test(scopeTxt) || (activeDlgs.length > 0 && /\b100%/.test(bodyTxt));
      const hasSafeText = /Your reel is safe to publish|Thước phim của bạn an toàn|safe to publish|an toàn để đăng/i.test(txt);
      const hasMediaBadge = hasSafeText || /Uploaded media|Phương tiện đã tải lên|Checking for copyrighted content|Đang kiểm tra nội dung có bản quyền|Choose a thumbnail|Chọn hình thu nhỏ|Remove video|Xóa video|Edit video|Chỉnh sửa video|Replace video|Thay thế video/i.test(txt);
      const hasFileName = bName.length >= 6 && txt.toLowerCase().includes(bName);
      const hasImgOnlyErr = /can't upload|cannot upload|không thể tải lên|file is too large|tệp quá lớn|unsupported format/i.test(scopeTxt);

      // Check <video>, <canvas>, blob/large media preview <img>, or video-remove button inside ALL matching dialogs
      const mediaRoots = activeDlgs.length > 0 ? activeDlgs : [document.body];
      let hasVideoEl = false;
      for (const mr of mediaRoots) {
        if (!mr) continue;
        const vids = [...mr.querySelectorAll('video')];
        if (vids.some((v) => {
          const r = v.getBoundingClientRect();
          return r.width >= 30 || r.height >= 30 || Boolean(v.currentSrc || v.src || v.readyState >= 1);
        })) {
          hasVideoEl = true;
          break;
        }
        const blobImgs = [...mr.querySelectorAll('img[src^="blob:"], canvas')];
        if (blobImgs.some((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 80 && r.height >= 80;
        })) {
          hasVideoEl = true;
          break;
        }
        // New FB Create post modal shows an <img> thumbnail with a remove (X) button & play overlay inside composer
        const largeImgs = [...mr.querySelectorAll('img')].filter((im) => {
          const r = im.getBoundingClientRect();
          return r.width >= 180 && r.height >= 180;
        });
        const hasRemoveMediaBtn = Boolean([...mr.querySelectorAll('[aria-label="Remove"], [aria-label="Remove media"], [aria-label="Remove video"], [aria-label="Remove photo"], [aria-label="Xóa"], [aria-label="Xóa video"]')].some((b) => {
          const r = b.getBoundingClientRect();
          return r.width >= 16 && r.height >= 16;
        }));
        if (largeImgs.length > 0 && hasRemoveMediaBtn) {
          hasVideoEl = true;
          break;
        }
      }

      const hasDescribeBox = Boolean([...(document.querySelectorAll('[contenteditable="true"][role="textbox"], [aria-label*="Describe your reel" i], [aria-label*="Mô tả thước phim" i]') || [])].some((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 15;
      }));
      const postReady = Boolean([...document.querySelectorAll('[role="button"], button')].some((b) => {
        const label = (b.textContent || b.getAttribute('aria-label') || '').trim();
        if (!/^(Post|Đăng|Publish)$/i.test(label)) return false;
        const r = b.getBoundingClientRect();
        if (r.width < 20 || r.height < 20) return false;
        return !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      }));
      const nextReady = Boolean(activeDlgs.some((d) => [...d.querySelectorAll('[role="button"], button')].some((b) => {
        const label = (b.textContent || b.getAttribute('aria-label') || '').trim();
        if (!/^(Next|Tiếp)$/i.test(label)) return false;
        const r = b.getBoundingClientRect();
        if (r.width < 20 || r.height < 20) return false;
        return !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      })));

      return {
        url: location.pathname || '',
        isFullCreatePage,
        inDialog: createDlgs.length > 0 || (allDlgs.length > 0 && !isFullCreatePage),
        dlgCount: createDlgs.length,
        hasPctUploading,
        hasUploadingText,
        has100,
        hasSafeText,
        hasMediaBadge,
        hasFileName,
        hasVideoEl,
        hasImgOnlyErr,
        hasDescribeBox,
        postReady,
        nextReady,
      };
    }, baseNameLower).catch(() => ({
      url: '', isFullCreatePage: false, inDialog: false, dlgCount: 0, hasPctUploading: false, hasUploadingText: false,
      has100: false, hasSafeText: false, hasMediaBadge: false, hasFileName: false, hasVideoEl: false,
      hasImgOnlyErr: false, hasDescribeBox: false, postReady: false, nextReady: false,
    }));

    if (check.hasImgOnlyErr) {
      throw new Error(`Facebook báo lỗi tải video "${path.basename(videoPath)}" — đã hủy đăng để tránh đăng mỗi chữ.`);
    }

    // Flow B/C: full-page "Create reel" / "Create post" composer (e.g. facebook.com/post/create)
    if (check.isFullCreatePage || !check.inDialog) {
      const reallyHasVideo = check.hasMediaBadge || check.hasVideoEl || check.has100 || check.hasFileName;
      if (reallyHasVideo && (check.hasDescribeBox || check.postReady) && !check.hasPctUploading && !check.hasUploadingText) {
        log(`✅ Đã xác nhận video đính kèm sẵn sàng (Flow B/C: ${check.hasMediaBadge ? 'Uploaded media' : (check.hasVideoEl ? 'video preview' : '100%')}${check.postReady ? ', nút Post bật' : ''}).`);
        mode = 'create-reel';
        scope = page;
        videoConfirmed = true;
        await sleep(1000);
        break;
      }
    }

    // Flow A: Create post modal dialog (has visible enabled Next/Tiếp button)
    if (check.inDialog) {
      let nextEnabled = check.nextReady;
      if (!nextEnabled) {
        const nextBtn = dialog.getByRole('button', { name: /^(Next|Tiếp)$/i }).first();
        nextEnabled = (await nextBtn.isVisible().catch(() => false))
          && !(await nextBtn.isDisabled().catch(() => true));
      }

      if (nextEnabled && (check.has100 || check.hasSafeText) && (check.hasVideoEl || check.hasMediaBadge || check.has100)) {
        log(`✅ Video đã tải lên 100% (Flow A: Create post${check.hasSafeText ? ' · safe to publish' : ''}).`);
        videoConfirmed = true;
        break;
      }
      if (!check.hasPctUploading && !check.hasUploadingText && nextEnabled && (check.hasVideoEl || check.hasMediaBadge || check.hasFileName)) {
        await sleep(2500);
        log('✅ Đã xác nhận video sẵn sàng (Flow A).');
        videoConfirmed = true;
        break;
      }
    }

    const hasAnySignal = check.hasPctUploading || check.hasUploadingText || check.has100
      || check.hasSafeText || check.hasMediaBadge || check.hasVideoEl || check.hasFileName
      || check.postReady || check.nextReady;
    if (hasAnySignal) lastSignalAt = Date.now();

    const elapsedMs = Date.now() - startedWaitAt;
    // Auto-retry attaching video if composer stayed completely empty (e.g. Flow C bound a stale hidden input!)
    if (!hasAnySignal && attachRetryStep === 0 && elapsedMs > 12000) {
      attachRetryStep = 1;
      const retryOrder = usedMethod.startsWith('filechooser')
        ? ['input-last', 'input-first', 'filechooser-force']
        : ['filechooser-force', 'filechooser', 'input-last'];
      const retried = await tryAttachVideo(page, scope, videoPath, retryOrder);
      log(`↻ Chưa thấy tín hiệu video sau 12s — tự thử đính kèm lại (${retried || 'không tìm thấy'})...`);
      if (retried) usedMethod = retried;
      await sleep(2000);
      continue;
    }
    if (!hasAnySignal && attachRetryStep === 1 && elapsedMs > 28000) {
      attachRetryStep = 2;
      // Try every remaining video file input directly in reverse order as final fallback
      const altOrder = usedMethod.startsWith('input-last')
        ? ['input-first', 'filechooser-force', 'filechooser']
        : ['input-last', 'filechooser-force', 'input-first'];
      const retried = await tryAttachVideo(page, scope, videoPath, altOrder);
      log(`↻ Vẫn chưa thấy tín hiệu video sau 28s — thử đính kèm lần cuối (${retried || 'không tìm thấy'})...`);
      if (retried) usedMethod = retried;
      await sleep(2000);
      continue;
    }

    // Fail fast (75s instead of 180s) if composer is still 100% empty after all retries
    if (!lastSignalAt && attachRetryStep >= 2 && elapsedMs > 75000) {
      throw new Error(`Không gắn được video "${path.basename(videoPath)}" vào khung Create post sau 3 lần thử (${elapsedMs / 1000 | 0}s, trống hoàn toàn) — bỏ qua an toàn!`);
    }

    if (!loggedDiag && elapsedMs > 18000) {
      loggedDiag = true;
      log(`ℹ️ Đang chờ tải video (${check.url || '?'} · dlg=${check.inDialog}(${check.dlgCount}) · 100=${check.has100} · safe=${check.hasSafeText} · badge=${check.hasMediaBadge} · vid=${check.hasVideoEl} · next=${check.nextReady} · pct=${check.hasPctUploading} · post=${check.postReady})...`);
    }
    await sleep(1800);
  }

  if (!videoConfirmed) {
    throw new Error(`Không xác nhận được video "${path.basename(videoPath)}" đã đính kèm/tải lên 100% sau 180s — đã HỦY đăng để tránh đăng mỗi chữ không có video!`);
  }

  return { mode, scope, videoConfirmed: true };
}

async function pasteCaption(page, composer, caption) {
  if (!caption) return;
  log(`Đang dán nội dung caption (${caption.length} ký tự)...`);

  // NEVER use .first() blindly on [contenteditable="true"][role="textbox"] because Facebook keeps
  // hidden "Comment as ..." feed textboxes earlier in the DOM behind /post/create!
  const findBestCaptionBox = async () => {
    const boxes = composer.scope.locator('[contenteditable="true"][role="textbox"]');
    const count = await boxes.count().catch(() => 0);
    let fallback = null;
    for (let i = 0; i < count; i++) {
      const box = boxes.nth(i);
      if (!(await box.isVisible().catch(() => false))) continue;
      const bb = await box.boundingBox().catch(() => null);
      if (!bb || bb.width < 40 || bb.height < 16) continue;
      const meta = await box.evaluate((el) => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('aria-placeholder') || ''} ${el.getAttribute('placeholder') || ''}`).catch(() => '');
      if (/comment as|bình luận dưới tên|write a comment|viết bình luận|reply to|trả lời/i.test(meta)) continue;
      if (/describe your reel|mô tả thước phim|what's on your mind|bạn đang nghĩ gì|create a public post|tạo bài viết công khai/i.test(meta)) {
        return box;
      }
      if (!fallback) fallback = box;
    }
    return fallback;
  };

  let textbox = null;
  const waitEnd = Date.now() + 20000;
  while (Date.now() < waitEnd) {
    textbox = await findBestCaptionBox();
    if (textbox) break;
    await sleep(400);
  }
  if (!textbox) {
    throw new Error('Không tìm thấy ô nhập caption đang hiển thị (Describe your reel / What\'s on your mind).');
  }
  await textbox.scrollIntoViewIfNeeded().catch(() => {});
  await textbox.click();
  await sleep(300);

  // Use insertText so multiline captions paste cleanly without triggering shortcuts
  const lines = caption.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      await page.keyboard.insertText(lines[i]);
    }
    if (i < lines.length - 1) {
      await page.keyboard.press('Enter');
    }
  }
  await sleep(800);
}

async function submitReelPost(page, composer) {
  const findVisiblePostBtn = async () => {
    const btns = page.getByRole('button', { name: /^(Post|Đăng|Publish)$/i });
    const cnt = await btns.count().catch(() => 0);
    for (let i = cnt - 1; i >= 0; i--) {
      const b = btns.nth(i);
      if (await b.isVisible().catch(() => false)) return b;
    }
    return btns.first();
  };
  let postBtnLocator = await findVisiblePostBtn();

  // Final safety check right before posting: never publish a text-only post if Facebook dropped the video!
  const verifyVideoStillAttached = async () => page.evaluate(() => {
    const txt = document.body?.innerText || '';
    const hasVideoEl = [...document.querySelectorAll('video')].some((v) => {
      const r = v.getBoundingClientRect();
      return r.width >= 30 || r.height >= 30 || Boolean(v.currentSrc || v.src || v.readyState >= 1);
    });
    const hasMediaMarker = /Uploaded media|Phương tiện đã tải lên|Your reel is safe to publish|Reel settings|Cài đặt thước phim|Edit reel|Chỉnh sửa thước phim|Remove video|Xóa video/i.test(txt);
    return hasVideoEl || hasMediaMarker;
  }).catch(() => true);

  if (composer.mode === 'create-reel') {
    log('Giao diện Create reel — chờ nút Post sẵn sàng...');
    await postBtnLocator.waitFor({ state: 'visible', timeout: 30000 });
    for (let i = 0; i < 60; i++) {
      if (!(await postBtnLocator.isDisabled().catch(() => true))) break;
      await sleep(1000);
    }
    if (!(await verifyVideoStillAttached())) {
      throw new Error('Không thấy video trong giao diện đăng ngay trước khi bấm Post — đã HỦY để tránh đăng mỗi chữ!');
    }
    log('Bấm Post để đăng Reel...');
    await postBtnLocator.click();
  } else {
    const findVisibleNextBtn = async () => {
      const btns = page.getByRole('button', { name: /^(Next|Tiếp)$/i });
      const cnt = await btns.count().catch(() => 0);
      for (let i = cnt - 1; i >= 0; i--) {
        const b = btns.nth(i);
        if (await b.isVisible().catch(() => false)) return b;
      }
      return composer.scope.getByRole('button', { name: /^(Next|Tiếp)$/i }).first();
    };
    const nextBtn = await findVisibleNextBtn();
    await nextBtn.waitFor({ state: 'visible', timeout: 30000 });
    for (let i = 0; i < 30; i++) {
      if (!(await nextBtn.isDisabled().catch(() => true))) break;
      await sleep(1000);
    }
    log('Bấm Next → chuyển sang bước chỉnh sửa / Reel settings...');
    await nextBtn.click();
    await sleep(2500);

    // Some Pages show an intermediate "Edit reel" screen with another "Next" button before "Post".
    const anyNextLocator = page.getByRole('button', { name: /^(Next|Tiếp)$/i }).first();
    let postBtnReady = false;
    const deadline = Date.now() + 60000;
    let extraNextClicks = 0;

    while (Date.now() < deadline) {
      postBtnLocator = await findVisiblePostBtn();
      if (await postBtnLocator.isVisible().catch(() => false)) {
        if (!(await postBtnLocator.isDisabled().catch(() => true))) {
          postBtnReady = true;
          break;
        }
      } else if (extraNextClicks < 3 && (await anyNextLocator.isVisible().catch(() => false))) {
        const disabled = await anyNextLocator.isDisabled().catch(() => true);
        if (!disabled) {
          extraNextClicks++;
          const editVisible = await page.getByText(/Edit reel|Chỉnh sửa thước phim/i).first().isVisible().catch(() => false);
          log(`Bấm Next (${editVisible ? 'màn hình Edit reel' : `bước trung gian #${extraNextClicks}`})...`);
          await anyNextLocator.click();
          await sleep(2500);
          continue;
        }
      }
      await sleep(1000);
    }

    if (!postBtnReady) {
      await postBtnLocator.waitFor({ state: 'visible', timeout: 10000 });
    }
    if (!(await verifyVideoStillAttached())) {
      throw new Error('Không thấy video trong giao diện Reel settings ngay trước khi bấm Post — đã HỦY để tránh đăng mỗi chữ!');
    }

    log('Bấm Post để đăng Reel...');
    await postBtnLocator.click();
  }

  // Wait briefly for optional "Speak with people directly" popup or identity confirmation block
  for (let i = 0; i < 10; i++) {
    await sleep(1000);
    await throwIfIdentityConfirmRequired(page);
    await dismissOptionalPopups(page);
    const stillInModal = await page.getByText(/Reel settings|Cài đặt thước phim|Create reel|Tạo thước phim/i).first().isVisible().catch(() => false);
    if (!stillInModal) break;
  }
  await throwIfIdentityConfirmRequired(page);
  await closeStaleEmptyComposer(page);
  log('Đã gửi yêu cầu đăng Reel. Đang chờ Facebook xử lý...');
}

function extractReelIdFromUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const m1 = s.match(/\/(?:reel|reels|videos)\/(\d{6,})/i);
  if (m1) return m1[1];
  try {
    const u = new URL(s, 'https://www.facebook.com');
    for (const k of ['video_id', 'v', 'story_fbid', 'reel_id']) {
      const val = u.searchParams.get(k);
      if (val && /^\d{6,}$/.test(val)) return val;
    }
  } catch {}
  return '';
}

function normalizeFbNotifHref(rawHref) {
  const s = String(rawHref || '').trim();
  if (!s || s === '#') return '';
  try {
    const u = new URL(s, 'https://www.facebook.com');
    if (!/(^|\.)facebook\.com$/i.test(u.hostname)) return '';
    // Keep only stable identifiers; strip volatile tracking params
    const rid = extractReelIdFromUrl(u.toString());
    if (rid) return `reel:${rid}`;
    const nid = u.searchParams.get('notif_id');
    if (nid) return `notif:${nid}`;
    const keepParams = new URLSearchParams();
    for (const k of ['id', 'story_fbid', 'fbid', 'video_id', 'v', 'notif_t']) {
      const val = u.searchParams.get(k);
      if (val) keepParams.set(k, val);
    }
    const qs = keepParams.toString();
    return `${u.pathname.replace(/\/+$/, '')}${qs ? '?' + qs : ''}`.toLowerCase();
  } catch {
    return '';
  }
}

function extractNotifKey(href, text = '') {
  const norm = normalizeFbNotifHref(href);
  if (norm) return norm;
  const cleanTxt = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
  return cleanTxt ? `txt:${cleanTxt}` : '';
}

function isOldNotificationText(rawText) {
  const s = String(rawText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s) return false;
  // Fresh indicators (Unicode-safe boundary so Vietnamese diacritics match cleanly)
  if (/(^|[^\p{L}\p{N}])(just now|a few seconds|seconds? ago|vừa xong|vài giây)(?![\p{L}\p{N}])/iu.test(s)) return false;
  // Clearly old: hours, days, weeks, months, years, yesterday
  if (/(^|[^\p{L}\p{N}])(yesterday|hôm qua|last week|tuần trước)(?![\p{L}\p{N}])/iu.test(s)) return true;
  if (/(^|[^\p{L}\p{N}])(\d+\s*(?:h|hr|hrs|hour|hours|giờ|d|day|days|ngày|w|wk|wks|week|weeks|tuần|mo|mos|month|months|tháng|y|yr|yrs|year|years|năm))(?![\p{L}\p{N}])/iu.test(s)) return true;
  // Minutes: ignore if > 10 minutes old
  const mMin = s.match(/(?:^|[^\p{L}\p{N}])(\d+)\s*(?:m|min|mins|minute|minutes|phút)(?![\p{L}\p{N}])/iu);
  if (mMin && Number(mMin[1]) > 10) return true;
  return false;
}

function buildChapMatchNeedles(rawChapUrl) {
  const s = String(rawChapUrl || '').trim();
  if (!s) return [];
  let unwrapped = s;
  if (/facebook\.com\/l\.php\?u=/i.test(s)) {
    try {
      const inner = new URL(s).searchParams.get('u');
      if (inner && /^https?:\/\//i.test(inner)) unwrapped = inner.trim();
    } catch {}
  }
  const needles = new Set();
  try {
    const u = new URL(unwrapped);
    const pathNoSlash = decodeURIComponent(u.pathname || '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const host = (u.hostname || '').replace(/^www\./i, '').toLowerCase();
    if (pathNoSlash.length >= 6) {
      needles.add(pathNoSlash.slice(0, 28));
      const lastSeg = pathNoSlash.split('/').filter(Boolean).pop() || '';
      if (lastSeg.length >= 6) needles.add(lastSeg.slice(0, 24));
    }
    if (host && pathNoSlash.length >= 4) {
      needles.add(`${host}/${pathNoSlash}`.slice(0, 32));
    }
  } catch {}
  // Fallback only if NOT a generic l.facebook.com/l.php wrapper prefix
  const lower = unwrapped.toLowerCase();
  if (!lower.startsWith('https://l.facebook.com/l.php') && !lower.startsWith('http://l.facebook.com/l.php')) {
    const trimmed = lower.replace(/^https?:\/\/(www\.)?/i, '');
    if (trimmed.length >= 8) needles.add(trimmed.slice(0, 28));
  }
  if (needles.size === 0) needles.add(lower.slice(-24));
  return [...needles].filter(Boolean);
}

async function collectVisibleReelIds(page) {
  return page.evaluate(() => {
    const ids = new Set();
    for (const a of document.querySelectorAll('a[href*="/reel/"], a[href*="/videos/"]')) {
      const h = a.getAttribute('href') || '';
      const m = h.match(/\/(?:reel|reels|videos)\/(\d{6,})/i);
      if (m) ids.add(m[1]);
    }
    return [...ids];
  }).catch(() => []);
}

async function findNotificationsBell(page) {
  const bannerBell = page.locator('[role="banner"]').locator(
    '[role="button"][aria-label*="Notifications" i], [role="button"][aria-label*="Thông báo" i], a[aria-label*="Notifications" i], a[aria-label*="Thông báo" i]'
  ).first();
  if (await bannerBell.isVisible().catch(() => false)) return bannerBell;
  const fallbackBell = page.locator(
    '[role="button"][aria-label*="Notifications" i], [role="button"][aria-label*="Thông báo" i], a[aria-label*="Notifications" i], a[aria-label*="Thông báo" i]'
  ).first();
  if (await fallbackBell.isVisible().catch(() => false)) return fallbackBell;
  return null;
}

async function readReadyReelNotificationsInDom(page) {
  return page.evaluate(() => {
    const READY_RE = /Your reel is ready to view|ready to view|Your video is ready|Thước phim của bạn đã sẵn sàng|Video của bạn đã sẵn sàng|đã sẵn sàng để xem/i;
    const rawEls = [...document.querySelectorAll('a[href], [role="link"]')];
    const results = [];
    const seen = new Set();
    for (const el of rawEls) {
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      const st = window.getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
      const href = el.getAttribute('href') || '';
      const text = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const isReadyText = READY_RE.test(text);
      const isReadyHref = /fb_shorts_video_processed/i.test(href);
      if (!isReadyText && !isReadyHref) continue;
      // Prefer outer <a> if nested [role="link"] sits inside an <a> already matched
      const dedupKey = `${href}|${text.slice(0, 80)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      let absUrl = '';
      if (href && href !== '#' && !/^javascript:/i.test(href)) {
        try {
          const u = new URL(href, 'https://www.facebook.com');
          if (/(^|\.)facebook\.com$/i.test(u.hostname)) absUrl = u.toString();
        } catch {}
      }
      // Try finding closest link ancestor if this element had no href
      if (!absUrl) {
        const parentA = el.closest('a[href]');
        const ph = parentA ? (parentA.getAttribute('href') || '') : '';
        if (ph && ph !== '#' && !/^javascript:/i.test(ph)) {
          try {
            const u = new URL(ph, 'https://www.facebook.com');
            if (/(^|\.)facebook\.com$/i.test(u.hostname)) absUrl = u.toString();
          } catch {}
        }
      }
      // Include parent notification row text to reliably capture timestamp ("2h", "Just now", etc.)
      const row = el.closest('[role="listitem"], [role="row"], [data-visualcompletion]') || el.parentElement;
      const rowText = (row ? row.innerText : text).replace(/\s+/g, ' ').trim().slice(0, 220);
      results.push({ href: absUrl || href, absUrl, text: rowText || text });
    }
    return results;
  }).catch(() => []);
}

async function getReadyReelNotificationKeys(page) {
  await dismissAnnouncementPopups(page);
  await closeStaleEmptyComposer(page);
  const bell = await findNotificationsBell(page);
  if (!bell) return [];
  try {
    await bell.click({ timeout: 5000 });
  } catch {
    await bell.click({ force: true, timeout: 4000 }).catch(() => {});
  }
  // Wait up to 3.5s for notifications list to hydrate (not just 1.5s!)
  const end = Date.now() + 3500;
  let items = [];
  while (Date.now() < end) {
    await sleep(700);
    items = await readReadyReelNotificationsInDom(page);
    if (items.length > 0) break;
  }
  const keys = [];
  for (const it of items) {
    const k = extractNotifKey(it.absUrl || it.href, it.text);
    if (k) keys.push(k);
    const rid = extractReelIdFromUrl(it.absUrl || it.href);
    if (rid) keys.push(`reel:${rid}`);
  }
  await page.keyboard.press('Escape').catch(() => {});
  return keys;
}

async function closeStaleEmptyComposer(page) {
  // After clicking Post, Facebook sometimes re-shows an empty "Create post" modal (no media, disabled Next)
  // whose backdrop blocks clicking the Notifications bell. Close it safely!
  const closed = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 180 && r.height > 150;
    });
    for (const d of dialogs) {
      const txt = (d.innerText || '').trim();
      if (!/Create post|Tạo bài viết/i.test(txt)) continue;
      // Never close a dialog that still has video/upload/active Post button!
      if (/Uploaded media|Your reel is safe|Checking for copyrighted|100%|Đang tải lên|Uploading|Remove video|Xóa video|Edit reel|Chỉnh sửa thước phim|Reel settings|Cài đặt thước phim/i.test(txt)) continue;
      if (d.querySelector('video, img[src^="blob:"]')) continue;
      const hasEnabledAction = [...d.querySelectorAll('button, [role="button"]')].some((b) => {
        const label = (b.textContent || b.getAttribute('aria-label') || '').trim();
        if (!/^(Next|Tiếp|Post|Đăng|Publish)$/i.test(label)) return false;
        return !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      });
      if (hasEnabledAction) continue;
      const closeBtn = d.querySelector('[aria-label="Close"], [aria-label="Đóng"]');
      if (closeBtn) {
        closeBtn.click();
        return true;
      }
    }
    return false;
  }).catch(() => false);
  if (closed) {
    log('Đã tự đóng hộp "Create post" trống còn sót để bấm chuông thông báo.');
    await sleep(700);
  }
  return closed;
}

async function verifyOpenedReelIsNew(page, { existingReelIds = new Set(), caption = '' } = {}) {
  const curUrl = page.url() || '';
  const openedId = extractReelIdFromUrl(curUrl);
  if (openedId && existingReelIds.has(openedId)) {
    return { ok: false, reelId: openedId, reason: `Reel ${openedId} đã tồn tại trên Page trước khi đăng` };
  }
  // If we opened a Reel URL and have a substantive caption, reject only if a different non-empty caption is clearly shown
  // while we couldn't verify via existingReelIds (e.g. brand-new Page or insights link).
  if (!openedId && caption) {
    const snippetWords = String(caption)
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 4)
      .slice(0, 6);
    if (snippetWords.length >= 3) {
      const bodyTxt = await page.evaluate(() => (document.body?.innerText || '').toLowerCase()).catch(() => '');
      const hasAnyMatch = snippetWords.some((w) => bodyTxt.includes(w));
      if (!hasAnyMatch && /\/reel\/|\/videos\//i.test(curUrl)) {
        return { ok: false, reelId: openedId, reason: 'Caption trên Reel mở ra không khớp bài vừa đăng' };
      }
    }
  }
  return { ok: true, reelId: openedId };
}

async function waitAndOpenReadyReel(page, timeoutSec, seenKeys = new Set(), {
  pageUrl = '',
  existingReelIds = new Set(),
  caption = '',
} = {}) {
  const startMs = Date.now();
  const deadline = startMs + timeoutSec * 1000;
  let attempt = 0;
  let lastReelsTabFallback = 0;

  const tryCandidate = async (cand, sourceLabel) => {
    const key = extractNotifKey(cand.absUrl || cand.href, cand.text);
    const rid = extractReelIdFromUrl(cand.absUrl || cand.href);
    if ((key && seenKeys.has(key)) || (rid && seenKeys.has(`reel:${rid}`))) return false;
    if (rid && existingReelIds.has(rid)) {
      log(`⚠️ Bỏ qua thông báo cũ (${sourceLabel}): Reel ${rid} đã có trên Page trước khi đăng.`);
      seenKeys.add(`reel:${rid}`);
      if (key) seenKeys.add(key);
      return false;
    }
    if (isOldNotificationText(cand.text)) {
      log(`⚠️ Bỏ qua thông báo cũ (${sourceLabel}): "${cand.text.slice(0, 65)}..."`);
      if (key) seenKeys.add(key);
      if (rid) seenKeys.add(`reel:${rid}`);
      return false;
    }

    log(`Thấy thông báo MỚI (${sourceLabel}) → tự động mở Reel...`);
    if (cand.absUrl) {
      await page.goto(cand.absUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    } else {
      // Last-resort DOM click when Facebook omits href completely
      await page.evaluate((targetTxt) => {
        const els = [...document.querySelectorAll('a[href], [role="link"]')];
        const hit = els.find((el) => (el.innerText || '').replace(/\s+/g, ' ').trim().includes(targetTxt));
        if (hit) hit.click();
      }, cand.text.slice(0, 35)).catch(() => {});
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
    await sleep(3800);

    const check = await verifyOpenedReelIsNew(page, { existingReelIds, caption });
    if (!check.ok) {
      log(`⚠️ Không bình luận vì ${check.reason} — quay lại chờ đúng Reel mới...`);
      if (key) seenKeys.add(key);
      if (check.reelId) seenKeys.add(`reel:${check.reelId}`);
      if (pageUrl) {
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(2500);
      }
      return false;
    }
    if (key) seenKeys.add(key);
    if (check.reelId) seenKeys.add(`reel:${check.reelId}`);
    return true;
  };

  while (Date.now() < deadline) {
    attempt++;
    await dismissOptionalPopups(page);
    await dismissAnnouncementPopups(page);
    await closeStaleEmptyComposer(page);

    if (attempt === 1) {
      await throwIfIdentityConfirmRequired(page);
    }

    // Periodically reload the page so Facebook refreshes stale bell notifications
    if (attempt > 1 && attempt % 8 === 0) {
      log('Làm mới trang (reload) để cập nhật thông báo mới từ Facebook...');
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(3500);
      await dismissAnnouncementPopups(page);
    }

    // 1. Check toast / inline notification link first (newest reel)
    const toastCandidates = await readReadyReelNotificationsInDom(page);
    for (const cand of toastCandidates) {
      if (await tryCandidate(cand, 'toast')) return true;
    }

    // 2. Periodically open Notifications bell
    if (attempt === 1 || attempt % 2 === 0) {
      const bell = await findNotificationsBell(page);
      if (bell) {
        const bellLabel = await bell.getAttribute('aria-label').catch(() => '');
        if (attempt === 1 || attempt % 6 === 0) {
          log(`Đang kiểm tra chuông thông báo (${bellLabel || 'Notifications'})...`);
        }
        try {
          await bell.click({ timeout: 5000 });
        } catch {
          await dismissAnnouncementPopups(page);
          await closeStaleEmptyComposer(page);
          await bell.click({ force: true, timeout: 4000 }).catch(() => {});
        }
        await sleep(2000);

        const notifCandidates = await readReadyReelNotificationsInDom(page);
        for (const cand of notifCandidates) {
          if (await tryCandidate(cand, 'Notifications')) return true;
        }
        // Close dropdown before next poll
        await page.keyboard.press('Escape').catch(() => {});
      } else if (attempt === 1 || attempt % 6 === 0) {
        log('⚠️ Chưa tìm thấy nút chuông Notifications trên thanh menu.');
      }
    }

    // 3. Direct /reels/ tab fallback if bell didn't deliver after 60s (checks every ~45s)
    const elapsedSec = (Date.now() - startMs) / 1000;
    if (pageUrl && elapsedSec >= 60 && Date.now() - lastReelsTabFallback >= 45000) {
      lastReelsTabFallback = Date.now();
      const reelsUrl = toReelsTabUrl(pageUrl);
      log('Kiểm tra trực tiếp tab /reels/ của Page để tìm Reel mới...');
      await page.goto(reelsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      const nowIds = await collectVisibleReelIds(page);
      const brandNewId = nowIds.find((id) => !existingReelIds.has(id) && !seenKeys.has(`reel:${id}`));
      if (brandNewId) {
        const newReelUrl = `https://www.facebook.com/reel/${brandNewId}`;
        log(`✅ Tìm thấy Reel MỚI trên tab /reels/: ${brandNewId} → mở để bình luận...`);
        await page.goto(newReelUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(3800);
        seenKeys.add(`reel:${brandNewId}`);
        return true;
      }
      // Return to main Page URL to keep polling bell
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(2500);
    }

    await sleep(5000);
  }

  return false;
}

async function commentChapLink(page, chapUrl, rowNum = '') {
  if (!chapUrl) {
    log('Dòng này không có link Chap, bỏ qua bước bình luận.');
    return false;
  }

  const findVisibleCommentBox = async () => {
    const selectors = [
      '[contenteditable="true"][role="textbox"][aria-label*="Comment" i]',
      '[contenteditable="true"][role="textbox"][aria-label*="Bình luận" i]',
      '[contenteditable="true"][role="textbox"][aria-label*="Write a comment" i]',
      '[contenteditable="true"][role="textbox"][aria-label*="Viết bình luận" i]',
    ];
    for (const sel of selectors) {
      const el = page.locator(sel).last();
      if (await el.isVisible().catch(() => false)) return el;
    }
    const generic = page.locator('[contenteditable="true"][role="textbox"]').last();
    if (await generic.isVisible().catch(() => false)) return generic;
    return null;
  };

  const clickReelCommentToggle = async (attempt = 1) => page.evaluate((att) => {
    const candidates = [...document.querySelectorAll('[role="button"][aria-label], button[aria-label]')];
    const scored = [];
    for (const el of candidates) {
      const lbl = (el.getAttribute('aria-label') || '').trim();
      if (!lbl) continue;
      // Match the Reel Comment drawer button, never "Comment by ...", "Comments settings", "Hide", "Reply", etc.
      if (/comment by|bình luận của|setting|cài đặt|hide|ẩn|close|đóng|delete|xóa|reply|trả lời|filter|lọc/i.test(lbl)) continue;
      if (!/^(comment|comments|leave a comment|view comments|bình luận|viết bình luận|xem bình luận)\b/i.test(lbl)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 18 || r.height < 18) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const st = window.getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
      // Prefer exact "Comment"/"Bình luận" and buttons on the right side of the Reel player
      let score = 0;
      if (/^(comment|comments|bình luận)$/i.test(lbl)) score += 10;
      if (r.left > window.innerWidth * 0.45) score += 8;
      if (r.top > window.innerHeight * 0.25 && r.top < window.innerHeight * 0.92) score += 4;
      scored.push({ el, lbl, score });
    }
    if (!scored.length) return '';
    scored.sort((a, b) => b.score - a.score);
    const pick = scored[att === 3 && scored.length > 1 ? 1 : 0];
    pick.el.scrollIntoView({ block: 'center', inline: 'center' });
    pick.el.click();
    return pick.lbl;
  }, attempt).catch(() => '');

  // Safe focus for Facebook Lexical comment box (avoids bottom toolbar icons & hover tooltips intercepting pointer events!)
  const focusCommentBox = async (box) => {
    await box.scrollIntoViewIfNeeded().catch(() => {});
    // Move mouse away briefly to clear any floating tooltip
    await page.mouse.move(10, 10).catch(() => {});
    await sleep(200);
    try {
      // Click top-left text area, NOT the center where emoji/GIF/photo icons overlap!
      await box.click({ position: { x: 18, y: 12 }, timeout: 5000 });
    } catch {
      try {
        await box.click({ position: { x: 14, y: 10 }, force: true, timeout: 4000 });
      } catch {
        await box.evaluate((el) => {
          el.focus();
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }).catch(() => {});
      }
    }
    await sleep(350);
  };

  let commentBox = await findVisibleCommentBox();
  // On full-screen Reel viewer the comments drawer is collapsed until clicking the right-side Comment button
  for (let att = 1; !commentBox && att <= 3; att++) {
    const clickedLbl = await clickReelCommentToggle(att);
    if (clickedLbl) {
      log(`Mở khung bình luận của Reel (nút "${clickedLbl}", lần ${att}/3)...`);
    } else {
      const openCmtBtn = page.locator(
        '[role="button"][aria-label*="Comment" i], [role="button"][aria-label*="Bình luận" i], button[aria-label*="Comment" i], button[aria-label*="Bình luận" i]'
      );
      const cnt = await openCmtBtn.count();
      for (let i = cnt - 1; i >= 0; i--) {
        const b = openCmtBtn.nth(i);
        const lbl = (await b.getAttribute('aria-label').catch(() => '')) || '';
        if (/comment by|bình luận của|setting|hide|close|reply/i.test(lbl)) continue;
        if (await b.isVisible().catch(() => false)) {
          log(`Mở khung bình luận của Reel (lần ${att}/3)...`);
          await b.click({ force: att >= 2, timeout: 5000 }).catch(() => {});
          break;
        }
      }
    }
    const waitEnd = Date.now() + 6000;
    while (Date.now() < waitEnd) {
      await sleep(750);
      commentBox = await findVisibleCommentBox();
      if (commentBox) break;
    }
  }
  if (!commentBox) {
    const fallbackSel = page.locator(
      '[contenteditable="true"][role="textbox"][aria-label*="Comment" i], [contenteditable="true"][role="textbox"][aria-label*="Bình luận" i], [contenteditable="true"][role="textbox"]'
    ).last();
    try {
      await fallbackSel.waitFor({ state: 'visible', timeout: 8000 });
      commentBox = fallbackSel;
    } catch {
      throw new Error('Đã đăng Reel nhưng không mở được khung bình luận sau 3 lần bấm nút Comment — bỏ qua để tiếp tục bài khác.');
    }
  }

  const prefixNoGap = String(COMMENT_PREFIX || '').trimEnd();
  let finalChap = String(chapUrl || '').trim();
  // Avoid double-wrapping if user's prefix already ends with "l.php?u="
  if (/l\.php\?u=$/i.test(prefixNoGap) && /facebook\.com\/l\.php\?u=/i.test(finalChap)) {
    try {
      const inner = new URL(finalChap).searchParams.get('u');
      if (inner && /^https?:\/\//i.test(inner)) finalChap = inner.trim();
    } catch {}
  }
  const fullComment = `${prefixNoGap}${finalChap}`;
  const needles = buildChapMatchNeedles(finalChap);

  const inspectCommentState = async () => page.evaluate(({ needleList }) => {
    const matchesAny = (txt) => {
      const lower = String(txt || '').toLowerCase();
      return needleList.some((n) => n && lower.includes(n));
    };
    const boxes = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')];
    let boxTextLen = 0;
    const boxHasUrl = boxes.some((b) => {
      const t = (b.textContent || '').trim();
      if (t.length > boxTextLen) boxTextLen = t.length;
      return matchesAny(t);
    });
    // Count only comment articles/containers OUTSIDE editable boxes
    const arts = [...document.querySelectorAll('div[role="article"], [aria-label*="Comment by" i], [aria-label*="Bình luận của" i]')];
    let postedCount = 0;
    for (const a of arts) {
      if (a.querySelector('[contenteditable="true"][role="textbox"]') && !/Comment by|Bình luận của/i.test(a.getAttribute('aria-label') || '')) {
        continue;
      }
      const txt = a.innerText || '';
      const hrefs = [...a.querySelectorAll('a[href]')].map((l) => l.getAttribute('href') || '').join(' ');
      if (matchesAny(txt) || matchesAny(hrefs)) postedCount++;
    }
    return { boxHasUrl, boxTextLen, postedCount };
  }, { needleList: needles }).catch(() => ({ boxHasUrl: false, boxTextLen: 0, postedCount: 0 }));

  const tryClickSendButton = async () => page.evaluate(() => {
    const btns = [
      ...document.querySelectorAll(
        '#focused-state-composer-submit [role="button"], #focused-state-composer-submit button, '
        + '[role="button"][aria-label="Comment" i], [role="button"][aria-label="Bình luận" i], '
        + '[role="button"][aria-label="Send" i], [role="button"][aria-label="Gửi" i], '
        + 'button[aria-label="Comment" i], button[aria-label="Bình luận" i], '
        + 'button[aria-label="Send" i], button[aria-label="Gửi" i]'
      ),
    ];
    for (let i = btns.length - 1; i >= 0; i--) {
      const b = btns[i];
      const r = b.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) continue;
      if (b.getAttribute('aria-disabled') === 'true' || b.disabled) continue;
      b.click();
      return b.getAttribute('aria-label') || 'submit';
    }
    return '';
  }).catch(() => '');

  const beforeState = await inspectCommentState();
  await focusCommentBox(commentBox);

  log(`Đang nhập bình luận liền mạch: ${fullComment}`);
  await page.keyboard.insertText(fullComment);
  await sleep(1000);

  // Verify text ACTUALLY landed inside the Lexical editor before hitting Enter!
  let state = await inspectCommentState();
  if (!state.boxHasUrl && state.boxTextLen < 10) {
    log('⚠️ Ô bình luận chưa nhận chữ — thử focus lại và nhập lại...');
    await focusCommentBox(commentBox);
    await page.keyboard.insertText(fullComment);
    await sleep(1200);
    state = await inspectCommentState();
  }
  if (!state.boxHasUrl && state.boxTextLen < 10) {
    const errShot = path.join(LOGS_DIR, `error_comment_row_${rowNum || Date.now()}.png`);
    fs.mkdirSync(path.dirname(errShot), { recursive: true });
    await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
    throw new Error(`Không nhập được nội dung vào ô bình luận (Lexical box vẫn trống) — đã lưu ảnh: ${errShot}`);
  }

  await sleep(800); // let Facebook attach link preview without swallowing Enter

  // Attempt 1: Enter
  await page.keyboard.press('Enter');
  await sleep(3000);
  state = await inspectCommentState();

  // Attempt 2: Click explicit Send / Comment button
  if (state.postedCount <= beforeState.postedCount && state.boxHasUrl) {
    const clickedLbl = await tryClickSendButton();
    if (clickedLbl) log(`Enter chưa gửi được — đã bấm nút "${clickedLbl}" để đăng bình luận...`);
    else await page.keyboard.press('Control+Enter').catch(() => {});
    await sleep(3200);
    state = await inspectCommentState();
  }

  // Attempt 3: Refocus + End + Enter + Send button
  if (state.postedCount <= beforeState.postedCount && state.boxHasUrl) {
    await focusCommentBox(commentBox);
    await page.keyboard.press('End').catch(() => {});
    await page.keyboard.press('Enter').catch(() => {});
    await sleep(1200);
    await tryClickSendButton();
    await sleep(3500);
    state = await inspectCommentState();
  }

  // Final verification wait (strictly require comment to actually appear outside textbox!)
  if (state.postedCount <= beforeState.postedCount) {
    const pollEnd = Date.now() + 7000;
    while (Date.now() < pollEnd) {
      await sleep(1200);
      state = await inspectCommentState();
      if (state.postedCount > beforeState.postedCount) break;
    }
  }

  if (state.postedCount > beforeState.postedCount) {
    log('✅ Đã xác nhận bình luận link Chap hiển thị thành công trên Reel.');
    return true;
  }

  const errShot = path.join(LOGS_DIR, `error_comment_row_${rowNum || Date.now()}.png`);
  fs.mkdirSync(path.dirname(errShot), { recursive: true });
  await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
  const reason = state.boxHasUrl
    ? 'vẫn kẹt trong ô nhập'
    : 'ô nhập đã xóa nhưng chưa thấy bình luận xuất hiện trên Reel';
  throw new Error(`Đã đăng Reel nhưng CHƯA xác nhận đăng được bình luận Chap (${reason}) — đã lưu ảnh: ${errShot}`);
}

function toReelsTabUrl(pageUrl) {
  try {
    const u = new URL(pageUrl);
    if (/profile\.php$/i.test(u.pathname)) {
      u.searchParams.set('sk', 'reels_tab');
      return u.toString();
    }
    u.pathname = u.pathname.replace(/\/+$/, '') + '/reels/';
    u.search = '';
    return u.toString();
  } catch {
    return pageUrl;
  }
}

function parseViewCount(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return null;
  const m = s.match(/^([\d.,]+)(K|M|B|N|TR|TỶ|TY)?$/i);
  if (!m) return null;
  let numStr = m[1];
  const suffix = (m[2] || '').toUpperCase();
  if (suffix) {
    // Decimal separator with suffix (e.g. "1.2K" or "1,2K")
    numStr = numStr.replace(/,/g, '.');
  } else {
    // Plain number (e.g. "1,234" or "1.234")
    if (/^\d{1,3}([.,]\d{3})+$/.test(numStr)) numStr = numStr.replace(/[.,]/g, '');
    else numStr = numStr.replace(/,/g, '');
  }
  const n = parseFloat(numStr);
  if (!Number.isFinite(n)) return null;
  if (suffix === 'K' || suffix === 'N') return Math.round(n * 1000);
  if (suffix === 'M' || suffix === 'TR') return Math.round(n * 1000000);
  if (suffix === 'B' || suffix === 'TY' || suffix === 'TỶ') return Math.round(n * 1000000000);
  return Math.round(n);
}

function formatCompactViews(n) {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

async function checkPagesStatus(context, firstPage, targetRows) {
  const reportFile = path.join(LOGS_DIR, 'page_check.json');
  const resultsByRow = new Map();
  const summary = { total: targetRows.length, checked: 0, admin: 0, viewOnly: 0, missing: 0, error: 0, hot: 0 };

  const writeReport = (finished = false) => {
    const results = targetRows
      .filter((r) => resultsByRow.has(r.rowNum))
      .map((r) => resultsByRow.get(r.rowNum));
    const payload = {
      profile: PROFILE_NAME || 'default',
      checkedAt: new Date().toISOString(),
      finished,
      summary,
      results,
    };
    fs.writeFileSync(reportFile, JSON.stringify(payload, null, 2), 'utf8');
  };

  // Speed up checks drastically: skip downloading images, videos, audio, and fonts!
  await context.route('**/*', (route) => {
    const rt = route.request().resourceType();
    if (rt === 'image' || rt === 'media' || rt === 'font') {
      return route.abort();
    }
    return route.continue();
  });

  writeReport(false);
  log(`Bắt đầu kiểm tra ẨN (headless, ${CHECK_CONCURRENCY} luồng song song) ${targetRows.length} Page + view các bài Reel gần đây...`);

  const queue = [...targetRows];
  const workerCount = Math.min(CHECK_CONCURRENCY, Math.max(1, queue.length));
  const pages = [firstPage];
  for (let i = 1; i < workerCount; i++) {
    pages.push(await context.newPage());
  }

  let blockedAbort = false;

  const runWorker = async (workerPage) => {
    while (queue.length > 0 && !blockedAbort) {
      const row = queue.shift();
      let status = 'error';
      let pageName = '';
      let note = '';
      let recentViews = [];
      let recentLabels = [];
      let maxViews = 0;
      let avgViews = 0;
      let totalViews = 0;
      let lastPostHoursAgo = null;
      let lastPostAt = null;

      if (!/^https?:\/\/(www\.)?facebook\.com\//i.test(row.pageUrl)) {
        status = 'missing';
        note = 'Link Page không hợp lệ';
        summary.missing++;
      } else {
        try {
          const reelsUrl = toReelsTabUrl(row.pageUrl);
          await workerPage.goto(reelsUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
          await sleep(2200);

          const url = workerPage.url();
          if (/facebook\.com\/(login|checkpoint|recover|two_step_verification)/i.test(url)) {
            blockedAbort = true;
            status = 'error';
            note = 'Phiên đăng nhập hết hạn hoặc bị checkpoint — hãy bấm "Đăng nhập FB" để xử lý.';
            summary.error++;
            log(`⚠️ ${note}`);
          } else {
            const unavailable = await workerPage.locator(
              'text=/This content isn\'t available right now|Nội dung này hiện không khả dụng|This page isn\'t available/i'
            ).first().isVisible().catch(() => false);

            if (unavailable) {
              status = 'missing';
              note = "This content isn't available right now";
              summary.missing++;
            } else {
              const extracted = await workerPage.evaluate(() => {
                const ignoreRe = /^(notifications|facebook|manage page|quản lý trang|thông báo|menu|more tools|công cụ khác|reels|thước phim|photos|ảnh|featured|nổi bật|posts|bài viết|details|chi tiết|intro|giới thiệu|about|friends|bạn bè|followers|người theo dõi|videos|video)$/i;
                let name = '';
                const headings = Array.from(document.querySelectorAll('h1, h2'));
                for (const h of headings) {
                  const t = (h.innerText || '').trim();
                  if (t && t.length <= 80 && !ignoreRe.test(t)) {
                    name = t;
                    break;
                  }
                }
                if (!name) {
                  const title = (document.title || '')
                    .replace(/^\(\d+\)\s*/, '')
                    .replace(/\s*\|\s*Facebook\s*$/i, '')
                    .trim();
                  if (title && title.length <= 80 && !ignoreRe.test(title)) name = title;
                }

                // Collect unique recent reel view counts from Reel tab links
                const links = Array.from(document.querySelectorAll('a[href*="/reel/"]'));
                const seen = new Set();
                const reels = [];
                for (const a of links) {
                  const href = (a.getAttribute('href') || '').split('?')[0];
                  if (!href || seen.has(href)) continue;
                  seen.add(href);
                  const txt = (a.innerText || '').replace(/\s+/g, ' ').trim();
                  if (txt) reels.push(txt);
                  if (reels.length >= 3) break;
                }
                return { name, reels };
              }).catch(() => ({ name: '', reels: [] }));

              pageName = extracted.name || '';
              for (const lbl of extracted.reels) {
                const v = parseViewCount(lbl);
                if (v !== null) {
                  recentViews.push(v);
                  recentLabels.push(lbl);
                }
              }
              if (recentViews.length > 0) {
                totalViews = recentViews.reduce((a, b) => a + b, 0);
                maxViews = Math.max(...recentViews);
                avgViews = Math.round(totalViews / recentViews.length);
              }
              if (maxViews >= 150) summary.hot++;

              const timeInfo = await extractLatestReelTime(workerPage);
              if (timeInfo) {
                lastPostHoursAgo = timeInfo.hoursAgo;
                lastPostAt = timeInfo.lastPostAt;
              }

              const canSwitch = await workerPage.getByRole('button', { name: /^(Switch Now|Switch|Chuyển ngay|Chuyển)$/i }).first().isVisible().catch(() => false);
              const canManage = await workerPage.locator(
                'text=/Manage Page|Quản lý trang|Professional dashboard|Business Dashboard|What\'s on your mind|Bạn đang nghĩ gì/i'
              ).first().isVisible().catch(() => false);

              if (canSwitch || canManage) {
                status = 'admin';
                note = canSwitch ? 'Có quyền quản lý (Switch Now)' : 'Đang quản lý / đăng được';
                summary.admin++;
              } else {
                status = 'view_only';
                note = 'Xem được nhưng không thấy quyền quản lý';
                summary.viewOnly++;
              }
            }
          }
        } catch (err) {
          status = 'error';
          note = err?.message || String(err);
          summary.error++;
        }
      }

      summary.checked++;
      resultsByRow.set(row.rowNum, {
        rowNum: row.rowNum,
        id: row.id,
        pageUrl: row.pageUrl,
        pageName,
        status,
        note,
        recentViews,
        recentLabels,
        maxViews,
        avgViews,
        totalViews,
        lastPostHoursAgo,
        lastPostAt,
      });

      const icon = status === 'admin' ? '✅ CÒN (QL)' : (status === 'view_only' ? '👀 CHỈ XEM' : (status === 'missing' ? '❌ KHÔNG CÒN' : '⚠️ LỖI'));
      const ageInfo = lastPostHoursAgo !== null ? ` | Bài cuối: ${formatHoursAgo(lastPostHoursAgo)}` : '';
      const viewInfo = recentViews.length > 0
        ? ` | Views: [${recentLabels.join(', ')}] (max ${formatCompactViews(maxViews)}, TB ${formatCompactViews(avgViews)})${maxViews >= 1000 ? ' 🔥' : (maxViews >= 150 ? ' ⚡' : '')}`
        : (status === 'admin' || status === 'view_only' ? ' | Chưa thấy Reel' : '');
      log(`Dòng ${String(row.rowNum).padStart(3)} | ${icon}${pageName ? ` | ${pageName}` : ''}${ageInfo}${viewInfo} | ${row.pageUrl}`);
      writeReport(false);
    }
  };

  await Promise.all(pages.map((p) => runWorker(p)));
  writeReport(true);
  log(`Hoàn tất kiểm tra ${summary.total} Page → ✅ QL được: ${summary.admin} | 🔥 Có reach (≥150 view): ${summary.hot} | 👀 Chỉ xem: ${summary.viewOnly} | ❌ Không còn: ${summary.missing} | ⚠️ Lỗi: ${summary.error}`);
  log(`Báo cáo đã lưu tại: ${reportFile}`);
}

async function extractLatestReelTime(page) {
  const res = await page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    const nowSec = Math.floor(Date.now() / 1000);
    const minValid = nowSec - 86400 * 365 * 5;
    const maxValid = nowSec + 300;
    const matches = html.match(/"creation_time":(\d{10})/g) || [];
    let latestTs = 0;
    for (const m of matches) {
      const ts = Number(m.split(':')[1]);
      if (Number.isFinite(ts) && ts >= minValid && ts <= maxValid && ts > latestTs) {
        latestTs = ts;
      }
    }
    return { nowSec, latestTs };
  }).catch(() => ({ nowSec: Math.floor(Date.now() / 1000), latestTs: 0 }));

  if (!res.latestTs) return null;
  const hoursAgo = Math.max(0, (res.nowSec - res.latestTs) / 3600);
  return {
    latestTs: res.latestTs,
    lastPostAt: new Date(res.latestTs * 1000).toISOString(),
    hoursAgo: Number(hoursAgo.toFixed(2)),
  };
}

function formatHoursAgo(hours) {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return 'Chưa có bài';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} phút trước`;
  if (hours < 48) return `${hours.toFixed(1).replace(/\.0$/, '')} giờ trước`;
  return `${Math.round(hours / 24)} ngày trước`;
}

async function checkRecentPostCooldown(page, pageUrl, minHours) {
  const reelsUrl = toReelsTabUrl(pageUrl);
  if (minHours && minHours > 0) {
    log(`Kiểm tra thời gian bài Reel gần nhất (yêu cầu cách ≥ ${minHours} giờ)...`);
  }
  await page.goto(reelsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2500);
  const existingIds = await collectVisibleReelIds(page);
  if (minHours && minHours > 0) {
    const info = await extractLatestReelTime(page);
    if (!info) {
      log('Chưa thấy bài Reel nào trước đó → đủ điều kiện đăng.');
    } else if (info.hoursAgo < minHours) {
      throw new SkipRowError(
        `Page vừa đăng Reel ${formatHoursAgo(info.hoursAgo)} (chưa đủ ${minHours} giờ cách nhau)`
      );
    } else {
      log(`✅ Bài Reel gần nhất cách đây ${formatHoursAgo(info.hoursAgo)} (≥ ${minHours} giờ) → tiếp tục đăng.`);
    }
  }
  // Return to main Page URL to open Create post cleanly
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2500);
  return new Set(existingIds);
}

async function processRow(page, row) {
  log(`\n========== DÒNG ${row.rowNum} (ID: ${row.id || '-'}) ==========`);
  if (!/^https?:\/\/(www\.)?facebook\.com\//i.test(row.pageUrl)) {
    throw new SkipRowError(`URL Page không hợp lệ: "${row.pageUrl}"`);
  }
  if (!row.linkFile || !fs.existsSync(row.linkFile)) {
    throw new SkipRowError(`Không tìm thấy file video trên máy: "${row.linkFile}"`);
  }

  log(`Mở Page: ${row.pageUrl}`);
  await page.goto(row.pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(3500);
  await waitForUserIfBlocked(page);

  const unavailable = await page.locator(
    'text=/This content isn\'t available right now|Nội dung này hiện không khả dụng|This page isn\'t available/i'
  ).first().isVisible().catch(() => false);
  if (unavailable) {
    throw new SkipRowError(`Page không khả dụng ("This content isn't available right now"): ${row.pageUrl}`);
  }

  // Always snapshot existing Reel IDs on this Page BEFORE posting to prevent ever commenting on an old Reel!
  const existingReelIds = await checkRecentPostCooldown(page, row.pageUrl, MIN_HOURS_BETWEEN_POSTS);
  if (existingReelIds.size > 0) {
    log(`Đã chụp mốc ${existingReelIds.size} Reel cũ trên Page để tránh bình luận nhầm.`);
  }

  await switchIntoPageIfNeeded(page);
  await throwIfIdentityConfirmRequired(page);

  const seenNotifs = new Set(await getReadyReelNotificationKeys(page));
  const composer = await openCreatePostAndAttachVideo(page, row.linkFile);
  await throwIfIdentityConfirmRequired(page);
  await pasteCaption(page, composer, row.content);
  await submitReelPost(page, composer);

  const opened = await waitAndOpenReadyReel(page, NOTIF_TIMEOUT_SEC, seenNotifs, {
    pageUrl: row.pageUrl,
    existingReelIds,
    caption: row.content,
  });
  if (!opened) {
    throw new Error(`Hết ${NOTIF_TIMEOUT_SEC}s vẫn chưa xác nhận được Reel mới ("Your reel is ready to view" hoặc trên /reels/).`);
  }

  await commentChapLink(page, row.chapUrl, row.rowNum);
}

async function main() {
  const proxyCfg = parseProxyConfig(RAW_PROXY);
  const launchOpts = {
    channel: 'chrome',
    headless: false,
    viewport: null,
    // Keep user-installed extensions (Chrome Web Store or Load unpacked) enabled!
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--start-maximized'],
    ...(proxyCfg ? { proxy: proxyCfg } : {}),
  };

  if (LOGIN_ONLY) {
    log(`Mở Chrome profile riêng (${PROFILE_NAME || 'mặc định'}) để đăng nhập Facebook: ${PROFILE_DIR}`);
    log(`Proxy: ${formatProxyMasked(proxyCfg)}`);
    const context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded' });
    await askEnter(`Hãy đăng nhập Facebook cho "${PROFILE_NAME || 'via 1'}" trong cửa sổ Chrome, sau đó nhấn Enter để lưu phiên và thoát... `);
    await context.close();
    log('Đã lưu phiên đăng nhập.');
    return;
  }

  if (EXTENSIONS_ONLY) {
    const extUrls = Array.isArray(baseConfig.extensionUrls)
      ? baseConfig.extensionUrls.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u))
      : [];
    const localExtPath = String(baseConfig.localExtensionPath || '').trim();
    log(`Mở Chrome profile "${PROFILE_NAME || 'mặc định'}" để cài/quản lý tiện ích mở rộng...`);
    log(`Proxy: ${formatProxyMasked(proxyCfg)}`);
    const context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
    const firstPage = context.pages()[0] || await context.newPage();
    await firstPage.goto('chrome://extensions', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sleep(1200);

    // Automatically turn ON Developer mode so "Load unpacked" is immediately visible!
    const devState = await firstPage.evaluate(() => {
      const mgr = document.querySelector('extensions-manager');
      const tb = mgr?.shadowRoot?.querySelector('extensions-toolbar');
      const tog = tb?.shadowRoot?.querySelector('#devMode');
      if (tog && !tog.checked) {
        tog.click();
        return 'TURNED_ON';
      }
      return tog ? 'ALREADY_ON' : 'NOT_FOUND';
    }).catch(() => 'ERR');
    if (devState === 'TURNED_ON' || devState === 'ALREADY_ON') {
      log('Đã bật sẵn Developer mode (Chế độ nhà phát triển) → nút "Load unpacked" đã hiện trên màn hình.');
    }

    if (localExtPath) {
      log(`Thư mục tiện ích trên máy (đã chép sẵn vào clipboard): ${localExtPath}`);
      log('👉 Chỉ cần bấm "Load unpacked" → dán (Ctrl+V) → Enter → Select Folder.');
    }

    for (const u of extUrls) {
      const tab = await context.newPage();
      await tab.goto(u, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
    await askEnter(
      `Hãy hoàn tất cài tiện ích trong Chrome của "${PROFILE_NAME || 'via 1'}", xong nhấn Enter để lưu và đóng... `
    );
    await context.close().catch(() => {});
    log('Đã đóng cửa sổ tiện ích và lưu vào profile.');
    return;
  }

  const allRows = await loadSheetRows(SHEET_SOURCE);
  const state = loadState();

  const targetRows = allRows.filter((r) => r.rowNum >= START_ROW && r.rowNum <= END_ROW);
  log(`Tổng dòng dữ liệu đọc được (từ dòng 3 trở đi): ${allRows.length}`);
  log(`Dòng trong phạm vi xử lý (${START_ROW} → ${END_ROW === Infinity ? 'hết' : END_ROW}): ${targetRows.length}`);

  if (DRY_RUN) {
    let missingFiles = 0;
    for (const r of targetRows) {
      const done = state.rows[String(r.rowNum)]?.status === 'done';
      const exists = r.linkFile ? fs.existsSync(r.linkFile) : false;
      if (!exists) missingFiles++;
      console.log(
        `  Dòng ${String(r.rowNum).padStart(3)} | ${done ? 'ĐÃ XONG' : 'CHỜ    '} | file:${exists ? 'OK  ' : 'THIẾU'} | page:${r.pageUrl ? 'OK' : 'THIẾU'} | caption:${r.content.length} ký tự | chap:${r.chapUrl ? 'OK' : 'THIẾU'}`
      );
    }
    log(`Kiểm tra xong (dry-run). Số file video thiếu: ${missingFiles}`);
    return;
  }

  if (INITIAL_DELAY_SEC > 0) {
    log(`Chờ khởi động lệch giờ ${INITIAL_DELAY_SEC}s để tránh nghẽn mạng/CPU...`);
    await sleep(INITIAL_DELAY_SEC * 1000);
  }

  if (CHECK_PAGES) {
    log(`Chế độ Check Page chạy ẨN (headless) — không mở cửa sổ Chrome.`);
    log(`Proxy: ${formatProxyMasked(proxyCfg)}`);
    const context = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...launchOpts,
      headless: true,
    });
    const page = context.pages()[0] || await context.newPage();
    try {
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(1500);
      const block = await checkForBlockOrLogin(page);
      if (block) {
        log(`⚠️ KHÔNG THỂ CHECK ẨN: ${block}`);
        return;
      }
      await checkPagesStatus(context, page, targetRows);
    } finally {
      await context.close().catch(() => {});
    }
    return;
  }

  log(`Đang mở Chrome profile: ${PROFILE_DIR}`);
  log(`Proxy: ${formatProxyMasked(proxyCfg)}`);
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    ...launchOpts,
    headless: HEADLESS,
  });
  const page = context.pages()[0] || await context.newPage();

  // Initial login check
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(2500);
  await waitForUserIfBlocked(page);
  log(`Đã kiểm tra phiên Facebook xong — bắt đầu mở Page đích (${targetRows.length} dòng)...`);

  let processedCount = 0;
  let skippedCount = 0;
  let consecutiveErrors = 0;
  try {
    for (const row of targetRows) {
      const key = String(row.rowNum);
      const prevStatus = state.rows[key]?.status;
      if (prevStatus === 'done') {
        log(`Bỏ qua dòng ${row.rowNum} (đã hoàn tất trước đó).`);
        continue;
      }
      if (prevStatus === 'skipped' && !RETRY_SKIPPED) {
        log(`Bỏ qua dòng ${row.rowNum} (đã đánh dấu bỏ qua trước đó; dùng --retry-skipped để thử lại).`);
        continue;
      }
      if (processedCount >= LIMIT) {
        log(`Đã đạt giới hạn --limit ${LIMIT}, dừng lại.`);
        break;
      }

      try {
        await processRow(page, row);
        state.rows[key] = {
          status: 'done',
          id: row.id,
          pageUrl: row.pageUrl,
          finishedAt: new Date().toISOString(),
        };
        saveState(state);
        processedCount++;
        consecutiveErrors = 0;
        log(`✅ Hoàn tất dòng ${row.rowNum} (${processedCount}${LIMIT === Infinity ? '' : `/${LIMIT}`}).`);

        const hasMore = processedCount < LIMIT && targetRows.some((r) => {
          if (r.rowNum <= row.rowNum) return false;
          const st = state.rows[String(r.rowNum)]?.status;
          return st !== 'done' && (RETRY_SKIPPED || st !== 'skipped');
        });
        if (hasMore && DELAY_SEC > 0) {
          log(`Nghỉ ${DELAY_SEC}s trước khi đăng bài tiếp theo...`);
          await sleep(DELAY_SEC * 1000);
        }
      } catch (err) {
        const msg = err?.message || String(err);
        const isSkip = err?.name === 'SkipRowError';
        if (isSkip && SKIP_UNAVAILABLE) {
          skippedCount++;
          consecutiveErrors = 0;
          log(`⏭️ Bỏ qua dòng ${row.rowNum}: ${msg}`);
          state.rows[key] = {
            status: 'skipped',
            id: row.id,
            pageUrl: row.pageUrl,
            reason: msg,
            skippedAt: new Date().toISOString(),
          };
          saveState(state);
          await sleep(2000);
          continue;
        }

        log(`❌ Lỗi tại dòng ${row.rowNum}: ${msg}`);
        const shotPath = path.join(LOGS_DIR, `error_row_${row.rowNum}_${Date.now()}.png`);
        await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {});
        log(`Đã chụp màn hình lỗi: ${shotPath}`);

        state.rows[key] = {
          status: CONTINUE_ON_ERROR ? 'skipped' : 'error',
          id: row.id,
          pageUrl: row.pageUrl,
          error: msg,
          screenshot: shotPath,
          failedAt: new Date().toISOString(),
        };
        saveState(state);

        const isBrowserClosed = /Target page, context or browser has been closed|Browser has been closed|Execution context was destroyed/i.test(msg);
        if (isBrowserClosed) {
          log('⚠️ Trình duyệt Chrome đã bị đóng thủ công — dừng batch.');
          break;
        }

        consecutiveErrors++;
        if (CONTINUE_ON_ERROR && consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
          skippedCount++;
          log(`⏭️ Tự bỏ qua dòng lỗi ${row.rowNum} (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS} lỗi liên tiếp) và chuyển sang dòng kế tiếp để không văng Chrome...`);
          await sleep(3000);
          continue;
        }

        if (CONTINUE_ON_ERROR && consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          log(`🛑 Đã gặp ${consecutiveErrors} lỗi liên tiếp — dừng an toàn để bạn kiểm tra (tránh bỏ qua hàng loạt).`);
          break;
        }

        // Stop on unexpected error so user can verify before continuing
        log('Dừng an toàn để bạn kiểm tra dòng lỗi.');
        break;
      }
    }
  } finally {
    await context.close().catch(() => {});
  }

  log(`Kết thúc. Đã hoàn tất: ${processedCount} | Đã bỏ qua: ${skippedCount}`);
}

main().catch((err) => {
  console.error('Lỗi nghiêm trọng:', err?.message || err);
  process.exit(1);
});
