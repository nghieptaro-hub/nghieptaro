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

// Global FIFO mutex so multiple concurrent TTC publish requests never collide
// on ttc-profile, "Select visible drafts", or "Chapter Links" top-N checkboxes.
let _ttcChain = Promise.resolve();
let _ttcPending = 0;
let _ttcActive = false;

export function getTtcQueueStatus() {
  return {
    active: _ttcActive,
    queued: Math.max(0, _ttcPending - (_ttcActive ? 1 : 0)),
    total: _ttcPending,
  };
}

export async function enqueueTtcTask(fn, onLog = () => {}) {
  _ttcPending++;
  const waitingAhead = _ttcPending - 1;
  if (waitingAhead > 0) {
    onLog(`⏳ Đang xếp hàng TTC Studio (vị trí #${waitingAhead + 1}, chờ ${waitingAhead} bài phía trước để không bị lẫn chương)...`);
  }
  let release;
  const prev = _ttcChain;
  _ttcChain = new Promise((res) => { release = res; });
  await prev;
  _ttcActive = true;
  try {
    return await fn();
  } finally {
    _ttcActive = false;
    _ttcPending = Math.max(0, _ttcPending - 1);
    release();
  }
}

// Warm reusable headless Chrome context so consecutive TTC publishes skip 5–8s startup each time!
let _sharedTtcCtx = null;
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
  if (c) {
    await c.close().catch(() => {});
  }
}

function scheduleSharedIdleClose() {
  clearSharedIdleTimer();
  if (_ttcPending > 1) return; // more articles right behind in queue — keep Chrome warm!
  _sharedTtcIdleTimer = setTimeout(() => {
    if (!_ttcActive && _ttcPending === 0) {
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
}

export async function openTtcLogin({
  portalUrl = 'https://cms.ttcnetwork.site',
  onLog = () => {},
  onAuthChange = () => {},
} = {}) {
  if (_ttcActive || _ttcPending > 0) {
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
  }, onLog);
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
  }, onLog);
}

export async function publishToTtcStudio({
  chapterUrls,
  storyTitle = '',
  scrapedJsonPath = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
  cmsEmail = '',
  cmsPassword = '',
  maxChapters = 20,
  headless = true,
  onStart = () => {},
  onLog = () => {},
}) {
  if (!Array.isArray(chapterUrls) || chapterUrls.length === 0) {
    throw new Error('Không có link chương nào để nạp vào TTC Studio.');
  }
  return enqueueTtcTask(async () => {
    try { onStart(); } catch {}
    try {
      return await _publishToTtcStudioInner({
        chapterUrls,
        storyTitle,
        scrapedJsonPath,
        portalUrl,
        siteId,
        cmsEmail,
        cmsPassword,
        maxChapters,
        headless,
        onLog,
      });
    } catch (err) {
      // If session expired mid-run and user saved CMS Email/Password, auto re-login and retry ONCE!
      if (err && err.code === 'TTC_LOGIN_EXPIRED' && cmsEmail && cmsPassword) {
        onLog('🔄 Tự động đăng nhập lại TTC Studio và chạy tiếp bài này...');
        return await _publishToTtcStudioInner({
          chapterUrls,
          storyTitle,
          scrapedJsonPath,
          portalUrl,
          siteId,
          cmsEmail,
          cmsPassword,
          maxChapters,
          headless,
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
      // Only prepend sourceUrl if chapter URLs don't already start with it (e.g. TreeIQ sometimes lists chapter-2 first)
      if (data?.sourceUrl && chs.length > 0 && chs[0]?.url && !String(chs[0].url).includes(String(data.sourceUrl).split('#')[0])) {
        pushUrl(fallbackFirstUrl || data.finalUrl || data.sourceUrl);
      } else if (fallbackFirstUrl && chs.length > 0 && chs[0]?.url && /chapter[-_/\s]*2\b/i.test(String(chs[0].url))) {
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

function loadScrapedChaptersForFallback(jsonPath, maxChapters = 20) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return [];
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    const chs = Array.isArray(data?.chapters) ? data.chapters : [];
    const cap = Math.max(1, Math.min(20, Number(maxChapters) || 20));
    return chs
      .map((ch, idx) => ({
        index: ch.index || idx + 1,
        title: String(ch.title || `${data?.title || 'Story'} — Chapter ${idx + 1}`).replace(/\s+/g, ' ').trim().slice(0, 180),
        content: String(ch.content || ch.text || '').trim(),
      }))
      .filter((ch) => ch.content.length >= 150)
      .slice(0, cap);
  } catch {
    return [];
  }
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

async function _publishToTtcStudioInner({
  chapterUrls,
  storyTitle = '',
  scrapedJsonPath = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
  cmsEmail = '',
  cmsPassword = '',
  maxChapters = 20,
  headless = true,
  onLog = () => {},
  _retriedLogin = false,
}) {
  const isTreeIq = chapterUrls.length === 1 && /treeiq\.biz/i.test(chapterUrls[0]);
  const batch = chapterUrls.slice(0, 20);
  const base = normalizeBase(portalUrl);
  const domainQuery = siteId ? `?domain=${encodeURIComponent(String(siteId).trim())}` : '';

  let ctx = null;
  let page = null;
  let reused = false;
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

    // Select Target website dropdown (exact name="domain")
    let resolvedSiteId = String(siteId || '').trim();
    const domainSel = page.locator('select[name="domain"]').first();
    if (await domainSel.count()) {
      const opts = await domainSel.locator('option').evaluateAll((els) => els.map((o) => ({ v: o.value, t: (o.textContent || '').trim() })));
      const realOpts = opts.filter((o) => o.v && o.v !== 'all');
      if (resolvedSiteId) {
        const hit = realOpts.find((o) => o.v === resolvedSiteId || o.t.toLowerCase().includes(resolvedSiteId.toLowerCase()));
        if (hit) {
          await domainSel.selectOption(hit.v).catch(() => {});
          resolvedSiteId = hit.v;
          onLog(`Site đích: ${hit.t} (ID: ${hit.v})`);
        } else if (realOpts[0]?.v) {
          await domainSel.selectOption(realOpts[0].v).catch(() => {});
          resolvedSiteId = realOpts[0].v;
          onLog(`Không thấy site ID "${siteId}" — tự dùng: ${realOpts[0].t} (ID: ${realOpts[0].v})`);
        }
      } else if (realOpts[0]?.v) {
        resolvedSiteId = realOpts[0].v;
        onLog(`Site đích: ${realOpts[0].t} (ID: ${realOpts[0].v})`);
      }
    }
    const qDomain = resolvedSiteId ? `?domain=${encodeURIComponent(resolvedSiteId)}` : '';
    let expectedCount = batch.length;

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
      const preErr = await page.locator('[data-yield-import-feedback].is-error, [data-yield-import-count].is-error').first().innerText().catch(() => '');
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
        const inlineErr = await page.locator('[data-yield-import-feedback].is-error, [data-yield-import-count].is-error').first().innerText().catch(() => '');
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
          const inlineErr2 = await page.locator('[data-yield-import-feedback].is-error, .yield-warning, [role="alert"]').first().innerText().catch(() => '');
          throw new Error(`Không gửi được form Import lên TTC Studio${inlineErr2 ? `: ${inlineErr2.replace(/\s+/g, ' ').trim().slice(0, 180)}` : ' (trình duyệt không tạo được POST /partner/yield/import).'}`);
        }
      }
      return cleanUrls.length;
    };

    // 2. Import Drafts (TreeIQ -> discover chapters via widget if present; otherwise fall back cleanly to scraped URLs / source_urls!)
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
    let importResultKind = 'timeout';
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
        const failMatch = /import\s+failed|could not import|failed to import|unable to import|0\s+draft\(s\)\s+created|invalid https/i.test(txt);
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
      const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
      await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
      const banner = await page.evaluate(() => {
        const els = [...document.querySelectorAll('.yield-warning, .yield-notice, .alert, .error, [role="alert"], [data-yield-import-feedback]')];
        const msgs = els.map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter((s) => s.length > 4 && !/Paste an article URL to start/i.test(s));
        return msgs.slice(0, 2).join(' | ');
      }).catch(() => '');
      const statusPart = importPostStatus ? ` [HTTP ${importPostStatus}]` : (importPostSent ? ' [đã gửi POST, chưa có phản hồi]' : ' [chưa gửi được POST]');
      throw new Error(`TTC Studio không chuyển trang sau khi bấm Import${statusPart}${banner ? `: ${banner.slice(0, 220)}` : ` (URL: ${page.url()}).`}`);
    }
    await page.waitForTimeout(1500);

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

    // If we aren't even on All Articles table (or redirected to a different page), navigate explicitly
    if (!artState.hasSelectBtn && artState.draftCount === 0) {
      await page.goto(targetArticlesUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1500);
      artState = await readArticlesState();
      if (!capturedBanner && artState.banners.length) {
        capturedBanner = artState.banners.join(' | ');
        onLog(`Thông báo TTC Studio: ${capturedBanner.slice(0, 220)}`);
      }
    }

    // Retry loading All Articles in case newly imported drafts appear slightly after redirect or were hidden by filters
    let seriesQDomain = qDomain;
    const tryUrls = [targetArticlesUrl, targetArticlesUrl];
    if (resolvedSiteId) {
      tryUrls.push(`${base}/partner/yield?tab=articles&domain=all`);
    }
    for (let attempt = 0; artState.draftCount === 0 && attempt < tryUrls.length; attempt++) {
      await clearClientFiltersIfNeeded();
      await page.waitForTimeout(300);
      artState = await readArticlesState();
      if (artState.draftCount > 0) break;

      const uTry = tryUrls[attempt];
      const isAllFallback = uTry.includes('domain=all');
      onLog(isAllFallback
        ? 'Chưa thấy Draft ở site đã chọn — kiểm tra thêm "All assigned websites"...'
        : `Chưa thấy Draft trên trang (lần ${attempt + 1}) — tải lại All Articles sau 2s...`);
      await page.waitForTimeout(2000);
      await page.goto(uTry, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1200);
      artState = await readArticlesState();
      if (!capturedBanner && artState.banners.length) {
        capturedBanner = artState.banners.join(' | ');
        onLog(`Thông báo TTC Studio: ${capturedBanner.slice(0, 220)}`);
      }
      if (isAllFallback && artState.draftCount > 0) {
        seriesQDomain = '';
        onLog(`✅ Thấy ${artState.draftCount} Draft trong "All assigned websites" (có thể site đích mặc định khác với cấu hình).`);
      }
    }

    // Fallback: if TTC's server-side URL importer returned 0 drafts (e.g. Cloudflare/anti-bot blocked TTC's IP),
    // automatically publish the chapters Reel Studio already scraped locally via "+ Write Article" (Save as Draft)!
    if (artState.draftCount === 0 && !/already exists|duplicate content/i.test(capturedBanner)) {
      const localChapters = loadScrapedChaptersForFallback(scrapedJsonPath, maxChapters);
      if (localChapters.length > 0) {
        const probeKey = localChapters[0].title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 40);
        const alreadyOnSite = probeKey.length >= 12 && (artState.topTitles || []).some((t) => t.replace(/[^a-z0-9]+/g, ' ').includes(probeKey));
        if (alreadyOnSite) {
          onLog('⚠️ Bài có cùng tiêu đề đã có sẵn trong All Articles — không tự tạo trùng bằng "+ Write Article".');
        } else {
          onLog(`🔄 TTC không tự cào được link nguồn (0 draft) — tự động nạp ${localChapters.length} chương đã cào sẵn qua "+ Write Article"...`);
          let createdFallback = 0;
          for (let ci = 0; ci < localChapters.length; ci++) {
            const ch = localChapters[ci];
            const newUrl = `${base}/partner/yield/new${qDomain}`;
            await page.goto(newUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.locator('input[name="title"]').first().waitFor({ state: 'visible', timeout: 15000 });

            // Ensure target domain matches resolvedSiteId
            if (resolvedSiteId) {
              const dSel = page.locator('select[name="domain"]').first();
              if (await dSel.count()) {
                await dSel.selectOption(resolvedSiteId).catch(() => {});
              }
            }

            await page.locator('input[name="title"]').first().fill(ch.title);
            const htmlMode = page.locator('#yield-html-mode').first();
            if (await htmlMode.count() && !(await htmlMode.isChecked().catch(() => false))) {
              await htmlMode.check().catch(() => {});
              await page.waitForTimeout(150);
            }
            const bodyTa = page.locator('#yield-body-html, textarea[name="body"]').first();
            await bodyTa.fill(plainTextToSafeHtml(ch.content));
            await bodyTa.evaluate((el) => {
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            });

            const saveDraftBtn = page.locator('button[type="submit"][name="status"][value="draft"]').first();
            await saveDraftBtn.waitFor({ state: 'visible', timeout: 10000 });
            await saveDraftBtn.click({ noWaitAfter: true, timeout: 30000 });

            const saveStart = Date.now();
            let savedOk = false;
            let saveErr = '';
            while (Date.now() - saveStart < 45000) {
              const cur = page.url();
              if (!/\/yield\/new/i.test(cur)) {
                savedOk = true;
                break;
              }
              const errTxt = await page.locator('.yield-warning, .alert-danger, [role="alert"]').first().innerText().catch(() => '');
              if (errTxt && errTxt.trim().length > 4 && !/no categories yet/i.test(errTxt)) {
                saveErr = errTxt.replace(/\s+/g, ' ').trim().slice(0, 180);
                break;
              }
              await page.waitForTimeout(600);
            }
            if (!savedOk) {
              onLog(`⚠️ Lỗi lưu Draft chương ${ci + 1}/${localChapters.length}${saveErr ? `: ${saveErr}` : ' (không chuyển trang sau khi lưu)'}`);
              break;
            }
            createdFallback++;
            onLog(`  ✅ Đã tạo Draft ${createdFallback}/${localChapters.length}: ${ch.title.slice(0, 80)}`);
          }

          if (createdFallback > 0) {
            expectedCount = createdFallback;
            await page.goto(targetArticlesUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForTimeout(1500);
            artState = await readArticlesState();
          }
        }
      }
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

    // Strictly limit selection to ONLY the exact number of chapters imported for THIS story!
    // Never blindly click "Select visible drafts" (which selects up to 20 leftover drafts from OTHER stories).
    const mBannerCreated = capturedBanner.match(/(\d+)\s+draft\(s\)\s+created/i);
    const createdByBanner = mBannerCreated ? Number(mBannerCreated[1]) : 0;
    const strictTargetCount = Math.min(
      20,
      Math.max(1, createdByBanner > 0 ? createdByBanner : expectedCount)
    );
    const actualAvailableDrafts = artState.draftCount;
    const publishCount = Math.min(strictTargetCount, actualAvailableDrafts);

    if (actualAvailableDrafts > strictTargetCount) {
      onLog(`ℹ️ Có ${actualAvailableDrafts} bản nháp trên trang — CHỈ chọn đúng ${publishCount} chương mới nhất của bài này (bỏ qua ${actualAvailableDrafts - publishCount} bài nháp cũ khác)!`);
    } else {
      onLog(`✅ Thấy ${actualAvailableDrafts} bài Draft trên TTC Studio — sẽ chọn đúng ${publishCount} chương.`);
    }
    await clearClientFiltersIfNeeded();

    // Pick the exact `publishCount` newest draft checkboxes (highest numeric article IDs!)
    const pickedInfo = await page.evaluate((limit) => {
      const cbs = [...document.querySelectorAll('.yield-row-select')].filter((c) => !c.closest('tr')?.hidden);
      // First uncheck ALL so nothing from earlier/other stories stays ticked
      for (const c of cbs) {
        if (c.checked) {
          c.checked = false;
          c.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      // Sort descending by numeric article ID if available, otherwise keep DOM order (default ID desc)
      const ranked = cbs.map((c, idx) => {
        const rawVal = String(c.value || '').trim();
        const idNum = /^\d+$/.test(rawVal) ? Number(rawVal) : 0;
        return { c, idx, rawVal, idNum };
      });
      if (ranked.some((r) => r.idNum > 0)) {
        ranked.sort((a, b) => b.idNum - a.idNum || a.idx - b.idx);
      }
      const chosen = ranked.slice(0, limit);
      const ids = [];
      for (const item of chosen) {
        item.c.checked = true;
        item.c.dispatchEvent(new Event('change', { bubbles: true }));
        if (item.rawVal) ids.push(item.rawVal);
      }
      return { picked: chosen.length, ids };
    }, publishCount);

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
    const settleAfterPubMs = expectedCount >= 5 ? 4500 : 2800;
    await page.waitForTimeout(settleAfterPubMs);
    onLog(`✅ Đã Publish đúng ${expectedCount} bài!`);

    let chap1Url = '';
    const publishedLinks = [];

    // 4. Link Chapters via Chapter Links (if >= 2 chapters) — strictly ONLY this story's articles!
    // Auto-retries ONCE with a fresh Preview if TTC reports SERIES_APPLY_SOURCE_CHANGED.
    if (expectedCount >= 2) {
      const maxSeriesAttempts = 2;
      let seriesDone = false;
      let lastErrMsg = '';
      let lastOutcome = 'timeout';

      for (let seriesAttempt = 1; seriesAttempt <= maxSeriesAttempts; seriesAttempt++) {
        if (seriesAttempt > 1) {
          onLog('🔄 Phát hiện SERIES_APPLY_SOURCE_CHANGED — chờ 5s cho bài ổn định rồi tự tạo Preview & nối chương lại (lần 2)...');
          await page.waitForTimeout(5000);
        }

        await page.goto(`${base}/partner/yield/series${seriesQDomain}`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1600);

        const rowCheckboxes = page.locator('input[name="articles"][type="checkbox"]');
        await rowCheckboxes.first().waitFor({ state: 'visible', timeout: 15000 });
        const totalRows = await rowCheckboxes.count();

        // Match EXACT article IDs we just published first so we NEVER mix in chapters from other stories!
        const seriesPick = await page.evaluate(({ ids, maxCount }) => {
          const cbs = [...document.querySelectorAll('input[name="articles"][type="checkbox"]')];
          for (const c of cbs) {
            if (c.checked) {
              c.checked = false;
              c.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
          const idSet = new Set(ids);
          let matched = [];
          if (idSet.size > 0) {
            matched = cbs.filter((c) => idSet.has(String(c.value || '').trim()));
          }
          let mode = 'exact_id';
          if (matched.length === 0) {
            mode = 'top_n';
            matched = cbs.slice(0, maxCount);
          } else if (matched.length > maxCount) {
            matched = matched.slice(0, maxCount);
          }
          for (const c of matched) {
            c.checked = true;
            c.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return { mode, picked: matched.length, values: matched.map((c) => String(c.value || '').trim()) };
        }, { ids: [...targetArticleIds], maxCount: expectedCount });

        if (seriesPick.mode === 'exact_id') {
          onLog(`✅ Đã khóa chọn đúng ${seriesPick.picked} chương theo ID bài vừa đăng (không gộp lẫn truyện khác)!`);
        } else {
          onLog(`Đang chọn đúng ${seriesPick.picked} chương mới nhất để nối Chapter Links (tổng bảng: ${totalRows})...`);
        }

        let finalTitle = String(storyTitle || '').trim();
        if (!finalTitle) {
          const firstRowText = await page.locator('table tbody tr').first().innerText().catch(() => '');
          finalTitle = firstRowText.split(/\r?\n/)[0].replace(/#\d+.*$/, '').trim().slice(0, 120) || 'Story';
        }

        const seriesTitleInp = page.locator('input[name="series_title"]').first();
        await seriesTitleInp.waitFor({ state: 'visible', timeout: 10000 });
        await seriesTitleInp.fill(finalTitle);
        onLog(`Điền Series title: "${finalTitle}"`);

        const previewBtn = page.getByRole('button', { name: /Preview chapter links/i }).first();
        await previewBtn.click({ noWaitAfter: true, timeout: 30000 });
        await page.waitForURL(/\/series\/preview/i, { timeout: 90000 });
        await page.waitForTimeout(1800);

        // Extract exact published Chapter 1 URL from Preview table's URL column
        // IMPORTANT: (?![\d]) prevents matching "chapter-10" / "chapter-11" as Chapter 1!
        publishedLinks.length = 0;
        const linksOnPreview = await page.locator('table tbody tr a[href^="http"]').evaluateAll((els) => els.map((a) => a.href));
        for (const u of linksOnPreview) {
          if (!publishedLinks.includes(u)) publishedLinks.push(u);
        }
        chap1Url = publishedLinks.find((u) => /chapter[-_]?1(?![\d])/i.test(u))
          || publishedLinks.find((u) => /part[-_]?1(?![\d])/i.test(u))
          || publishedLinks[0] || '';
        onLog(`✅ Đã lấy Link Chương 1: ${chap1Url || '(chưa thấy)'}`);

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
      const firstViewHref = await page.locator('table tbody tr').first().locator('a[href^="http"]').first().getAttribute('href').catch(() => '');
      if (firstViewHref) {
        chap1Url = firstViewHref;
        publishedLinks.push(firstViewHref);
      }
    }

    return {
      ok: true,
      chap1Url,
      publishedLinks,
      count: expectedCount,
    };
  } finally {
    // Close only this article's tab so the shared warm Chrome session stays ready for the next article!
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
    scheduleSharedIdleClose();
  }
}
