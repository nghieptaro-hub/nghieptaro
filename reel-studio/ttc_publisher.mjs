import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { unwrapRedirectUrl } from './downloader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TTC_PROFILE_DIR = path.join(__dirname, 'ttc-profile');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function findChromeExe() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

export function getTtcStatus() {
  const exists = fs.existsSync(path.join(TTC_PROFILE_DIR, 'Default'));
  return { profileDir: TTC_PROFILE_DIR, hasProfile: exists };
}

function normalizeBase(portalUrl) {
  const raw = String(portalUrl || 'https://cms.ttcnetwork.site').trim();
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.origin;
  } catch {
    return 'https://cms.ttcnetwork.site';
  }
}

// Run 1 story at a time on TTC Studio by default so its chapters (up to 20) ALWAYS stay
// together on page 1 of TTC's 20-row All Articles & Series tables (never evicted to page 2
// by concurrent stories creating 10+20+10=40 rows!).
// Downloads (4x), scraping (8x), and GPU renders (6x) stay 100% parallel in the background!
const TTC_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.TTC_CONCURRENCY || 1)));
let _ttcRunning = 0;
let _ttcExclusiveActive = false;
let _ttcPending = 0;
const _ttcWaiters = [];
const _claimedArticleIds = new Set();

// Tiny fast mutex ONLY for claiming Draft checkboxes on All Articles (prevents 2 tabs claiming the same row ID)
let _draftClaimChain = Promise.resolve();
async function withDraftClaimLock(fn) {
  let release;
  const prev = _draftClaimChain;
  _draftClaimChain = new Promise((res) => { release = res; });
  await prev;
  try { return await fn(); } finally { release(); }
}

export function getTtcQueueStatus() {
  return {
    active: _ttcRunning > 0 || _ttcExclusiveActive,
    running: _ttcRunning,
    concurrency: TTC_CONCURRENCY,
    queued: Math.max(0, _ttcPending - _ttcRunning),
    total: _ttcPending,
  };
}

function pumpTtcQueue() {
  while (_ttcWaiters.length > 0) {
    const next = _ttcWaiters[0];
    if (next.exclusive) {
      if (_ttcRunning > 0 || _ttcExclusiveActive) return;
      _ttcWaiters.shift();
      _ttcExclusiveActive = true;
      next.start();
      return;
    }
    if (_ttcExclusiveActive || _ttcRunning >= TTC_CONCURRENCY) return;
    _ttcWaiters.shift();
    _ttcRunning++;
    next.start();
  }
}

export function cancelPendingTtcTasks(reason = 'Đã hủy job bởi người dùng.') {
  const dropped = _ttcWaiters.splice(0, _ttcWaiters.length);
  _ttcPending = Math.max(0, _ttcPending - dropped.length);
  for (const w of dropped) {
    try { w.reject(new Error(reason)); } catch {}
  }
  closeSharedTtcContext().catch(() => {});
  return dropped.length;
}

export async function enqueueTtcTask(fn, onLog = () => {}, { exclusive = false } = {}) {
  _ttcPending++;
  const waitingAhead = _ttcPending - Math.min(TTC_CONCURRENCY, _ttcPending);
  if (exclusive && (_ttcRunning > 0 || _ttcExclusiveActive)) {
    onLog(`⏳ Đang chờ các tab TTC hiện tại xong để chuyển/đăng nhập tài khoản...`);
  } else if (!exclusive && _ttcRunning >= TTC_CONCURRENCY) {
    onLog(`⏳ Đang xếp hàng TTC Studio (${_ttcRunning}/${TTC_CONCURRENCY} luồng đang chạy, chờ ${waitingAhead} bài)...`);
  }
  try {
    await new Promise((resolve, reject) => {
      _ttcWaiters.push({ exclusive, start: resolve, reject });
      pumpTtcQueue();
    });
  } catch (err) {
    throw err;
  }
  try {
    return await fn();
  } finally {
    if (exclusive) _ttcExclusiveActive = false;
    else _ttcRunning = Math.max(0, _ttcRunning - 1);
    _ttcPending = Math.max(0, _ttcPending - 1);
    pumpTtcQueue();
  }
}

// Warm reusable headless Chrome context so consecutive TTC publishes skip 5–8s startup each time!
// _sharedTtcLaunchPromise serializes concurrent launches so 3 parallel tabs NEVER collide on ttc-profile lock (exitCode=21)!
let _sharedTtcCtx = null;
let _sharedTtcLaunchPromise = null;
let _sharedTtcIdleTimer = null;

function clearSharedIdleTimer() {
  if (_sharedTtcIdleTimer) {
    clearTimeout(_sharedTtcIdleTimer);
    _sharedTtcIdleTimer = null;
  }
}

export async function closeSharedTtcContext() {
  clearSharedIdleTimer();
  const c = _sharedTtcCtx;
  _sharedTtcCtx = null;
  _sharedTtcLaunchPromise = null;
  if (c) {
    await c.close().catch(() => {});
  }
}

function scheduleSharedIdleClose() {
  clearSharedIdleTimer();
  if (_ttcPending > 0 || _ttcRunning > 0 || _ttcExclusiveActive) return; // keep Chrome warm while queue has work!
  _sharedTtcIdleTimer = setTimeout(() => {
    if (_ttcRunning === 0 && !_ttcExclusiveActive && _ttcPending === 0) {
      closeSharedTtcContext().catch(() => {});
    }
  }, 90000);
}

async function getOrLaunchSharedTtcContext(headless = true) {
  clearSharedIdleTimer();
  if (_sharedTtcCtx) {
    try {
      // Probe if context is still alive
      _sharedTtcCtx.pages();
      return _sharedTtcCtx;
    } catch {
      _sharedTtcCtx = null;
    }
  }
  if (_sharedTtcLaunchPromise) {
    return _sharedTtcLaunchPromise;
  }
  _sharedTtcLaunchPromise = (async () => {
    fs.mkdirSync(TTC_PROFILE_DIR, { recursive: true });
    const exe = findChromeExe();
    const ctx = await chromium.launchPersistentContext(TTC_PROFILE_DIR, {
      executablePath: exe,
      headless,
      viewport: { width: 1366, height: 860 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    ctx.on('close', () => {
      if (_sharedTtcCtx === ctx) _sharedTtcCtx = null;
    });
    _sharedTtcCtx = ctx;
    return ctx;
  })();
  try {
    return await _sharedTtcLaunchPromise;
  } finally {
    _sharedTtcLaunchPromise = null;
  }
}

export async function openTtcLogin({
  portalUrl = 'https://cms.ttcnetwork.site',
  onLog = () => {},
  onAuthChange = () => {},
} = {}) {
  if (_ttcRunning > 0 || _ttcExclusiveActive || _ttcPending > 0) {
    throw new Error('TTC Studio đang chạy đăng bài tự động — vui lòng chờ hoàn tất rồi mới mở cửa sổ đăng nhập.');
  }
  // Close warm hidden context first so Chrome profile lock is released cleanly!
  await closeSharedTtcContext();
  fs.mkdirSync(TTC_PROFILE_DIR, { recursive: true });
  const base = normalizeBase(portalUrl);
  const exe = findChromeExe();
  onLog(`Mở trình duyệt đăng nhập TTC Studio tại ${base}/partner/yield ...`);
  const ctx = await chromium.launchPersistentContext(TTC_PROFILE_DIR, {
    executablePath: exe,
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--no-first-run', '--no-default-browser-check'],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(`${base}/partner/yield`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  onLog('Hãy đăng nhập TTC Studio trên cửa sổ Chrome vừa mở — đăng nhập xong tool sẽ TỰ đóng trình duyệt & cập nhật trạng thái!');

  let closed = false;
  let notified = false;
  const finish = (payload) => {
    if (notified) return;
    notified = true;
    try { onAuthChange(payload); } catch {}
  };
  ctx.on('close', () => {
    closed = true;
    finish({ target: 'ttc', loggedIn: getTtcStatus().hasProfile, closedByUser: true });
  });

  // Watch asynchronously until user finishes logging into TTC Studio (/partner/yield with no password input)
  (async () => {
    const startedAt = Date.now();
    const maxWaitMs = 5 * 60 * 1000;
    await new Promise((r) => setTimeout(r, 2000));
    while (!closed && Date.now() - startedAt < maxWaitMs) {
      try {
        const curPages = ctx.pages();
        const active = curPages.find((pg) => pg.url().startsWith(base)) || curPages[0];
        if (active && !active.isClosed()) {
          const u = active.url() || '';
          if (u.startsWith(base) && /\/partner\b/i.test(u) && !/\/(login|signin|sign-in)/i.test(u)) {
            const check = await active.evaluate(() => {
              const hasPass = Boolean(document.querySelector('input[type="password"]'));
              const txt = document.body?.innerText || '';
              const hasAuthedUi = Boolean(
                document.querySelector('select[name="domain"], a[href*="/partner/yield/import"], button[data-yield-import-submit]')
                || /All Articles|Import Articles|Sign out|TTC Studio/i.test(txt)
              );
              return !hasPass && hasAuthedUi;
            }).catch(() => false);
            if (check) {
              onLog('✅ Đã phát hiện đăng nhập TTC Studio thành công — đang lưu phiên & tự đóng trình duyệt...');
              await new Promise((r) => setTimeout(r, 1500));
              closed = true;
              await ctx.close().catch(() => {});
              finish({ target: 'ttc', loggedIn: true, autoClosed: true });
              return;
            }
          }
        }
      } catch {
        if (closed) return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();

  return { ctx, page };
}

/**
 * Collect Chapter 1, 2, ... URLs from a story landing page.
 * Note: for treeiq.biz URLs, TTC Studio discovers chapters natively via "1. Find all chapters".
 */
export async function discoverChapterUrlsForTtc({
  startUrl,
  maxChapters = 2,
  onLog = () => {},
}) {
  const cleanStart = unwrapRedirectUrl(startUrl);
  if (!/^https?:\/\//i.test(cleanStart)) throw new Error('Link truyện nguồn không hợp lệ.');
  if (/treeiq\.biz/i.test(cleanStart)) {
    onLog('Phát hiện link TreeIQ — TTC Studio sẽ tự quét đủ các chương bằng "1. Find all chapters".');
    return [cleanStart];
  }
  const limit = Math.max(1, Math.min(20, Number(maxChapters) || 20));
  const urls = [cleanStart];
  const seen = new Set([cleanStart.split('#')[0]]);

  let origin = '';
  try { origin = new URL(cleanStart).origin; } catch { return urls; }

  const fetchHtml = async (u) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(u, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
      });
      if (!r.ok) return { html: '', finalUrl: u };
      return { html: await r.text(), finalUrl: r.url || u };
    } catch {
      return { html: '', finalUrl: u };
    } finally {
      clearTimeout(timer);
    }
  };

  let curUrl = cleanStart;
  let step = 0;
  while (urls.length < limit && step < limit) {
    step++;
    const { html, finalUrl } = await fetchHtml(curUrl);
    if (!html) break;

    let nextUrl = '';
    const relNext = html.match(/<link[^>]+rel=["']next["'][^>]+href=["']([^"']+)["']/i)
      || html.match(/<a[^>]+rel=["']next["'][^>]+href=["']([^"']+)["']/i);
    if (relNext) {
      try { nextUrl = new URL(relNext[1].replace(/&amp;/g, '&'), finalUrl).href; } catch {}
    }
    if (!nextUrl) {
      const aRe = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = aRe.exec(html)) !== null) {
        const txt = m[2]
          .replace(/<[^>]+>/g, ' ')
          .replace(/&rarr;|&#8594;|&rsaquo;|&#8250;|&raquo;|&#187;|&gt;|[→➡➔➜▸▶›»<>]+/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        const isNextLbl = (
          /^(next|next chapter|next part|next episode|next page|continue reading|read next|chương sau|chương tiếp|phần sau|phần tiếp|tiếp theo)$/.test(txt)
          || /^next\s*[:\-–—]\s*(chapter|part|episode|ch\.?|chương|phần|\d+)\b/.test(txt)
          || /^next\s+(chapter|part|episode|chương|phần)\s*\d*\b/.test(txt)
          || /^continue\s+to\s+(part|chapter|episode|chương|phần)\b/.test(txt)
        );
        if (isNextLbl) {
          try {
            const cand = new URL(m[1].replace(/&amp;/g, '&'), finalUrl).href;
            if (cand.startsWith(origin) && !/\/(tag|category|author|terms|privacy|contact)\//i.test(cand) && !seen.has(cand.split('#')[0])) {
              nextUrl = cand;
              break;
            }
          } catch {}
        }
      }
    }

    if (nextUrl && !seen.has(nextUrl.split('#')[0])) {
      seen.add(nextUrl.split('#')[0]);
      urls.push(nextUrl);
      curUrl = nextUrl;
      continue;
    }

    if (step === 1) {
      const aRe = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = aRe.exec(html)) !== null && urls.length < limit) {
        const rawHref = m[1].replace(/&amp;/g, '&').trim();
        const label = m[2].replace(/<[^>]+>/g, '').trim();
        if (!rawHref || /^(javascript:|mailto:|tel:)/i.test(rawHref)) continue;
        let abs = '';
        try { abs = new URL(rawHref, finalUrl).href; } catch { continue; }
        if (!abs.startsWith(origin)) continue;
        const norm = abs.split('#')[0];
        if (seen.has(norm)) continue;
        if (/\b(chapter|chuong|chương|part|phần)\s*\d+\b/i.test(label) || /(chapter|chuong|part)[-_/\s]*\d+/i.test(abs)) {
          seen.add(norm);
          urls.push(abs);
        }
      }
    }
    break;
  }

  onLog(`Tìm được ${urls.length} link chương để nạp vào TTC Studio.`);
  return urls;
}

/**
 * Full TTC Studio automation using exact verified selectors from cms.ttcnetwork.site:
 * - TreeIQ links (*.treeiq.biz): uses input#yield-treeiq-url -> "1. Find all chapters" -> "2. Import selected chapters as separate Drafts"
 * - Normal links: uses textarea[name="source_urls"] -> "Import URLs as Drafts"
 * - All Articles: "Select visible drafts" -> "Publish selected (N)"
 * - Chapter Links (/partner/yield/series): tick input[name="articles"] -> input[name="series_title"] -> "Preview chapter links"
 *   -> grab exact Chapter 1 URL from preview table -> click "Apply navigation"
 */
/**
 * Fill and submit the TTC Studio /login form using locally saved credentials.
 * Never logs or echoes email/password. Stops cleanly if CAPTCHA or 2FA is detected.
 */
async function tryAutoLoginWithCredentials(page, { base, email, password, onLog = () => {} }) {
  const cleanEmail = String(email || '').trim();
  const cleanPass = String(password || '');
  if (!cleanEmail || !cleanPass) {
    return { ok: false, reason: 'Chưa lưu Email và Mật khẩu CMS trong tab Cài đặt.' };
  }
  const cur = page.url() || '';
  if (!/\/login|\/signin|\/sign-in/i.test(cur)) {
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  const pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  const hasCaptcha = await page.evaluate(() => Boolean(
    document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .cf-challenge, .g-recaptcha, .h-captcha')
  )).catch(() => false);
  if (hasCaptcha || /verify you are human|two-factor|verification code|enter otp|mã xác minh/i.test(pageText)) {
    return { ok: false, reason: 'Trang đăng nhập yêu cầu CAPTCHA/2FA — vui lòng dùng nút "Đăng nhập TTC Studio (1 lần)" thủ công.' };
  }
  const emailInp = page.locator('input[type="email"], input[name="email"], input[autocomplete="username"]').first();
  const passInp = page.locator('input[type="password"], input[name="password"]').first();
  if (!(await emailInp.isVisible().catch(() => false)) || !(await passInp.isVisible().catch(() => false))) {
    // Already logged in?
    if (!/\/login|\/signin|\/sign-in/i.test(page.url() || '')) {
      return { ok: true };
    }
    return { ok: false, reason: 'Không tìm thấy ô Email/Mật khẩu trên trang đăng nhập TTC Studio.' };
  }

  onLog('🔑 Phiên TTC Studio hết hạn — đang tự động đăng nhập lại bằng Email/Mật khẩu đã lưu...');
  await emailInp.fill(cleanEmail);
  await passInp.fill(cleanPass);
  const submitBtn = page.locator('button[type="submit"], input[type="submit"]').first();
  await submitBtn.click({ noWaitAfter: true, timeout: 20000 });

  const waitStart = Date.now();
  while (Date.now() - waitStart < 20000) {
    const uNow = page.url() || '';
    const stillHasPass = await page.locator('input[type="password"]').count().catch(() => 0);
    if (uNow.startsWith(base) && !/\/login|\/signin|\/sign-in/i.test(uNow) && stillHasPass === 0) {
      onLog('✅ Đã tự động đăng nhập lại TTC Studio thành công!');
      return { ok: true };
    }
    const errBanner = await page.evaluate(() => {
      const el = document.querySelector('.error, .alert, .alert-danger, [role="alert"], .yield-warning');
      return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
    }).catch(() => '');
    if (errBanner && /invalid|incorrect|wrong|failed|không đúng|sai/i.test(errBanner)) {
      return { ok: false, reason: `TTC Studio từ chối đăng nhập: ${errBanner.slice(0, 140)}` };
    }
    await page.waitForTimeout(700);
  }
  const finalErr = await page.evaluate(() => {
    const el = document.querySelector('.error, .alert, .alert-danger, [role="alert"], .yield-warning');
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }).catch(() => '');
  return {
    ok: false,
    reason: finalErr
      ? `Đăng nhập tự động thất bại: ${finalErr.slice(0, 140)}`
      : 'Đăng nhập tự động không chuyển trang khỏi /login — hãy kiểm tra lại Email/Mật khẩu CMS.',
  };
}

async function extractTtcSitesFromPage(page) {
  const raw = await page.evaluate(() => {
    const sel = document.querySelector('select[name="domain"]') || document.querySelector('select#domain');
    if (!sel) return [];
    return [...sel.querySelectorAll('option')].map((o) => ({
      value: String(o.value || '').trim(),
      label: String(o.textContent || '').replace(/\s+/g, ' ').trim(),
    }));
  }).catch(() => []);

  const out = [];
  const seen = new Set();
  const hostRe = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i;
  for (const item of raw) {
    const id = item.value;
    if (!id || /^(all|none|\*)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = item.label || id;
    let domain = '';
    const mLabel = label.match(hostRe);
    if (mLabel) {
      domain = mLabel[1].toLowerCase();
    } else if (hostRe.test(id)) {
      domain = id.toLowerCase();
    }
    out.push({ id, label, domain });
  }
  return out;
}

function makeTtcSessionKey(base, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return '';
  return crypto.createHash('sha256').update(`${normalizeBase(base)}|${cleanEmail}`).digest('hex').slice(0, 24);
}

async function clearTtcSessionOnContext(ctx, page, base) {
  try {
    await page.goto(`${base}/logout`, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
  } catch {}
  try {
    // Also try POST sign-out / clear browser cookies & storage for the CMS origin
    await ctx.clearCookies();
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await page.evaluate(() => {
      try { localStorage.clear(); } catch {}
      try { sessionStorage.clear(); } catch {}
    }).catch(() => {});
    await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
  } catch {}
}

export async function fetchTtcWebsites({
  portalUrl = 'https://cms.ttcnetwork.site',
  email = '',
  password = '',
  expectedSessionKey = '',
  forceRelogin = false,
  onLog = () => {},
} = {}) {
  const base = normalizeBase(portalUrl);
  const desiredKey = makeTtcSessionKey(base, email);
  return enqueueTtcTask(async () => {
    let page = null;
    try {
      const ctx = await getOrLaunchSharedTtcContext(true);
      page = await ctx.newPage();
      page.setDefaultTimeout(25000);

      const sessionMismatch = Boolean(email && password && (forceRelogin || !expectedSessionKey || (desiredKey && desiredKey !== expectedSessionKey)));
      if (sessionMismatch) {
        onLog('🔄 Phát hiện đổi tài khoản CMS (hoặc chưa đồng bộ phiên) — đang đăng xuất phiên cũ để đăng nhập tài khoản mới...');
        await clearTtcSessionOnContext(ctx, page, base);
        const loginRes = await tryAutoLoginWithCredentials(page, { base, email, password, onLog });
        if (!loginRes.ok) throw new Error(loginRes.reason);
      }

      await page.goto(`${base}/partner/yield/import`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForSelector('select[name="domain"], input[type="password"]', { timeout: 12000 }).catch(() => {});

      const needLogin = /\/login|\/signin|\/sign-in/i.test(page.url() || '')
        || (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;
      if (needLogin) {
        if (email && password) {
          const loginRes = await tryAutoLoginWithCredentials(page, { base, email, password, onLog });
          if (!loginRes.ok) throw new Error(loginRes.reason);
          await page.goto(`${base}/partner/yield/import`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await page.waitForSelector('select[name="domain"], input[type="password"]', { timeout: 12000 }).catch(() => {});
        } else {
          throw new Error('Chưa đăng nhập TTC Studio — hãy nhập Email/Mật khẩu rồi bấm "Lưu & Tải danh sách Website"!');
        }
      }

      let sites = await extractTtcSitesFromPage(page);
      if (sites.length === 0) {
        await page.goto(`${base}/partner/yield`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await page.waitForSelector('select[name="domain"]', { timeout: 10000 }).catch(() => {});
        sites = await extractTtcSitesFromPage(page);
      }
      if (sites.length === 0) {
        throw new Error('Không đọc được danh sách Website từ TTC Studio (có thể phiên hết hạn hoặc tài khoản chưa được gán site nào).');
      }
      onLog(`✅ Đã đọc ${sites.length} Website từ TTC Studio.`);
      return { ok: true, sites, portalUrl: base, sessionKey: desiredKey || expectedSessionKey };
    } finally {
      if (page && !page.isClosed()) await page.close().catch(() => {});
      scheduleSharedIdleClose();
    }
  }, onLog, { exclusive: true });
}

export async function autoLoginTtcStudio({
  portalUrl = 'https://cms.ttcnetwork.site',
  email = '',
  password = '',
  expectedSessionKey = '',
  forceRelogin = false,
  onLog = () => {},
} = {}) {
  const base = normalizeBase(portalUrl);
  const desiredKey = makeTtcSessionKey(base, email);
  return enqueueTtcTask(async () => {
    let page = null;
    try {
      const ctx = await getOrLaunchSharedTtcContext(true);
      page = await ctx.newPage();
      page.setDefaultTimeout(25000);

      const sessionMismatch = Boolean(email && password && (forceRelogin || !expectedSessionKey || (desiredKey && desiredKey !== expectedSessionKey)));
      let alreadyLoggedIn = false;
      if (sessionMismatch) {
        onLog('🔄 Đang xóa phiên TTC Studio cũ để đăng nhập đúng tài khoản hiện tại...');
        await clearTtcSessionOnContext(ctx, page, base);
        const res = await tryAutoLoginWithCredentials(page, { base, email, password, onLog });
        if (!res.ok) throw new Error(res.reason);
      } else {
        await page.goto(`${base}/partner/yield`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await page.waitForTimeout(900);
        const stillLogin = /\/login|\/signin|\/sign-in/i.test(page.url() || '')
          || (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;
        if (!stillLogin) {
          onLog('✅ Phiên TTC Studio hiện tại vẫn đang hoạt động!');
          alreadyLoggedIn = true;
        } else {
          const res = await tryAutoLoginWithCredentials(page, { base, email, password, onLog });
          if (!res.ok) throw new Error(res.reason);
        }
      }

      // Best-effort: fetch assigned websites right after login so dropdown updates immediately
      let sites = [];
      try {
        await page.goto(`${base}/partner/yield/import`, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
        await page.waitForSelector('select[name="domain"]', { timeout: 8000 }).catch(() => {});
        sites = await extractTtcSitesFromPage(page);
        if (sites.length === 0) {
          await page.goto(`${base}/partner/yield`, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
          await page.waitForSelector('select[name="domain"]', { timeout: 6000 }).catch(() => {});
          sites = await extractTtcSitesFromPage(page);
        }
        if (sites.length > 0) onLog(`✅ Đã tự nạp ${sites.length} Website từ TTC Studio.`);
      } catch {}
      return { ok: true, alreadyLoggedIn, autoLoggedIn: !alreadyLoggedIn, sites, sessionKey: desiredKey || expectedSessionKey };
    } finally {
      if (page && !page.isClosed()) await page.close().catch(() => {});
      scheduleSharedIdleClose();
    }
  }, onLog, { exclusive: true });
}

export async function publishToTtcStudio({
  chapterUrls,
  storyTitle = '',
  scrapedJsonPath = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
  targetDomain = '',
  cmsEmail = '',
  cmsPassword = '',
  maxChapters = 20,
  headless = true,
  skipUrlImport = false,
  onStart = () => {},
  onLog = () => {},
}) {
  if ((!Array.isArray(chapterUrls) || chapterUrls.length === 0) && !skipUrlImport) {
    throw new Error('Không có link chương nào để nạp vào TTC Studio.');
  }
  return enqueueTtcTask(async () => {
    try { onStart(); } catch {}
    try {
      return await _publishToTtcStudioInner({
        chapterUrls: Array.isArray(chapterUrls) ? chapterUrls : [],
        storyTitle,
        scrapedJsonPath,
        portalUrl,
        siteId,
        targetDomain,
        cmsEmail,
        cmsPassword,
        maxChapters,
        headless,
        skipUrlImport,
        onLog,
      });
    } catch (err) {
      // If session expired mid-run and user saved CMS Email/Password, auto re-login and retry ONCE!
      if (err && err.code === 'TTC_LOGIN_EXPIRED' && cmsEmail && cmsPassword) {
        onLog('🔄 Tự động đăng nhập lại TTC Studio và chạy tiếp bài này...');
        return await _publishToTtcStudioInner({
          chapterUrls: Array.isArray(chapterUrls) ? chapterUrls : [],
          storyTitle,
          scrapedJsonPath,
          portalUrl,
          siteId,
          targetDomain,
          cmsEmail,
          cmsPassword,
          maxChapters,
          headless,
          skipUrlImport,
          onLog,
          _retriedLogin: true,
        });
      }
      throw err;
    }
  }, onLog);
}

function loadScrapedChapterUrls(jsonPath, maxChapters = 20, fallbackFirstUrl = '') {
  const cap = Math.max(1, Math.min(20, Number(maxChapters) || 20));
  const out = [];
  const seen = new Set();
  const pushUrl = (u) => {
    const s = String(u || '').trim().split('#')[0];
    if (!/^https?:\/\//i.test(s) || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (jsonPath && fs.existsSync(jsonPath)) {
    try {
      const raw = fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      const chs = Array.isArray(data?.chapters) ? data.chapters : [];
      // Always keep the original article (sourceUrl) as Chapter 1 if chapters list doesn't start with Chapter 1
      const firstChUrl = String(chs[0]?.url || '');
      const firstChIsChap1 = extractChapterNumFromUrl(firstChUrl) === 1;
      if (data?.sourceUrl && chs.length > 0 && !firstChIsChap1 && !firstChUrl.includes(String(data.sourceUrl).split('#')[0])) {
        pushUrl(fallbackFirstUrl || data.finalUrl || data.sourceUrl);
      } else if (fallbackFirstUrl && chs.length > 0 && firstChUrl && !firstChIsChap1) {
        pushUrl(fallbackFirstUrl);
      }
      for (const ch of chs) {
        if (out.length >= cap) break;
        pushUrl(ch?.url);
      }
      if (out.length === 0) pushUrl(fallbackFirstUrl || data?.finalUrl || data?.sourceUrl);
    } catch {
      pushUrl(fallbackFirstUrl);
    }
  } else {
    pushUrl(fallbackFirstUrl);
  }
  return out.slice(0, cap);
}

function extractChapterNumFromUrl(url) {
  try {
    const p = new URL(String(url || '')).pathname.toLowerCase();
    const re = /(?:^|[\/\-_])(?:chapter|chuong|chap|part|phan)[\/\-_]?(\d+)(?=$|[\/\-_])/gi;
    let last = null;
    let m;
    while ((m = re.exec(p)) !== null) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n >= 1 && n <= 9999) last = n;
    }
    return last;
  } catch {
    return null;
  }
}

function extractChapterNumForSort(title, fallbackIdx, url = '') {
  // Always trust the ORIGINAL source chapter URL first (e.g. .../chapter-1 -> 1)!
  const fromUrl = extractChapterNumFromUrl(url);
  if (fromUrl !== null) return fromUrl;
  const s = String(title || '');
  const m = s.match(/\b(?:chapter|chuong|chương|part|phần)\s*(\d+)\b/i)
    || s.match(/^\s*(\d{1,3})\s+(?:chapter|chuong|chương|part|phần)\b/i);
  return m ? Number(m[1]) : (9000 + fallbackIdx);
}

function loadScrapedChaptersForFallback(jsonPath, maxChapters = 20, includeEmpty = false) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return [];
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    const chs = Array.isArray(data?.chapters) ? data.chapters : [];
    const cap = Math.max(1, Math.min(20, Number(maxChapters) || 20));
    return chs
      .map((ch, idx) => {
        const title = String(ch.title || `${data?.title || 'Story'} — Chapter ${idx + 1}`).replace(/\s+/g, ' ').trim().slice(0, 180);
        const url = String(ch.url || '').trim();
        const urlNum = extractChapterNumFromUrl(url);
        return {
          index: ch.index || idx + 1,
          urlNum,
          // Bản cào mới (có missingChapters) đã xếp theo mục lục của trang nguồn: tin số đó.
          sortNum: Array.isArray(data?.missingChapters) ? (ch.index || idx + 1) : extractChapterNumForSort(title, idx + 1, url),
          sourceH1: String(ch.sourceH1 || ''),
          origIdx: idx,
          title,
          url,
          content: String(ch.content || ch.text || '').trim(),
        };
      })
      .filter((ch) => includeEmpty || ch.content.length >= 150)
      .sort((a, b) => a.sortNum - b.sortNum || a.origIdx - b.origIdx)
      .slice(0, cap);
  } catch {
    return [];
  }
}

// Đọc nhanh chữ của phần tử nếu có. innerText() của Playwright chờ tới 30 giây khi phần tử
// không tồn tại, làm mỗi truyện đứng im 30 giây trước khi Import.
const quickText = (page, sel) => page.evaluate((q) => {
  for (const el of document.querySelectorAll(q)) {
    if (el.hidden || el.closest('[hidden]')) continue;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t) return t;
  }
  return '';
}, sel).catch(() => '');

// Các website mà TTC Studio không tự cào được (trả 0 draft): lần sau nạp thẳng bài đã cào sẵn.
const _importBlockedHosts = new Map();
const WRITE_TABS = Math.max(1, Math.min(5, Number(process.env.TTC_WRITE_TABS || 3)));
const IMPORT_BLOCK_MS = 12 * 60 * 60 * 1000;
function siteKeyOf(url) {
  try {
    const h = new URL(String(url || '')).hostname.toLowerCase().split('.');
    return h.slice(h.length > 2 && h.at(-1).length === 2 && h.at(-2).length <= 3 ? -3 : -2).join('.');
  } catch { return ''; }
}

// TTC đặt tên bài theo H1 của trang nguồn. Nếu nhiều chương có cùng H1 (là tên truyện) thì các
// bài sẽ trùng tên và không còn số chương, nên phải tự nạp bài với đúng tên từng chương.
function hasAmbiguousSourceTitles(chapters) {
  const seen = new Set();
  for (const c of chapters) {
    if (!c.sourceH1) continue;
    const k = normMatchText(c.sourceH1);
    if (seen.has(k)) return true;
    seen.add(k);
  }
  return false;
}

const wordShingles = (text) => {
  const w = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const out = new Set();
  for (let i = 0; i + 8 <= w.length; i++) out.add(w.slice(i, i + 8).join(' '));
  return out;
};
const htmlToText = (h) => String(h || '')
  .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(Number(d)); } catch { return ' '; } })
  .replace(/&#x([0-9a-f]+);/gi, (_, d) => { try { return String.fromCodePoint(parseInt(d, 16)); } catch { return ' '; } })
  .replace(/&(rsquo|lsquo|apos);/gi, "'").replace(/&(ldquo|rdquo|quot);/gi, '"').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&');

/**
 * Xác định mỗi bài vừa đăng là chương mấy. Theo tên trước; bài nào tên trùng hoặc thiếu số
 * thì mở bài đã đăng và so NỘI DUNG với bản đã cào. Trả Map(id -> số chương) hoặc null nếu
 * không xác định được đủ và không trùng.
 */
export async function resolveArticleChapters({ rows, chapters, fetchText }) {
  const result = new Map();
  const taken = new Set();
  const put = (id, no) => { result.set(id, no); taken.add(no); };
  const texts = rows.map((r) => ({ id: r.id, t: ` ${normMatchText(r.text)} ` }));
  const names = chapters
    .map((c) => ({ no: c.index, n: normMatchText(c.title).slice(0, 110).trim() }))
    .filter((c) => c.n.length >= 8);
  for (const c of names) {
    const hit = texts.filter((r) => r.t.includes(` ${c.n}`));
    const rivals = names.filter((o) => o.no !== c.no && (o.n.startsWith(c.n) || c.n.startsWith(o.n)));
    if (hit.length === 1 && rivals.length === 0 && !result.has(hit[0].id)) put(hit[0].id, c.no);
  }
  const left = rows.filter((r) => !result.has(r.id));
  if (left.length > 0) {
    const free = chapters.filter((c) => !taken.has(c.index)).map((c) => ({ no: c.index, set: wordShingles(c.content) }));
    const pages = await Promise.all(left.map(async (r) => ({ id: r.id, set: wordShingles(htmlToText(await fetchText(r.id).catch(() => ''))) })));
    const pairs = [];
    for (const pg of pages) {
      for (const c of free) {
        if (c.set.size === 0) continue;
        let same = 0;
        for (const x of c.set) if (pg.set.has(x)) same++;
        pairs.push({ id: pg.id, no: c.no, score: same / c.set.size });
      }
    }
    pairs.sort((a, b) => b.score - a.score);
    for (const x of pairs) {
      if (x.score < 0.5) break;
      if (!result.has(x.id) && !taken.has(x.no)) put(x.id, x.no);
    }
  }
  const rest = rows.filter((r) => !result.has(r.id));
  const open = chapters.filter((c) => !taken.has(c.index));
  if (rest.length === 1 && open.length === 1 && rows.length === chapters.length) put(rest[0].id, open[0].index);
  if (result.size === rows.length) return result;
  // Bản cào ít chương hơn số bài đã đăng: nếu MỌI bài cùng một tên truyện và mỗi bài ghi
  // một số phần khác nhau thì chính tên bài đã cho thứ tự chắc chắn.
  const re = /\b(?:chapter|part|chuong|chương|phần|phan)\s*(\d{1,3})\b/i;
  const tagged = rows.map((r) => {
    const line = String(r.text || '').split(/[\n\t]/).map((x) => x.trim()).find((x) => re.test(x)) || '';
    const m = re.exec(line);
    return { id: r.id, no: m ? Number(m[1]) : 0, name: m ? normMatchText(line.replace(m[0], ' ').replace(/#\d+.*$/, '').replace(/\(?\bthe end\b\)?/i, ' ')) : '' };
  });
  const sameStory = tagged.every((t) => t.no > 0 && t.name.length >= 8 && t.name === tagged[0].name);
  if (!sameStory || new Set(tagged.map((t) => t.no)).size !== rows.length) return null;
  return new Map(tagged.sort((a, b) => a.no - b.no).map((t, i) => [t.id, i + 1]));
}

function plainTextToSafeHtml(text) {
  const escHtml = (s) => String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const blocks = String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length === 0) return '';
  return blocks
    .map((b) => `<p>${escHtml(b).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function normMatchText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\u00c0-\u024f\u1e00-\u1eff]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildStoryMatchNeedles(storyTitle, chapterUrls, scrapedJsonPath, maxChapters = 20) {
  const titleSet = new Set();
  const tokenSets = [];
  const addTitle = (t) => {
    const n = normMatchText(t)
      .replace(/\b(chapter|chuong|part|phan|episode)\s*\d+\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (n.length >= 10) {
      titleSet.add(n.slice(0, 72));
      const words = [...new Set(n.split(' ').filter((w) => w.length >= 4 && !/^(that|this|with|from|into|have|been|were|when|what|your|their|about|after|before|story|full|part|chapter)$/.test(w)))];
      if (words.length >= 3) tokenSets.push(words.slice(0, 10));
    }
  };
  const localChs = loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters);
  for (const ch of localChs) addTitle(ch.title);
  if (storyTitle) addTitle(storyTitle);
  for (const u of (Array.isArray(chapterUrls) ? chapterUrls : [])) {
    try {
      const seg = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
      const slug = seg.replace(/[-_]\d{2,6}$/, '').replace(/[-_]+/g, ' ');
      addTitle(slug);
    } catch {}
  }
  return {
    exactPrefixes: [...titleSet].slice(0, 30),
    tokenSets: tokenSets.slice(0, 20),
  };
}

async function _publishToTtcStudioInner({
  chapterUrls,
  storyTitle = '',
  scrapedJsonPath = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
  targetDomain = '',
  cmsEmail = '',
  cmsPassword = '',
  maxChapters = 20,
  headless = true,
  skipUrlImport = false,
  onLog = () => {},
  _retriedLogin = false,
}) {
  const readyChapters = loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters);
  if (!skipUrlImport && readyChapters.length > 0) {
    const site = siteKeyOf(chapterUrls[0]);
    if ((_importBlockedHosts.get(site) || 0) > Date.now()) {
      skipUrlImport = true;
      onLog(`⚡ TTC Studio không tự cào được ${site} — nạp thẳng ${readyChapters.length} chương đã cào sẵn.`);
    } else if (
      readyChapters.length >= 2
      && readyChapters.length === loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters, true).length
      && hasAmbiguousSourceTitles(readyChapters)
    ) {
      skipUrlImport = true;
      onLog(`⚡ Trang nguồn đặt tên các chương giống nhau — tự nạp ${readyChapters.length} chương với đúng tên & số chương để không bị loạn.`);
    }
  }
  const isTreeIq = chapterUrls.length === 1 && /treeiq\.biz/i.test(chapterUrls[0]);
  const batch = chapterUrls.slice(0, 20);
  const base = normalizeBase(portalUrl);
  const domainQuery = siteId ? `?domain=${encodeURIComponent(String(siteId).trim())}` : '';

  let ctx = null;
  let page = null;
  let reused = false;
  const claimedIds = [];
  const matchNeedles = buildStoryMatchNeedles(storyTitle, batch, scrapedJsonPath, maxChapters);
  try {
    reused = Boolean(_sharedTtcCtx);
    ctx = await getOrLaunchSharedTtcContext(headless);
    page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    if (reused) onLog('⚡ Tái sử dụng phiên Chrome TTC đang mở sẵn (tăng tốc).');

    // Auto-accept TTC Studio confirm/alert dialogs ("Import N unique article URLs as Drafts?", "Update these published articles?", etc.)
    page.on('dialog', async (dialog) => {
      const msg = String(dialog.message() || '').replace(/\s+/g, ' ').trim();
      onLog(`Tự xác nhận hộp thoại TTC (${dialog.type()}): ${msg.slice(0, 120)}`);
      await dialog.accept().catch(() => {});
    });

    // 1. Go to Import Articles page
    const importUrl = `${base}/partner/yield/import${domainQuery}`;
    onLog(`Đang mở TTC Studio Import: ${importUrl}`);
    await page.goto(importUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('select[name="domain"], input[type="password"]', { timeout: 15000 }).catch(() => {});

    const curUrl = page.url();
    const hasLogin = await page.locator('input[type="password"]').count().catch(() => 0);
    if (/login|signin|sign-in/i.test(curUrl) || hasLogin > 0) {
      if (cmsEmail && cmsPassword) {
        const loginRes = await tryAutoLoginWithCredentials(page, { base, email: cmsEmail, password: cmsPassword, onLog });
        if (!loginRes.ok) {
          throw new Error(`Chưa đăng nhập được TTC Studio: ${loginRes.reason}`);
        }
        await page.goto(importUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForSelector('select[name="domain"], input[type="password"]', { timeout: 15000 }).catch(() => {});
        const stillLogin = /login|signin|sign-in/i.test(page.url()) || (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;
        if (stillLogin) {
          throw new Error('Đã đăng nhập nhưng vẫn bị quay lại trang Login TTC Studio — hãy kiểm tra tài khoản hoặc dùng "Đăng nhập TTC Studio (1 lần)".');
        }
      } else {
        throw new Error('Chưa đăng nhập TTC Studio — vào tab Cài đặt → Cấu hình CMS → lưu Email/Mật khẩu (để tự đăng nhập) hoặc bấm "Đăng nhập TTC Studio (1 lần)"!');
      }
    }

    // Select Target website dropdown (exact name="domain") — STRICTLY locked to configured siteId/targetDomain!
    let resolvedSiteId = String(siteId || '').trim();
    const wantDomain = String(targetDomain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    let resolvedHost = wantDomain;
    const hostExtractRe = /\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/i;

    // If stale siteId returned DOMAIN_NOT_ASSIGNED (e.g. switched TTC account!), reload /import WITHOUT ?domain=
    // so we can resolve the exact real siteId for the user's configured wantDomain!
    let domainSel = page.locator('select[name="domain"]').first();
    if (!(await domainSel.count())) {
      const pageTxt = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
      if (/DOMAIN_NOT_ASSIGNED|Unable to load Yield content/i.test(pageTxt) && resolvedSiteId) {
        onLog(`ℹ️ Site ID cũ (${resolvedSiteId}) không thuộc tài khoản hiện tại — mở lại trang Import để tìm đúng ID cho "${wantDomain || 'tài khoản này'}"...`);
        await page.goto(`${base}/partner/yield/import`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForSelector('select[name="domain"], input[type="password"]', { timeout: 15000 }).catch(() => {});
        domainSel = page.locator('select[name="domain"]').first();
      }
    }
    if (await domainSel.count()) {
      const opts = await domainSel.locator('option').evaluateAll((els) => els.map((o) => ({ v: o.value, t: (o.textContent || '').trim() })));
      const realOpts = opts.filter((o) => o.v && o.v !== 'all');
      let hit = null;
      if (resolvedSiteId) {
        hit = realOpts.find((o) => o.v === resolvedSiteId)
          || realOpts.find((o) => o.t.toLowerCase().includes(resolvedSiteId.toLowerCase()));
      }
      if (!hit && wantDomain) {
        hit = realOpts.find((o) => o.t.toLowerCase().includes(wantDomain));
      }
      if (hit) {
        await domainSel.selectOption(hit.v).catch(() => {});
        resolvedSiteId = hit.v;
        const mHost = hit.t.match(hostExtractRe);
        if (mHost) resolvedHost = mHost[1].toLowerCase();
        onLog(`Site đích (khóa cứng): ${hit.t} (ID: ${hit.v})`);
      } else if (resolvedSiteId || wantDomain) {
        throw new Error(`Không tìm thấy Website đích "${siteId || targetDomain}" trong tài khoản TTC hiện tại — vui lòng vào Cài đặt chọn lại đúng Website đích (không tự nhảy sang domain khác)!`);
      } else if (realOpts[0]?.v) {
        await domainSel.selectOption(realOpts[0].v).catch(() => {});
        resolvedSiteId = realOpts[0].v;
        const mHost = realOpts[0].t.match(hostExtractRe);
        if (mHost) resolvedHost = mHost[1].toLowerCase();
        onLog(`Site đích (mặc định): ${realOpts[0].t} (ID: ${realOpts[0].v})`);
      }
    }
    const qDomain = resolvedSiteId ? `?domain=${encodeURIComponent(resolvedSiteId)}` : '';
    let expectedCount = batch.length;

    // Snapshot existing draft IDs on All Articles BEFORE creating any drafts for this story
    // (zero extra page navigation via ctx.request sharing session cookies!).
    // Afterwards, ONLY brand-new IDs (!beforeDraftIds.has(id)) belong to THIS story —
    // impossible to pick old leftover drafts or neighboring stories!
    const normBareId = (v) => String(v || '').trim().replace(/^\d+:/, '');
    const beforeDraftIds = new Set();
    try {
      const snapUrl = `${base}/partner/yield?tab=articles${qDomain ? '&' + qDomain.slice(1) : ''}`;
      const snapResp = await ctx.request.get(snapUrl, { timeout: 15000 }).catch(() => null);
      if (snapResp && snapResp.ok()) {
        const snapHtml = await snapResp.text().catch(() => '');
        const cbRe = /class=["'][^"']*yield-row-select[^"']*["'][^>]*value=["']([^"']+)["']|value=["']([^"']+)["'][^>]*class=["'][^"']*yield-row-select[^"']*["']/gi;
        let m;
        while ((m = cbRe.exec(snapHtml)) !== null) {
          const id = normBareId(m[1] || m[2]);
          if (id) beforeDraftIds.add(id);
        }
      }
      if (beforeDraftIds.size > 0) {
        onLog(`📌 Đã ghi nhớ ${beforeDraftIds.size} bản nháp cũ trên site — sẽ CHỈ chọn đúng các ID mới tạo cho truyện này!`);
      }
    } catch {}

    // Track exact HTTP response from POST /partner/yield/import so we NEVER show a vague timeout error
    let importPostSent = false;
    let importPostStatus = 0;
    let importPostDoneAt = 0;
    let importPostErrText = '';
    const onImportResp = async (resp) => {
      try {
        const req = resp.request();
        if (req.method() === 'POST' && req.url().includes('/yield/import')) {
          importPostStatus = resp.status();
          importPostDoneAt = Date.now();
          onLog(`Phản hồi POST Import: HTTP ${importPostStatus}`);
          if (importPostStatus >= 400) {
            const bodyTxt = await resp.text().catch(() => '');
            importPostErrText = bodyTxt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220);
          }
        }
      } catch {}
    };
    page.on('response', onImportResp);

    const submitUrlsOnForm = async (urlsToSubmit) => {
      const cleanUrls = [...new Set(
        urlsToSubmit
          .map((u) => unwrapRedirectUrl(String(u || '').trim()))
          .filter((u) => {
            try {
              const p = new URL(u);
              return p.protocol === 'https:' && !p.username && !p.password && !p.port;
            } catch {
              return false;
            }
          })
      )].slice(0, 20);
      if (cleanUrls.length === 0) {
        throw new Error('Không có link HTTPS hợp lệ nào để gửi vào TTC Studio.');
      }
      if (cleanUrls.length < urlsToSubmit.length) {
        onLog(`Đã lọc bỏ ${urlsToSubmit.length - cleanUrls.length} link không phải HTTPS chuẩn.`);
      }
      expectedCount = cleanUrls.length;

      const ta = page.locator('textarea#yield-source-urls, textarea[name="source_urls"]').first();
      await ta.waitFor({ state: 'visible', timeout: 20000 });
      await ta.scrollIntoViewIfNeeded();
      await ta.click();
      await ta.fill(cleanUrls.join('\n'));
      await ta.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForTimeout(500);

      // Fail fast if TTC Studio's own client-side validator rejected any URL
      const preErr = await quickText(page, '[data-yield-import-feedback].is-error, [data-yield-import-count].is-error');
      if (preErr && preErr.trim()) {
        throw new Error(`Form TTC Studio báo lỗi link: ${preErr.trim()}`);
      }

      const importBtn = page.locator('button[data-yield-import-submit]').first();
      await importBtn.waitFor({ state: 'visible', timeout: 10000 });
      await importBtn.scrollIntoViewIfNeeded();
      onLog(`Đang bấm nút "Import URLs as Drafts" (${cleanUrls.length} chương)...`);

      const postPromise = page.waitForRequest(
        (req) => req.method() === 'POST' && req.url().includes('/yield/import'),
        { timeout: 10000 }
      ).catch(() => null);

      await importBtn.click({ noWaitAfter: true, timeout: 30000 });
      let postReq = await postPromise;
      if (postReq) {
        importPostSent = true;
        onLog(`✅ Đã gửi POST Import (${cleanUrls.length} chương) — đang chờ TTC Studio xử lý xong...`);
      } else if (page.url().includes('/import')) {
        const inlineErr = await quickText(page, '[data-yield-import-feedback].is-error, [data-yield-import-count].is-error');
        if (inlineErr && inlineErr.trim()) {
          throw new Error(`Form TTC Studio chặn gửi: ${inlineErr.trim()}`);
        }
        onLog('Chưa thấy request POST — đang thử gửi lại form Import...');
        const retryPromise = page.waitForRequest(
          (req) => req.method() === 'POST' && req.url().includes('/yield/import'),
          { timeout: 10000 }
        ).catch(() => null);
        await importBtn.evaluate((b) => {
          if (b.form && b.form.requestSubmit) b.form.requestSubmit(b);
          else if (b.form) b.form.submit();
          else b.click();
        });
        postReq = await retryPromise;
        if (postReq) {
          importPostSent = true;
          onLog(`✅ Đã gửi lại POST Import (${cleanUrls.length} chương) — đang chờ TTC Studio xử lý xong...`);
        } else if (page.url().includes('/import')) {
          const inlineErr2 = await quickText(page, '[data-yield-import-feedback].is-error, .yield-warning, [role="alert"]');
          throw new Error(`Không gửi được form Import lên TTC Studio${inlineErr2 ? `: ${inlineErr2.replace(/\s+/g, ' ').trim().slice(0, 180)}` : ' (trình duyệt không tạo được POST /partner/yield/import).'}`);
        }
      }
      return cleanUrls.length;
    };

    // 2. Import Drafts (skip straight to + Write Article when user pasted story text manually!)
    let importResultKind = skipUrlImport ? 'skipped_manual' : 'timeout';
    if (!skipUrlImport) {
    if (isTreeIq) {
      const treeUrl = batch[0];
      const cap = Math.max(1, Math.min(20, Number(maxChapters) || 20));
      const treeSel = 'input#yield-treeiq-url, input[name="yield-treeiq-url"], input[id*="treeiq" i], input[name*="treeiq" i], input[placeholder*="treeiq" i]';
      let treeInp = page.locator(treeSel).first();
      let hasTreeInput = await treeInp.waitFor({ state: 'visible', timeout: 8000 }).then(() => true).catch(() => false);

      // If TTC Studio collapsed the TreeIQ section inside a <details> / tab / accordion, expand it first
      if (!hasTreeInput && page.url().includes('/import')) {
        const expander = page.locator('summary:has-text("TreeIQ"), button:has-text("TreeIQ"), [role="tab"]:has-text("TreeIQ"), [role="button"]:has-text("TreeIQ")').first();
        if (await expander.isVisible().catch(() => false)) {
          onLog('Mở mục TreeIQ đang thu gọn trên TTC Studio...');
          await expander.click().catch(() => {});
          await page.waitForTimeout(800);
          treeInp = page.locator(treeSel).first();
          hasTreeInput = await treeInp.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
        }
      }

      if (hasTreeInput) {
        onLog(`Đang quét TreeIQ bằng "1. Find all chapters": ${treeUrl}`);
        await treeInp.fill(treeUrl);

        const findBtn = page.getByRole('button', { name: /1\.\s*Find all chapters|Find all chapters/i }).first();
        await findBtn.click();

        // Wait until "Chapter URLs found" textarea is populated with discovered chapter URLs (and scan finishes!)
        await page.waitForFunction(() => {
          const ta = document.querySelector('#yield-treeiq-links, textarea[name="yield-treeiq-links"], textarea[id*="treeiq" i]');
          const txt = document.body.innerText || '';
          const hasLinks = ta && ta.value && /https?:\/\//i.test(ta.value);
          const doneScan = /ready to import|found\s+\d+\s+chapter/i.test(txt);
          return hasLinks && doneScan;
        }, undefined, { timeout: 60000 }).catch(async () => {
          await page.waitForFunction(() => {
            const ta = document.querySelector('#yield-treeiq-links, textarea[name="yield-treeiq-links"], textarea[id*="treeiq" i]');
            return Boolean(ta && ta.value && /https?:\/\//i.test(ta.value));
          }, undefined, { timeout: 45000 });
        });
        await page.waitForTimeout(800);

        const taTree = page.locator('#yield-treeiq-links, textarea[name="yield-treeiq-links"], textarea[id*="treeiq" i]').first();
        const rawLines = (await taTree.inputValue().catch(() => ''))
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => /^https?:\/\//i.test(s));
        if (rawLines.length === 0) {
          throw new Error('TreeIQ chưa trả về link chương nào trong ô "Chapter URLs found".');
        }

        const pickedUrls = rawLines.slice(0, cap);
        const cutNote = rawLines.length > cap ? ` (tự cắt tối đa ${cap} chương đầu)` : '';
        onLog(`✅ TreeIQ tìm được ${rawLines.length} chương — copy ${pickedUrls.length} link${cutNote} lên ô "Article URLs *" và bấm Import!`);
        await submitUrlsOnForm(pickedUrls);
      } else {
        // Fallback when TTC Studio hid/renamed/removed #yield-treeiq-url (or page didn't render it):
        // Check if we're even on /import first!
        const curPageUrl = page.url();
        const mainTa = page.locator('textarea#yield-source-urls, textarea[name="source_urls"]').first();
        const hasMainTa = await mainTa.isVisible().catch(() => false);
        if (!hasMainTa) {
          const diag = await page.evaluate(() => {
            const banner = [...document.querySelectorAll('.yield-warning, .alert, [role="alert"], h1, h2')]
              .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
              .filter(Boolean)
              .slice(0, 3)
              .join(' | ');
            return `${document.title || ''} — ${banner}`.slice(0, 180);
          }).catch(() => '');
          throw new Error(`Không mở được trang Import TTC Studio (không thấy cả ô TreeIQ lẫn ô "Article URLs *") tại ${curPageUrl}${diag ? ` [${diag}]` : ''}. Hãy kiểm tra lại đăng nhập hoặc quyền tài khoản TTC.`);
        }

        // Prefer the chapter URLs Reel Studio ALREADY scraped into .json!
        let fallbackUrls = loadScrapedChapterUrls(scrapedJsonPath, cap, treeUrl);
        if (fallbackUrls.length <= 1) {
          const disc = await discoverChapterUrlsForTtc({ startUrl: treeUrl, maxChapters: cap, onLog }).catch(() => []);
          if (disc.length > fallbackUrls.length) fallbackUrls = disc.slice(0, cap);
        }
        onLog(`ℹ️ TTC Studio không hiện ô TreeIQ (#yield-treeiq-url) — tự dùng ${fallbackUrls.length} link chương đã cào sẵn dán thẳng vào "Article URLs *" để Import!`);
        await submitUrlsOnForm(fallbackUrls);
      }
    } else {
      onLog(`Đang dán ${batch.length} link chương lên ô "Article URLs *" và bấm Import...`);
      await submitUrlsOnForm(batch);
    }

    // Wait cleanly for redirect off /import, HTTP >= 400 response, or an explicit result/error notice on /import
    const waitStart = Date.now();
    const maxImportWaitMs = importPostSent ? 180000 : 45000;
    while (Date.now() - waitStart < maxImportWaitMs) {
      if (importPostStatus >= 400) {
        importResultKind = 'http_error';
        break;
      }
      const state = await page.evaluate(() => {
        const path = location.pathname || '';
        const hasPass = Boolean(document.querySelector('input[type="password"]'));
        const txt = document.body?.innerText || '';
        const createdMatch = txt.match(/(\d+)\s+draft\(s\)\s+created/i);
        const failMatch = /import\s+failed|could not import|failed to import|unable to import|\b0\s+draft\(s\)\s+created|invalid https/i.test(txt);
        const warnEl = document.querySelector('.yield-warning, .alert-danger, [role="alert"], [data-yield-import-feedback].is-error');
        const warnTxt = warnEl ? (warnEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        return {
          path,
          hasPass,
          createdCount: createdMatch ? Number(createdMatch[1]) : -1,
          failMatch,
          warnTxt,
        };
      }).catch(() => ({ path: '', hasPass: false, createdCount: -1, failMatch: false, warnTxt: '' }));

      if (state.hasPass || /\/login/i.test(state.path)) {
        importResultKind = 'login_expired';
        break;
      }
      if (state.path && !state.path.includes('/import')) {
        importResultKind = 'redirected';
        break;
      }
      if (state.createdCount > 0) {
        importResultKind = 'created_on_page';
        break;
      }
      if (state.failMatch) {
        importResultKind = 'page_error';
        break;
      }
      // If POST finished with 200 OK and we're still on /import for >6s, stop waiting 180s and report the exact banner!
      if (importPostStatus >= 200 && importPostDoneAt > 0 && Date.now() - importPostDoneAt > 6000) {
        importResultKind = 'stayed_after_post';
        break;
      }
      await page.waitForTimeout(1000);
    }

    page.off('response', onImportResp);

    if (importResultKind === 'login_expired') {
      const err = new Error('Phiên đăng nhập TTC Studio đã hết hạn — hãy lưu Email/Mật khẩu trong Cài đặt (để tự đăng nhập lại) hoặc bấm "Đăng nhập TTC Studio (1 lần)".');
      if (!_retriedLogin) err.code = 'TTC_LOGIN_EXPIRED';
      throw err;
    }
    if (importResultKind === 'http_error') {
      const hint = (importPostStatus === 504 || importPostStatus === 524 || importPostStatus === 502)
        ? ' (Máy chủ TTC Studio quá tải/timeout — hãy thử hạ "Giới hạn chap" xuống 5–8 chương rồi bấm lại.)'
        : '';
      throw new Error(`TTC Studio trả lỗi HTTP ${importPostStatus}${hint}${importPostErrText ? ` — ${importPostErrText}` : ''}`);
    }
    if (importResultKind === 'created_on_page') {
      onLog('✅ Đã tạo Draft trên TTC Studio — đang mở trang All Articles để Publish...');
      await page.goto(`${base}/partner/yield?tab=articles${qDomain ? '&' + qDomain.slice(1) : ''}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } else if (importResultKind === 'page_error' || importResultKind === 'stayed_after_post' || importResultKind === 'timeout') {
      const banner = await page.evaluate(() => {
        const els = [...document.querySelectorAll('.yield-warning, .yield-notice, .alert, .error, [role="alert"], [data-yield-import-feedback]')];
        const msgs = els.map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter((s) => s.length > 4 && !/Paste an article URL to start/i.test(s));
        return msgs.slice(0, 2).join(' | ');
      }).catch(() => '');
      const isZeroDraftImport = /\b0\s+draft\(s\)\s+created/i.test(banner);
      const hasLocalJson = Boolean(scrapedJsonPath && fs.existsSync(scrapedJsonPath));
      if (isZeroDraftImport && hasLocalJson) {
        onLog(`ℹ️ TTC Import trả 0 draft (${banner.slice(0, 120)}) — chuyển sang nạp bài đã cào sẵn qua "+ Write Article"...`);
        await page.goto(`${base}/partner/yield?tab=articles${qDomain ? '&' + qDomain.slice(1) : ''}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } else {
        const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
        await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
        const statusPart = importPostStatus ? ` [HTTP ${importPostStatus}]` : (importPostSent ? ' [đã gửi POST, chưa có phản hồi]' : ' [chưa gửi được POST]');
        throw new Error(`TTC Studio không chuyển trang sau khi bấm Import${statusPart}${banner ? `: ${banner.slice(0, 220)}` : ` (URL: ${page.url()}).`}`);
      }
    }
    await page.waitForTimeout(800);
    } // end if (!skipUrlImport)

    // 3. Read All Articles page carefully (banners, domain, draft rows) with retries for delayed writes or domain mismatch
    const readArticlesState = async () => page.evaluate(() => {
      const checks = [...document.querySelectorAll('.yield-row-select')];
      const visibleChecks = checks.filter((c) => !c.closest('tr')?.hidden);
      const checkedChecks = checks.filter((c) => c.checked);
      const domainSelEl = document.querySelector('select[name="domain"]');
      const bannerEls = [...document.querySelectorAll('.yield-warning, .yield-notice, .alert, .error, .flash, .notice, .studio-notice, [role="alert"], [role="status"]')];
      const banners = [];
      for (const el of bannerEls) {
        if (el.closest('[hidden]') || el.hidden) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length < 4) continue;
        if (/select drafts only|no pages scanned yet|review the chapter list|paste an article url|no categories yet/i.test(txt)) continue;
        if (!banners.includes(txt)) banners.push(txt);
      }
      const rows = document.querySelectorAll('table tbody tr').length;
      const topTitles = [...document.querySelectorAll('table tbody tr')]
        .slice(0, 20)
        .map((tr) => (tr.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase());
      return {
        url: location.href,
        totalRows: rows,
        topTitles,
        draftCount: checks.length,
        visibleDraftCount: visibleChecks.length,
        checkedCount: checkedChecks.length,
        selectedDomain: domainSelEl ? String(domainSelEl.value || '') : '',
        banners: banners.slice(0, 3),
        hasSelectBtn: Boolean(document.querySelector('[data-studio-select-drafts]')),
      };
    }).catch(() => ({ url: page.url(), totalRows: 0, topTitles: [], draftCount: 0, visibleDraftCount: 0, checkedCount: 0, selectedDomain: '', banners: [], hasSelectBtn: false }));

    const clearClientFiltersIfNeeded = async () => {
      await page.evaluate(() => {
        const searchEl = document.querySelector('[data-yield-search]');
        if (searchEl && searchEl.value) {
          searchEl.value = '';
          searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        // Reset unnamed client filter dropdowns (status / moderation / chapter) back to "" (All)
        document.querySelectorAll('select').forEach((sel) => {
          if (sel.name === 'domain' || sel.name === 'per_page') return;
          if (sel.value && [...sel.options].some((o) => o.value === '')) {
            sel.value = '';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        });
      }).catch(() => {});
    };

    const targetArticlesUrl = `${base}/partner/yield?tab=articles${qDomain ? '&' + qDomain.slice(1) : ''}`;
    let artState = await readArticlesState();
    let capturedBanner = artState.banners.join(' | ');
    if (capturedBanner) onLog(`Thông báo TTC Studio: ${capturedBanner.slice(0, 220)}`);

    // If we aren't even on All Articles table, OR TTC reset the domain filter away from resolvedSiteId, navigate explicitly!
    const domainDrifted = Boolean(resolvedSiteId && artState.selectedDomain && artState.selectedDomain !== resolvedSiteId);
    if ((!artState.hasSelectBtn && artState.draftCount === 0) || domainDrifted) {
      if (domainDrifted) {
        onLog(`🔒 TTC tự đổi bộ lọc sang site=${artState.selectedDomain} — khóa lại về site=${resolvedSiteId} (${resolvedHost})...`);
      }
      await page.goto(targetArticlesUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(800);
      artState = await readArticlesState();
      if (!capturedBanner && artState.banners.length) {
        capturedBanner = artState.banners.join(' | ');
        onLog(`Thông báo TTC Studio: ${capturedBanner.slice(0, 220)}`);
      }
    }

    // Retry loading All Articles strictly ON THE SELECTED SITE ONLY!
    // NEVER fall back to domain=all (which mixes in drafts/articles from other domains in the same TTC account!).
    const seriesQDomain = qDomain;
    const tryUrls = [targetArticlesUrl, targetArticlesUrl];
    for (let attempt = 0; !skipUrlImport && artState.draftCount === 0 && attempt < tryUrls.length; attempt++) {
      await clearClientFiltersIfNeeded();
      await page.waitForTimeout(300);
      artState = await readArticlesState();
      if (artState.draftCount > 0) break;

      const uTry = tryUrls[attempt];
      onLog(`Chưa thấy Draft trên site ${resolvedHost || resolvedSiteId} (lần ${attempt + 1}) — tải lại All Articles sau 2s...`);
      await page.waitForTimeout(2000);
      await page.goto(uTry, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1200);
      artState = await readArticlesState();
      if (!capturedBanner && artState.banners.length) {
        capturedBanner = artState.banners.join(' | ');
        onLog(`Thông báo TTC Studio: ${capturedBanner.slice(0, 220)}`);
      }
    }

    // Fallback: if TTC's server-side URL importer returned 0 drafts (e.g. Cloudflare/anti-bot blocked TTC's IP),
    // automatically publish the chapters Reel Studio already scraped locally via "+ Write Article" (Save as Draft)!
    let createdViaWriteArticle = 0;
    let alreadyOnSiteFlag = false;
    const createdExactTitles = [];
    const tryWriteArticleFallback = async () => {
      const localChapters = loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters);
      if (localChapters.length === 0) return 0;
      const probeKey = localChapters[0].title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 40);
      const alreadyOnSite = probeKey.length >= 12 && (artState.topTitles || []).some((t) => t.replace(/[^a-z0-9]+/g, ' ').includes(probeKey));
      if (alreadyOnSite) {
        alreadyOnSiteFlag = true;
        onLog('⚠️ Bài có cùng tiêu đề đã có sẵn trong All Articles — không tự tạo trùng bằng "+ Write Article".');
        return 0;
      }
      onLog(`🔄 TTC không tự cào được link nguồn (0 draft) — tự động nạp ${localChapters.length} chương đã cào sẵn qua "+ Write Article"...`);
      let createdFallback = 0;
      const writeOne = async (tab, ch) => {
        const newUrl = `${base}/partner/yield/new${qDomain}`;
        await tab.goto(newUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await tab.locator('input[name="title"]').first().waitFor({ state: 'visible', timeout: 15000 });

        // Ensure target domain matches resolvedSiteId
        if (resolvedSiteId) {
          const dSel = tab.locator('select[name="domain"]').first();
          if (await dSel.count()) {
            await dSel.selectOption(resolvedSiteId).catch(() => {});
          }
        }

        await tab.locator('input[name="title"]').first().fill(ch.title);
        const htmlMode = tab.locator('#yield-html-mode').first();
        if (await htmlMode.count() && !(await htmlMode.isChecked().catch(() => false))) {
          await htmlMode.check().catch(() => {});
          await tab.waitForTimeout(150);
        }
        const bodyTa = tab.locator('#yield-body-html, textarea[name="body"]').first();
        await bodyTa.fill(plainTextToSafeHtml(ch.content));
        await bodyTa.evaluate((el) => {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });

        const saveDraftBtn = tab.locator('button[type="submit"][name="status"][value="draft"]').first();
        await saveDraftBtn.waitFor({ state: 'visible', timeout: 10000 });
        await saveDraftBtn.click({ noWaitAfter: true, timeout: 30000 });

        const saveStart = Date.now();
        let savedOk = false;
        let saveErr = '';
        while (Date.now() - saveStart < 45000) {
          const cur = tab.url();
          if (!/\/yield\/new/i.test(cur)) {
            savedOk = true;
            break;
          }
          // Only inspect real submission errors AFTER allowing the POST to start (ignores static yellow moderation notice!)
          if (Date.now() - saveStart >= 1200) {
            const errTxt = await tab.evaluate(() => {
              const els = [...document.querySelectorAll('.alert-danger, .error, .is-error, [role="alert"], .yield-warning')];
              for (const el of els) {
                if (el.hidden || el.closest('[hidden]')) continue;
                const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (!t || t.length < 5) continue;
                // Ignore static informational notices on /partner/yield/new
                if (/no categories yet|subject to ttc studio moderation|no advertising settings are changed|review the article|draft will be saved/i.test(t)) continue;
                if (el.matches('.alert-danger, .error, .is-error, [role="alert"]') || /required|invalid|failed|error|duplicate|unable|cannot|too short|too long|forbidden|denied|already exists/i.test(t)) {
                  return t.slice(0, 180);
                }
              }
              return '';
            }).catch(() => '');
            if (errTxt) {
              saveErr = errTxt;
              break;
            }
          }
          await tab.waitForTimeout(250);
        }
        if (!savedOk) throw new Error(saveErr || 'không chuyển trang sau khi lưu');
      };
      // Mở vài tab cùng lúc. Thứ tự lưu không quan trọng: số chương được gán lại ở bước nối chương.
      const queue = localChapters.map((ch) => ({ ch }));
      const failed = [];
      const worker = async (tab) => {
        while (queue.length > 0) {
          const job = queue.shift();
          try {
            await writeOne(tab, job.ch);
            createdFallback++;
            createdExactTitles.push(job.ch.title);
            onLog(`  ✅ Đã tạo Draft ${createdFallback}/${localChapters.length}: ${job.ch.title.slice(0, 80)}`);
          } catch (err) {
            // Không tự lưu lại: lần trước có thể đã lưu rồi, thử lại sẽ tạo bài trùng.
            failed.push(job.ch.index);
            onLog(`⚠️ Lỗi lưu Draft chương ${job.ch.index}: ${String(err?.message || err).slice(0, 180)}`);
            if (/login|đăng nhập/i.test(tab.url())) break;
          }
        }
      };
      const extra = [];
      try {
        const want = Math.min(WRITE_TABS, localChapters.length);
        while (extra.length < want - 1) {
          const t = await ctx.newPage();
          t.setDefaultTimeout(30000);
          t.on('dialog', (d) => { d.accept().catch(() => {}); });
          extra.push(t);
        }
        await Promise.all([page, ...extra].map(worker));
      } finally {
        for (const t of extra) await t.close().catch(() => {});
      }
      if (failed.length > 0) onLog(`⚠️ Còn thiếu chương ${failed.sort((x, y) => x - y).join(', ')} trên TTC Studio.`);
      return createdFallback;
    };

    // Snapshot exact NEWLY created draft IDs (those NOT present in beforeDraftIds!).
    // Guarantees we ONLY publish & link THIS story's exact chapters — never old drafts or neighboring stories!
    const urlImportReturnedZero = skipUrlImport || /\b0\s+draft\(s\)\s+created/i.test(capturedBanner) || (importResultKind === 'page_error');
    const countNewDraftsOnPage = async () => page.evaluate((oldList) => {
      const oldSet = new Set(oldList);
      const bare = (v) => String(v || '').trim().replace(/^\d+:/, '');
      const cbs = [...document.querySelectorAll('.yield-row-select')].filter((c) => !c.closest('tr')?.hidden);
      return cbs.filter((c) => !oldSet.has(bare(c.value))).length;
    }, [...beforeDraftIds]).catch(() => 0);

    let newDraftsNow = await countNewDraftsOnPage();
    const needWriteFallback = (artState.draftCount === 0 || urlImportReturnedZero || (beforeDraftIds.size > 0 && newDraftsNow === 0))
      && !/already exists|duplicate content/i.test(capturedBanner);
    if (needWriteFallback) {
      createdViaWriteArticle = await tryWriteArticleFallback();
      if (createdViaWriteArticle > 0) {
        if (!skipUrlImport && /\b0\s+draft\(s\)\s+created/i.test(capturedBanner)) {
          _importBlockedHosts.set(siteKeyOf(batch[0]), Date.now() + IMPORT_BLOCK_MS);
        }
        expectedCount = createdViaWriteArticle;
        await page.goto(targetArticlesUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(800);
        artState = await readArticlesState();
        newDraftsNow = await countNewDraftsOnPage();
      }
    }

    if (alreadyOnSiteFlag && createdViaWriteArticle === 0 && newDraftsNow === 0) {
      throw new Error('Truyện này đã có sẵn trên TTC Studio nên không đăng trùng. Nếu muốn đăng lại, hãy xóa bản cũ trong All Articles rồi bấm Đăng TTC.');
    }

    // If still 0 drafts, fail with the EXACT TTC Studio banner / context + screenshot
    if (artState.draftCount === 0) {
      const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
      fs.mkdirSync(path.dirname(errShot), { recursive: true });
      await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
      const bannerTxt = capturedBanner ? ` — TTC báo: "${capturedBanner.slice(0, 240)}"` : '';
      const metaTxt = ` [HTTP ${importPostStatus || '?'}, site=${resolvedSiteId || 'auto'}, rows=${artState.totalRows}, url=${artState.url}]`;
      throw new Error(
        `Không thấy bài Draft nào để Publish sau khi Import${bannerTxt}${metaTxt}. ` +
        'Thường do: (1) link đã từng Import/trùng nội dung, (2) web nguồn chặn TTC Studio cào nội dung, hoặc (3) sai Target website/Site ID.'
      );
    }

    // Strictly match ONLY this story's newly imported Draft rows (never mix with concurrent tabs!).
    // Uses _claimedArticleIds + title/slug token matching inside a tiny fast claim lock.
    const mBannerCreated = capturedBanner.match(/(\d+)\s+draft\(s\)\s+created/i);
    const createdByBanner = mBannerCreated ? Number(mBannerCreated[1]) : 0;
    const strictTargetCount = Math.min(
      20,
      Math.max(1, createdByBanner > 0 ? createdByBanner : expectedCount)
    );
    const hasNeedles = matchNeedles.exactPrefixes.length > 0 || matchNeedles.tokenSets.length > 0;
    const localChaptersForMatch = loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters);
    const targetTotalChapters = Math.max(
      expectedCount,
      localChaptersForMatch.length,
      createdByBanner,
      createdViaWriteArticle
    );
    const localExactTitles = localChaptersForMatch.map((c) => c.title);
    const allExactChapterTitles = [...new Set([...createdExactTitles, ...localExactTitles])];
    // Pick strictly the brand-new Draft IDs created for THIS story (!beforeDraftIds.has(bareId)).
    // Never touch old unrelated drafts sitting on All Articles!
    await clearClientFiltersIfNeeded();
    const pickedInfo = await page.evaluate(({ limit, oldList }) => {
      const oldSet = new Set(oldList);
      const bare = (v) => String(v || '').trim().replace(/^\d+:/, '');
      const allCbs = [...document.querySelectorAll('.yield-row-select')].filter((c) => !c.closest('tr')?.hidden);
      for (const c of allCbs) {
        if (c.checked) {
          c.checked = false;
          c.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      const brandNew = allCbs.filter((c) => !oldSet.has(bare(c.value)));
      const pool = brandNew.length > 0 ? brandNew : [];
      const ordered = [...pool].sort((a, b) => {
        const na = Number(bare(a.value)) || 0;
        const nb = Number(bare(b.value)) || 0;
        return nb - na;
      });
      const chosen = ordered.slice(0, limit);
      const ids = [];
      for (const c of chosen) {
        c.checked = true;
        c.dispatchEvent(new Event('change', { bubbles: true }));
        if (c.value) ids.push(String(c.value).trim());
      }
      return { picked: chosen.length, ids, available: allCbs.length, newAvailable: brandNew.length };
    }, { limit: Math.max(strictTargetCount, newDraftsNow > 0 ? newDraftsNow : strictTargetCount), oldList: [...beforeDraftIds] });

    if (pickedInfo.picked === 0) {
      const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
      fs.mkdirSync(path.dirname(errShot), { recursive: true });
      await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
      const bannerTxt = capturedBanner ? ` — TTC báo: "${capturedBanner.slice(0, 220)}"` : '';
      throw new Error(`Không có bài Draft MỚI nào được tạo cho truyện này trên site ${resolvedHost || resolvedSiteId}${bannerTxt} — đã chặn tuyệt đối không đụng vào ${pickedInfo.available} bản nháp cũ!`);
    }

    onLog(`🔒 Đã lưu & chọn ĐÚNG ${pickedInfo.picked} ID bài mới tạo cho truyện này (bỏ qua ${pickedInfo.available - pickedInfo.newAvailable} bản nháp cũ): ${pickedInfo.ids.map(normBareId).slice(0, 5).join(', ')}${pickedInfo.ids.length > 5 ? '...' : ''}`);

    const targetArticleIds = new Set(pickedInfo.ids.map(String));
    const selectedNow = pickedInfo.picked;
    expectedCount = selectedNow;
    await page.waitForTimeout(400);

    const bulkPubBtn = page.locator('#yield-bulk-submit').or(page.getByRole('button', { name: /Publish selected/i })).first();
    await bulkPubBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    const pubLabel = (await bulkPubBtn.textContent().catch(() => '')).trim();
    const mCnt = pubLabel.match(/\((\d+)\)/);

    if (selectedNow === 0 || !(await bulkPubBtn.isVisible().catch(() => false)) || !(await bulkPubBtn.isEnabled().catch(() => false)) || (mCnt && Number(mCnt[1]) === 0)) {
      const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
      fs.mkdirSync(path.dirname(errShot), { recursive: true });
      await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
      throw new Error(`Không kích hoạt được nút Publish sau khi chọn ${selectedNow} Draft (${pubLabel || 'ẩn'}).`);
    }
    onLog(`Đang bấm "${pubLabel}" (ID: ${[...targetArticleIds].slice(0, 5).join(', ')}${targetArticleIds.size > 5 ? '...' : ''})...`);
    await bulkPubBtn.click({ noWaitAfter: true, timeout: 30000 });

    await page.waitForFunction(
      () => /Bulk\s*Publish|confirmed\s*published/i.test(document.body.innerText) || /Bulk/i.test(location.search),
      undefined,
      { timeout: 180000 }
    );
    // Wait slightly longer after bulk Publish so TTC Studio/WordPress finishes syncing article hashes
    // (prevents SERIES_APPLY_SOURCE_CHANGED during Chapter Links Apply!)
    const settleAfterPubMs = expectedCount >= 5 ? 2800 : 1600;
    await page.waitForTimeout(settleAfterPubMs);
    onLog(`✅ Đã Publish đúng ${expectedCount} bài!`);

    let chap1Url = '';
    const publishedLinks = [];

    // 4. Link Chapters via Chapter Links (if >= 2 chapters) — strictly ONLY this story's articles!
    // Auto-retries ONCE with a fresh Preview if TTC reports SERIES_APPLY_SOURCE_CHANGED.
    if (expectedCount >= 2) {
      const maxSeriesAttempts = 2;
      let seriesDone = false;
      let chapterById = null; // Map(ID bài -> số chương)
      let lastErrMsg = '';
      let lastOutcome = 'timeout';

      for (let seriesAttempt = 1; seriesAttempt <= maxSeriesAttempts; seriesAttempt++) {
        if (seriesAttempt > 1) {
          onLog('🔄 Phát hiện SERIES_APPLY_SOURCE_CHANGED — chờ 5s cho bài ổn định rồi tự tạo Preview & nối chương lại (lần 2)...');
          await page.waitForTimeout(5000);
        }

        await page.goto(`${base}/partner/yield/series${seriesQDomain}`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(900);

        const rowCheckboxes = page.locator('input[name="articles"][type="checkbox"]');
        await rowCheckboxes.first().waitFor({ state: 'visible', timeout: 15000 });
        const totalRows = await rowCheckboxes.count();

        // Match EXACT article IDs we just published — NEVER fall back to top_n when concurrent tabs run!
        let seriesPick = { mode: 'none', picked: 0, values: [] };
        for (let sTry = 1; sTry <= 3; sTry++) {
          seriesPick = await page.evaluate(({ ids, maxCount, allowTopN }) => {
            const cbs = [...document.querySelectorAll('input[name="articles"][type="checkbox"]')];
            for (const c of cbs) {
              if (c.checked) {
                c.checked = false;
                c.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }
            // All Articles uses "siteId:articleId" (e.g. "295:1218033") while Series uses plain "articleId" ("1218033")!
            const normId = (v) => String(v || '').trim().replace(/^\d+:/, '');
            const idSet = new Set(ids.map((v) => String(v || '').trim()));
            const bareIdSet = new Set(ids.map(normId).filter(Boolean));
            let matched = [];
            if (idSet.size > 0) {
              matched = cbs.filter((c) => {
                const raw = String(c.value || '').trim();
                const bare = normId(raw);
                const dataId = String(c.closest('tr')?.getAttribute('data-article-id') || '').trim();
                return idSet.has(raw) || bareIdSet.has(bare) || (dataId && (idSet.has(dataId) || bareIdSet.has(normId(dataId))));
              });
            }
            let mode = 'exact_id';
            if (matched.length === 0) {
              return { mode: 'missing_exact', picked: 0, values: [] };
            }
            if (matched.length > maxCount) {
              matched = matched.slice(0, maxCount);
            }
            for (const c of matched) {
              c.checked = true;
              c.dispatchEvent(new Event('change', { bubbles: true }));
            }
            return { mode, picked: matched.length, values: matched.map((c) => String(c.value || '').trim()) };
          }, { ids: [...targetArticleIds], maxCount: expectedCount });

          if (seriesPick.picked > 0) break;
          if (sTry < 3) {
            await page.waitForTimeout(1800);
            await page.goto(`${base}/partner/yield/series${seriesQDomain}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
            await rowCheckboxes.first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
          }
        }
        if (seriesPick.picked === 0) {
          throw new Error(`Không tìm thấy đúng ID bài vừa đăng (${[...targetArticleIds].slice(0, 5).join(', ')}) trên trang Series — đã hủy nối chương để TUYỆT ĐỐI không gộp lẫn truyện khác!`);
        }

        if (seriesPick.mode === 'exact_id') {
          onLog(`✅ Đã khóa chọn đúng ${seriesPick.picked} chương theo ID bài vừa đăng (không gộp lẫn truyện khác)!`);
        } else {
          onLog(`Đang chọn đúng ${seriesPick.picked} chương mới nhất để nối Chapter Links (tổng bảng: ${totalRows})...`);
        }

        // Gán số chương cho từng bài theo ID, dựa trên tên hoặc nội dung thật của bài.
        if (localChaptersForMatch.length >= 2) {
          if (!chapterById) {
            const rows = await page.evaluate((values) => {
              const want = new Set(values);
              return [...document.querySelectorAll('input[name="articles"][type="checkbox"]')]
                .filter((c) => want.has(String(c.value || '').trim()))
                .map((c) => ({ id: String(c.value).trim(), text: c.closest('tr')?.innerText || '' }));
            }, seriesPick.values);
            chapterById = await resolveArticleChapters({
              rows,
              chapters: loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters, true),
              fetchText: async (id) => {
                if (!resolvedHost) return '';
                const r = await ctx.request.get(`https://${resolvedHost}/${normBareId(id)}-x?rs=${Date.now()}`, { timeout: 20000 });
                return r.ok() ? r.text() : '';
              },
            });
            if (!chapterById) {
              throw new Error(`Đã đăng ${expectedCount} bài nhưng không xác định chắc được bài nào là chương mấy — chưa nối chương để tránh loạn thứ tự. Hãy nối tay trong TTC Studio.`);
            }
          }
          const applied = await page.evaluate((pairs) => {
            const want = new Map(pairs);
            let ok = 0;
            for (const cb of document.querySelectorAll('input[name="articles"][type="checkbox"]')) {
              const v = String(cb.value || '').trim();
              if (!want.has(v)) continue;
              const inp = cb.closest('tr')?.querySelector(`input[name="order_${v}"], input[type="number"]`);
              if (!inp) continue;
              inp.value = String(want.get(v));
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new Event('change', { bubbles: true }));
              ok++;
            }
            return ok;
          }, [...chapterById]);
          if (applied === chapterById.size) onLog(`🔢 Đã gán đúng số thứ tự cho ${applied} chương.`);
          else onLog(`⚠️ Chỉ gán được số thứ tự cho ${applied}/${chapterById.size} chương (không thấy ô số chương trên trang nối chương).`);
        }

        let finalTitle = String(storyTitle || '').trim();
        if (!finalTitle) {
          const firstRowText = await quickText(page, 'table tbody tr');
          finalTitle = firstRowText.split(/\r?\n/)[0].replace(/#\d+.*$/, '').trim().slice(0, 120) || 'Story';
        }

        const seriesTitleInp = page.locator('input[name="series_title"]').first();
        await seriesTitleInp.waitFor({ state: 'visible', timeout: 10000 });
        await seriesTitleInp.fill(finalTitle);
        onLog(`Điền Series title: "${finalTitle}"`);

        const previewBtn = page.getByRole('button', { name: /Preview chapter links/i }).first();
        await previewBtn.click({ noWaitAfter: true, timeout: 30000 });
        await page.waitForURL(/\/series\/preview/i, { timeout: 90000 });
        await page.waitForTimeout(900);

        // Extract exact published Chapter 1 URL from Preview table's URL column
        // IMPORTANT: (?![\d]) prevents matching "chapter-10" / "chapter-11" as Chapter 1!
        publishedLinks.length = 0;
        const linksOnPreview = await page.locator('table tbody tr a[href^="http"]').evaluateAll((els) => els.map((a) => a.href));
        for (const u of linksOnPreview) {
          if (!publishedLinks.includes(u)) publishedLinks.push(u);
        }
        const hostMatchedLinks = resolvedHost
          ? publishedLinks.filter((u) => {
              try { return new URL(u).hostname.toLowerCase() === resolvedHost; } catch { return false; }
            })
          : publishedLinks;
        if (resolvedHost && hostMatchedLinks.length === 0 && publishedLinks.length > 0) {
          throw new Error(`Không có Link nào thuộc đúng domain đích "${resolvedHost}" trong bảng Preview (${publishedLinks[0]}) — đã hủy để không gắn nhầm site khác!`);
        }
        const pickFrom = resolvedHost ? hostMatchedLinks : publishedLinks;
        const notLaterChap = (u) => !/(?:chapter|part|chuong|phan)[-_]?(?:[2-9]|\d{2,})(?![\d])/i.test(u);
        const firstLocalCh = localChaptersForMatch[0] || null;
        const ch1SlugHint = (() => {
          try {
            const p = new URL(firstLocalCh?.url || '').pathname.split('/').filter(Boolean).pop() || '';
            return p.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          } catch { return ''; }
        })();
        const ch1TitleSlug = normMatchText(firstLocalCh?.title || storyTitle || '').replace(/\s+/g, '-');
        const matchesFirstChapter = (u) => {
          if (!notLaterChap(u)) return false;
          const lu = String(u || '').toLowerCase();
          if (ch1SlugHint && ch1SlugHint.length >= 10 && lu.includes(ch1SlugHint.slice(0, 36))) return true;
          if (ch1TitleSlug && ch1TitleSlug.length >= 10 && lu.includes(ch1TitleSlug.slice(0, 36))) return true;
          return false;
        };
        const idInUrl = (u) => (String(u).match(/\/(\d{4,})(?:-|$|\?)/) || [])[1] || '';
        const noById = new Map([...(chapterById || [])].map(([id, no]) => [normBareId(id), no]));
        const firstNo = Math.min(...noById.values());
        chap1Url = pickFrom.find((u) => noById.size > 0 && noById.get(idInUrl(u)) === firstNo)
          || pickFrom.find((u) => /chapter[-_]?1(?![\d])/i.test(u))
          || pickFrom.find((u) => /part[-_]?1(?![\d])/i.test(u))
          || pickFrom.find(matchesFirstChapter)
          || pickFrom.find(notLaterChap)
          || pickFrom[0] || '';
        if (resolvedHost && chap1Url) {
          let gotHost = '';
          try { gotHost = new URL(chap1Url).hostname.toLowerCase(); } catch {}
          if (gotHost && gotHost !== resolvedHost) {
            throw new Error(`Phát hiện Link Chap 1 trả về SAI domain (${gotHost} ≠ ${resolvedHost}) — đã hủy để không gắn nhầm bài từ site khác!`);
          }
        }
        onLog(`✅ Đã lấy Link Chương 1 (${resolvedHost || 'site'}): ${chap1Url || '(chưa thấy)'}`);
        if (chap1Url && noById.get(idInUrl(chap1Url)) !== 1 && !/chapter[-_]?1(?![\d])|part[-_]?1(?![\d])/i.test(chap1Url)) {
          onLog(`⚠️ Lưu ý: lượt này chỉ khớp được ${expectedCount} bản nháp còn lại (link đầu là ${chap1Url}) — nếu là đăng lại bài đã dở trên TTC, hãy tạo job mới hoặc xóa các chương dở trên TTC để nối đủ từ Chapter 1.`);
        }

        const applyBtn = page.getByRole('button', { name: /Apply navigation/i });
        await applyBtn.waitFor({ state: 'visible', timeout: 15000 });
        onLog(`Đang bấm "Apply navigation"...`);
        await applyBtn.click({ noWaitAfter: true, timeout: 30000 });

        const applyStart = Date.now();
        const maxApplyWaitMs = 180000;
        let lastProgMsg = '';
        let applyOutcome = 'timeout';
        let applyMsg = '';

        while (Date.now() - applyStart < maxApplyWaitMs) {
          const st = await page.evaluate(() => {
            const url = location.href || '';
            const search = location.search || '';
            const hasPass = Boolean(document.querySelector('input[type="password"]'));
            const progEl = document.getElementById('yield-series-progress');
            const progHidden = progEl ? progEl.hidden : true;
            const progCls = progEl ? String(progEl.className || '') : '';
            const progTxt = progEl ? (progEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
            const bodyTxt = document.body?.innerText || '';
            return { url, search, hasPass, progHidden, progCls, progTxt, bodyHasDone: /DONE\s*[:✓✔]|chapters\s+linked|chapter\s+links\s+applied|applied\s+and\s+verified|chapter\s+links\s+updated/i.test(bodyTxt) };
          }).catch(() => ({ url: page.url(), search: '', hasPass: false, progHidden: true, progCls: '', progTxt: '', bodyHasDone: false }));

          if (st.hasPass || /\/login/i.test(st.url)) {
            applyOutcome = 'login_expired';
            applyMsg = 'Phiên đăng nhập TTC Studio đã hết hạn khi nối chương.';
            break;
          }
          if (st.progTxt && !st.progHidden && st.progTxt !== lastProgMsg) {
            lastProgMsg = st.progTxt;
            onLog(`TTC Chapter Links: ${st.progTxt.slice(0, 220)}`);
          }
          if (
            /DONE/i.test(st.search)
            || (/DONE\s*[:✓✔]|chapters\s+linked|chapter\s+links\s+applied|applied\s+and\s+verified|chapter\s+links\s+updated/i.test(st.progTxt) && !st.progCls.includes('warning'))
            || (st.bodyHasDone && !/\/series\/preview/i.test(st.url))
          ) {
            applyOutcome = 'done';
            applyMsg = st.progTxt;
            break;
          }
          if (
            (!st.progHidden && st.progCls.includes('warning') && st.progTxt)
            || /chapter operation paused|resume paused|review required|unexpected batch progress|batch exceeded|not confirmed/i.test(st.progTxt)
          ) {
            applyMsg = st.progTxt || 'TTC Studio báo lỗi khi nối chương.';
            const mPart = applyMsg.match(/Applied\s+(\d+)\s*\/\s*(\d+)/i);
            applyOutcome = (mPart && Number(mPart[1]) > 0 && /review required/i.test(applyMsg)) ? 'partial' : 'error';
            break;
          }
          await page.waitForTimeout(1000);
        }

        lastOutcome = applyOutcome;
        lastErrMsg = applyMsg || lastProgMsg;

        if (applyOutcome === 'done') {
          onLog('✅ Đã nối Chapter Links xong!');
          if (chap1Url && noById.size > 1) {
            const want = [...noById].sort((x, y) => x[1] - y[1]).map((x) => x[0]).join(',');
            let got = '';
            for (let k = 0; k < 3 && got !== want; k++) {
              if (k > 0) await page.waitForTimeout(2500);
              const r = await ctx.request.get(`${chap1Url}${chap1Url.includes('?') ? '&' : '?'}rs=${Date.now()}`, { timeout: 15000 }).catch(() => null);
              const h = r && r.ok() ? await r.text().catch(() => '') : '';
              for (const m of h.matchAll(/<(ol|ul)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
                const ids = [...m[2].matchAll(/href=["'][^"']*\/(\d{4,})-/gi)].map((x) => x[1]).filter((x) => noById.has(x));
                if (ids.length === noById.size) { got = ids.join(','); break; }
              }
            }
            if (got === want) onLog(`✅ Đã mở lại trang thật để kiểm tra: ${noById.size} chương đúng thứ tự.`);
            else if (got) onLog(`⚠️ Trang đã đăng đang hiện SAI thứ tự chương — hãy kiểm tra: ${chap1Url}`);
            else onLog('ℹ️ Chưa đọc được mục lục trên trang đã đăng để kiểm tra lại thứ tự.');
          }
          seriesDone = true;
          break;
        }
        if (applyOutcome === 'partial') {
          const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
          fs.mkdirSync(path.dirname(errShot), { recursive: true });
          await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
          onLog(`⚠️ TTC nối chương một phần (giữ nguyên Link Chap 1 đã publish): ${applyMsg.slice(0, 240)}`);
          return {
            ok: true,
            partial: true,
            warning: applyMsg.slice(0, 240),
            chap1Url,
            publishedLinks,
            count: expectedCount,
          };
        }
        if (applyOutcome === 'login_expired') {
          const err = new Error(applyMsg);
          if (!_retriedLogin) err.code = 'TTC_LOGIN_EXPIRED';
          throw err;
        }
        // Retry ONCE if TTC reported SERIES_APPLY_SOURCE_CHANGED (freshly published articles still syncing)
        if (seriesAttempt < maxSeriesAttempts && /SERIES_APPLY_SOURCE_CHANGED/i.test(applyMsg)) {
          continue;
        }
        break;
      }

      if (!seriesDone) {
        const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
        fs.mkdirSync(path.dirname(errShot), { recursive: true });
        await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
        const chapHint = chap1Url ? ` (Link Chap 1 đã publish: ${chap1Url})` : '';
        if (lastOutcome === 'error') {
          throw new Error(`TTC Studio dừng khi nối Chapter Links: ${lastErrMsg.slice(0, 240)}${chapHint}`);
        }
        throw new Error(`TTC Studio chờ quá 180s ở bước Apply navigation${lastErrMsg ? ` (cuối: "${lastErrMsg.slice(0, 180)}")` : ''}${chapHint}`);
      }
    } else {
      // Single-article publish: strictly locate OUR article row (by claimed ID + resolvedHost), NEVER blind row #1!
      await page.goto(targetArticlesUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(700);
      const singleHref = await page.evaluate(({ ids, wantHost, exactPrefixes }) => {
        const normId = (v) => String(v || '').trim().replace(/^\d+:/, '');
        const idSet = new Set(ids.map((v) => String(v || '').trim()));
        const bareIdSet = new Set(ids.map(normId).filter(Boolean));
        const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
        const rows = [...document.querySelectorAll('table tbody tr')];
        const okHost = (href) => {
          if (!wantHost) return true;
          try { return new URL(href).hostname.toLowerCase() === wantHost; } catch { return false; }
        };
        for (const tr of rows) {
          const links = [...tr.querySelectorAll('a[href^="http"]')].map((a) => a.href).filter(okHost);
          if (links.length === 0) continue;
          const rowId = String(tr.querySelector('input[value]')?.value || '').trim();
          const bareRowId = normId(rowId);
          const rowTxt = norm(tr.innerText || '');
          const hrefMatch = idSet.size > 0 && (
            (rowId && (idSet.has(rowId) || bareIdSet.has(bareRowId)))
            || [...bareIdSet].some((id) => tr.querySelector(`a[href*="/${id}"]`))
          );
          const titleMatch = exactPrefixes.some((p) => p.length >= 16 && rowTxt.includes(p.slice(0, 36)));
          if (hrefMatch || titleMatch) {
            return links[0];
          }
        }
        return '';
      }, { ids: [...targetArticleIds], wantHost: resolvedHost, exactPrefixes: matchNeedles.exactPrefixes }).catch(() => '');
      if (singleHref) {
        chap1Url = singleHref;
        publishedLinks.push(singleHref);
      } else {
        throw new Error(`Đã Publish 1 bài nhưng không tìm thấy Link hợp lệ thuộc domain "${resolvedHost || 'site đích'}" khớp tiêu đề truyện — đã chặn không lấy nhầm bài khác!`);
      }
    }

    const explicitWrongChap = (u) => {
      const s = String(u || '').toLowerCase();
      if (!s) return false;
      if (/(?:chapter|part|chuong|phan)[-_]?1(?![\d])/i.test(s)) return false;
      return /(?:chapter|part|chuong|phan)[-_]?(?:[2-9]|\d{2,})(?![\d])/i.test(s);
    };
    const missingChapter1 = Boolean(
      targetTotalChapters >= 2
      && chap1Url
      && explicitWrongChap(chap1Url)
      // Có trang chỉ đăng từ phần 2 (phần 1 nằm ở caption): đăng đủ số link nguồn thì không phải thiếu.
      && !(extractChapterNumFromUrl(batch[0]) > 1 && !isTreeIq && expectedCount >= batch.length)
    );
    const isPartialResult = Boolean(
      (targetTotalChapters >= 2 && expectedCount < targetTotalChapters)
      || missingChapter1
    );
    return {
      ok: true,
      partial: isPartialResult,
      chap1Url,
      publishedLinks,
      count: expectedCount,
      expectedCount: targetTotalChapters,
    };
  } finally {
    // Release claimed Draft/Series IDs cleanly
    for (const id of claimedIds) {
      _claimedArticleIds.delete(id);
    }
    // Close only this article's tab so the shared warm Chrome session stays ready for concurrent/next articles!
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    scheduleSharedIdleClose();
  }
}
