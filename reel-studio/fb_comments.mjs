import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FB_PROFILE_DIR = path.join(__dirname, 'fb-reader-profile');

function findChromeExe() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

// FIFO mutex so fb-reader-profile is never opened twice concurrently
// + warm reusable headless Chrome context + strict 40s per-task timeout so ONE hung FB Reel
// can NEVER freeze an overnight 400-Reel batch again!
let _fbChain = Promise.resolve();
let _fbPending = 0;
let _fbActive = false;
const _fbWaiters = [];
let _sharedFbCtx = null;
let _sharedFbLaunchPromise = null;
let _sharedFbIdleTimer = null;

function clearFbIdleTimer() {
  if (_sharedFbIdleTimer) {
    clearTimeout(_sharedFbIdleTimer);
    _sharedFbIdleTimer = null;
  }
}

export async function closeSharedFbContext() {
  clearFbIdleTimer();
  const c = _sharedFbCtx;
  _sharedFbCtx = null;
  _sharedFbLaunchPromise = null;
  if (c) {
    await c.close().catch(() => {});
  }
}

function scheduleFbIdleClose() {
  clearFbIdleTimer();
  if (_fbPending > 0 || _fbActive) return;
  _sharedFbIdleTimer = setTimeout(() => {
    if (!_fbActive && _fbPending === 0) {
      closeSharedFbContext().catch(() => {});
    }
  }, 90000);
}

async function getOrLaunchSharedFbContext(headless = true) {
  clearFbIdleTimer();
  if (_sharedFbCtx) {
    try {
      _sharedFbCtx.pages();
      return _sharedFbCtx;
    } catch {
      _sharedFbCtx = null;
    }
  }
  if (_sharedFbLaunchPromise) return _sharedFbLaunchPromise;
  _sharedFbLaunchPromise = (async () => {
    fs.mkdirSync(FB_PROFILE_DIR, { recursive: true });
    const exe = findChromeExe();
    const ctx = await chromium.launchPersistentContext(FB_PROFILE_DIR, {
      executablePath: exe,
      headless,
      viewport: { width: 1280, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    ctx.on('close', () => {
      if (_sharedFbCtx === ctx) _sharedFbCtx = null;
    });
    _sharedFbCtx = ctx;
    return ctx;
  })();
  try {
    return await _sharedFbLaunchPromise;
  } finally {
    _sharedFbLaunchPromise = null;
  }
}

export function getFbQueueStatus() {
  return {
    active: _fbActive,
    queued: Math.max(0, _fbPending - (_fbActive ? 1 : 0)),
    total: _fbPending,
  };
}

export function getFbStatus() {
  const hasProfile = fs.existsSync(path.join(FB_PROFILE_DIR, 'Default'));
  return { profileDir: FB_PROFILE_DIR, hasProfile, queue: getFbQueueStatus() };
}

export function cancelPendingFbTasks(reason = 'Đã hủy quét bình luận FB bởi người dùng.') {
  const dropped = _fbWaiters.splice(0, _fbWaiters.length);
  _fbPending = Math.max(0, _fbPending - dropped.length);
  for (const w of dropped) {
    w.cancelled = true;
    try { w.reject(new Error(reason)); } catch {}
  }
  closeSharedFbContext().catch(() => {});
  return dropped.length;
}

export async function enqueueFbTask(fn, onLog = () => {}) {
  _fbPending++;
  const waitingAhead = _fbPending - 1;
  if (waitingAhead > 0) {
    onLog(`⏳ Đang xếp hàng quét bình luận FB (vị trí #${waitingAhead + 1})...`);
  }
  const waiter = { cancelled: false, reject: () => {} };
  _fbWaiters.push(waiter);
  let release;
  const prev = _fbChain;
  _fbChain = new Promise((res) => { release = res; });
  try {
    await new Promise((resolve, reject) => {
      waiter.reject = reject;
      prev.then(() => {
        if (!waiter.cancelled) resolve();
      });
    });
  } catch (err) {
    release();
    throw err;
  } finally {
    const idx = _fbWaiters.indexOf(waiter);
    if (idx >= 0) _fbWaiters.splice(idx, 1);
  }
  _fbActive = true;
  try {
    return await fn();
  } finally {
    _fbActive = false;
    _fbPending = Math.max(0, _fbPending - 1);
    release();
  }
}

export async function openFbLogin({
  onLog = () => {},
  onAuthChange = () => {},
} = {}) {
  if (_fbActive || _fbPending > 0) {
    throw new Error('Tool đang quét bình luận Facebook — vui lòng chờ xong rồi mới mở cửa sổ đăng nhập.');
  }
  await closeSharedFbContext();
  fs.mkdirSync(FB_PROFILE_DIR, { recursive: true });
  const exe = findChromeExe();
  onLog('Mở trình duyệt đăng nhập Facebook (1 nick dùng chung để đọc link dưới bình luận)...');
  const ctx = await chromium.launchPersistentContext(FB_PROFILE_DIR, {
    executablePath: exe,
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--no-first-run', '--no-default-browser-check'],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  onLog('Hãy đăng nhập 1 tài khoản Facebook — đăng nhập xong tool sẽ TỰ đóng trình duyệt & cập nhật trạng thái!');

  let closed = false;
  let notified = false;
  const finish = (payload) => {
    if (notified) return;
    notified = true;
    try { onAuthChange(payload); } catch {}
  };
  ctx.on('close', () => {
    closed = true;
    finish({ target: 'fb', loggedIn: getFbStatus().hasProfile, closedByUser: true });
  });

  // Watch asynchronously until Facebook sets real session cookies (c_user + xs) with no login/checkpoint gate
  (async () => {
    const startedAt = Date.now();
    const maxWaitMs = 5 * 60 * 1000;
    await new Promise((r) => setTimeout(r, 2000));
    while (!closed && Date.now() - startedAt < maxWaitMs) {
      try {
        const curPages = ctx.pages();
        const active = curPages.find((pg) => /facebook\.com/i.test(pg.url())) || curPages[0];
        if (active && !active.isClosed()) {
          const u = active.url() || '';
          if (/facebook\.com/i.test(u) && !/\/(login|checkpoint|recover|two_step_verification)/i.test(u)) {
            const cookies = await ctx.cookies('https://www.facebook.com').catch(() => []);
            const hasUser = cookies.some((c) => c.name === 'c_user' && c.value);
            const hasXs = cookies.some((c) => c.name === 'xs' && c.value);
            if (hasUser && hasXs) {
              const hasPass = await active.evaluate(() => Boolean(document.querySelector('input[name="pass"]'))).catch(() => false);
              if (!hasPass) {
                onLog('✅ Đã phát hiện đăng nhập Facebook thành công — đang lưu phiên & tự đóng trình duyệt...');
                await new Promise((r) => setTimeout(r, 1500));
                closed = true;
                await ctx.close().catch(() => {});
                finish({ target: 'fb', loggedIn: true, autoClosed: true });
                return;
              }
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

const META_HOST_RE = /(^|\.)(facebook\.com|fb\.com|fb\.watch|fbsbx\.com|fbcdn\.net|instagram\.com|messenger\.com|whatsapp\.com|meta\.com|threads\.net)$/i;

function stripGluedDomainSuffix(rawUrl) {
  let s = String(rawUrl || '').trim();
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const segs = u.pathname.split('/');
    // Remove trailing preview-card domain badges glued by FB comment text, e.g. ".../119STORY.COM"
    while (segs.length > 1) {
      const last = decodeURIComponent(segs[segs.length - 1] || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '').replace(/^www\./, '');
      if (!last) { segs.pop(); continue; }
      if (last === host || (host.endsWith('.' + last) && last.includes('.'))) {
        segs.pop();
        continue;
      }
      break;
    }
    const cleanPath = segs.join('/').replace(/\/{2,}/g, '/');
    if (cleanPath !== u.pathname) {
      u.pathname = cleanPath || '/';
      // Keep trailing slash if original path had a slug before the glued domain
      if (!u.pathname.endsWith('/') && u.pathname.length > 1) u.pathname += '/';
      s = u.href;
    }
  } catch {}
  return s;
}

export function decodeFacebookRedirect(rawHref) {
  let s = String(rawHref || '')
    .replace(/[\u200B-\u200D\uFEFF\u00AD\u2060]/g, '')
    .trim()
    .replace(/&amp;/gi, '&')
    .replace(/[.,;:!?]+$/, '');
  if (!/^https?:\/\//i.test(s)) return '';
  for (let depth = 0; depth < 3; depth++) {
    try {
      const u = new URL(s);
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      if (
        (/(^|\.)facebook\.com$/.test(h) && (p.startsWith('/l.php') || p.startsWith('/flx/warn')))
        || h === 'l.instagram.com'
        || h === 'l.threads.net'
        || h === 'l.messenger.com'
      ) {
        const target = u.searchParams.get('u');
        if (target && /^https?:\/\//i.test(target)) {
          s = target.trim().replace(/[.,;:!?]+$/, '');
          continue;
        }
      }
      if (u.searchParams.has('fbclid')) {
        u.searchParams.delete('fbclid');
        s = u.href;
      }
      return stripGluedDomainSuffix(s);
    } catch {
      const m = s.match(/[?&]u=(https?(?::\/\/|%3a%2f%2f)[^&#\s]+)/i);
      if (m) {
        try {
          s = decodeURIComponent(m[1]).trim().replace(/[.,;:!?]+$/, '');
          continue;
        } catch {}
      }
      return '';
    }
  }
  return stripGluedDomainSuffix(s);
}

export function isExternalStoryUrl(rawUrl) {
  const decoded = decodeFacebookRedirect(rawUrl);
  if (!decoded || !/^https?:\/\//i.test(decoded)) return false;
  try {
    const u = new URL(decoded);
    if (META_HOST_RE.test(u.hostname)) return false;
    if (!u.hostname.includes('.')) return false;
    return true;
  } catch {
    return false;
  }
}

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const COMMENT_SEL = 'div[role="article"], [aria-label^="Bình luận của" i], [aria-label^="Comment by" i]';

async function scanCommentsOnce(page, expectedAuthorNorm) {
  // Expand any "See more" / "Xem thêm" inside comments so long URLs are revealed
  await page.evaluate(() => {
    const arts = document.querySelectorAll('div[role="article"]');
    for (const art of arts) {
      const btns = art.querySelectorAll('div[role="button"], span[role="button"], button');
      for (const b of btns) {
        const t = (b.textContent || '').trim();
        if (/^(see more|xem thêm)$/i.test(t)) {
          try { b.click(); } catch {}
        }
      }
    }
  }).catch(() => {});
  await page.waitForTimeout(350);

  return page.evaluate((authorNorm) => {
    const norm = (s) => String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

    const metaHost = /(^|\.)(facebook\.com|fb\.com|fb\.watch|fbsbx\.com|fbcdn\.net|instagram\.com|messenger\.com|whatsapp\.com|meta\.com|threads\.net)$/i;
    const stripZw = (s) => String(s || '').replace(/[\u200B-\u200D\uFEFF\u00AD\u2060]/g, '');
    const decodeFb = (raw) => {
      let s = stripZw(raw).trim().replace(/&amp;/gi, '&').replace(/[.,;:!?]+$/, '');
      if (!/^https?:\/\//i.test(s)) return '';
      for (let depth = 0; depth < 3; depth++) {
        try {
          const u = new URL(s);
          const h = u.hostname.toLowerCase();
          const p = u.pathname.toLowerCase();
          if (
            (/(^|\.)facebook\.com$/.test(h) && (p.startsWith('/l.php') || p.startsWith('/flx/warn')))
            || h === 'l.instagram.com'
            || h === 'l.threads.net'
            || h === 'l.messenger.com'
          ) {
            const target = u.searchParams.get('u');
            if (target && /^https?:\/\//i.test(target)) {
              s = target.trim().replace(/[.,;:!?]+$/, '');
              continue;
            }
          }
          if (u.searchParams.has('fbclid')) {
            u.searchParams.delete('fbclid');
            s = u.href;
          }
          return s;
        } catch {
          const m = s.match(/[?&]u=(https?(?::\/\/|%3a%2f%2f)[^&#\s]+)/i);
          if (m) {
            try {
              s = decodeURIComponent(m[1]).trim().replace(/[.,;:!?]+$/, '');
              continue;
            } catch {}
          }
          return '';
        }
      }
      return s;
    };
    const stripGluedHost = (rawUrl) => {
      try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        const segs = u.pathname.split('/');
        while (segs.length > 1) {
          const last = decodeURIComponent(segs[segs.length - 1] || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '').replace(/^www\./, '');
          if (!last) { segs.pop(); continue; }
          if (last === host || (host.endsWith('.' + last) && last.includes('.'))) {
            segs.pop();
            continue;
          }
          break;
        }
        const cleanPath = segs.join('/').replace(/\/{2,}/g, '/');
        if (cleanPath !== u.pathname) {
          u.pathname = cleanPath || '/';
          if (!u.pathname.endsWith('/') && u.pathname.length > 1) u.pathname += '/';
          return u.href;
        }
      } catch {}
      return rawUrl;
    };
    const isExt = (raw) => {
      const d = decodeFb(raw);
      if (!d) return '';
      const cleaned = stripGluedHost(d);
      try {
        const u = new URL(cleaned);
        if (metaHost.test(u.hostname) || !u.hostname.includes('.')) return '';
        return cleaned;
      } catch {
        return '';
      }
    };
    // Rejoin URLs that Facebook visually wraps across multiple lines inside narrow comment boxes
    // e.g. "https://l.facebook.com/l.php?\nu=https://example.com/\nblog/part-2"
    // NEVER glue preview-card domain badges like "119STORY.COM" or "STORY221.ANYBOOKS.VN"!
    const rejoinWrappedUrls = (rawText) => {
      const lines = stripZw(rawText).replace(/\r\n/g, '\n').split('\n').map((l) => l.trim());
      const out = [];
      const urlChunkRe = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;
      let inUrl = false;
      for (const line of lines) {
        if (!line) { inUrl = false; out.push(''); continue; }
        const prev = out.length > 0 ? out[out.length - 1] : '';
        const isAllCapsDomainBadge = /^[A-Z0-9.-]+\.[A-Z]{2,}(?:\.[A-Z]{2,})?$/.test(line);
        let isSameHostBadge = false;
        if (inUrl && prev && /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(line)) {
          try {
            const mPrev = prev.match(/https?:\/\/[^\s"'<>)]+/i);
            if (mPrev) {
              const h = new URL(mPrev[0]).hostname.toLowerCase().replace(/^www\./, '');
              const l = line.toLowerCase().replace(/^www\./, '');
              if (l === h || h.endsWith('.' + l)) isSameHostBadge = true;
            }
          } catch {}
        }
        const prevEndsOpen = /[?&=/._%-]$/.test(prev);
        const isUrlCont = inUrl && !isAllCapsDomainBadge && !isSameHostBadge && urlChunkRe.test(line) && (prevEndsOpen || /^u=https?:/i.test(line));
        if (isUrlCont) {
          out[out.length - 1] = prev + line;
          continue;
        }
        out.push(line);
        inUrl = /https?:\/\/\S*$/i.test(line);
      }
      return out.join('\n');
    };
    const collectUrlsFromText = (rawText, dest) => {
      const sources = [stripZw(rawText), rejoinWrappedUrls(rawText)];
      for (const src of sources) {
        const rawMatches = src.match(/https?:\/\/[^\s"'<>)]+/gi) || [];
        for (const rm of rawMatches) {
          const ext = isExt(rm);
          if (ext && !dest.includes(ext)) dest.push(ext);
        }
      }
    };

    // Infer page author from page metadata if caller didn't know
    let inferredAuthor = authorNorm || '';
    if (!inferredAuthor) {
      const title = document.title || '';
      const m = title.match(/^(.+?)\s*(?:\||on Reels|-\s*Facebook)/i);
      if (m && m[1]) inferredAuthor = norm(m[1]);
    }

    const candidates = [];
    const seenEls = new Set();
    const articles = [];
    for (const el of document.querySelectorAll('div[role="article"], [aria-label^="Bình luận của" i], [aria-label^="Comment by" i], [aria-label^="Phản hồi của" i], [aria-label^="Reply by" i]')) {
      if (!seenEls.has(el)) {
        seenEls.add(el);
        articles.push(el);
      }
    }

    for (let i = 0; i < articles.length; i++) {
      const art = articles[i];
      const text = stripZw(art.innerText || '').trim();
      if (!text) continue;

      const ariaLabel = (art.getAttribute('aria-label') || '').trim();
      // Identify comment author (first meaningful link/span at top of article)
      let commentAuthor = '';
      const mAria = ariaLabel.match(/^(?:Comment by|Bình luận của|Reply by|Phản hồi của)\s+(.+?)(?:\s+(?:\d+\s+(?:minute|hour|day|week|month|year|phút|giờ|ngày|tuần|tháng|năm|second|giây)|vừa xong|just now)|$)/i);
      if (mAria && mAria[1]) {
        commentAuthor = mAria[1].trim();
      }
      if (!commentAuthor) {
        const firstLink = art.querySelector('a[role="link"] span, a[role="link"]');
        if (firstLink) commentAuthor = (firstLink.textContent || '').trim();
      }

      const commentAuthorNorm = norm(commentAuthor);
      // Normalize diacritics BEFORE boundary check because JS \b breaks on Vietnamese chars like "ả" in "Tác giả"!
      const headerNorm = norm(text.split(/\r?\n/).slice(0, 4).join(' '));
      const hasAuthorBadge = /(^|\s)(author|tac gia|creator|nguoi sang tao|admin|quan tri vien)(\s|$)/.test(headerNorm);
      const matchesName = Boolean(
        inferredAuthor &&
        commentAuthorNorm &&
        (commentAuthorNorm === inferredAuthor ||
          (inferredAuthor.length >= 4 && commentAuthorNorm.includes(inferredAuthor)) ||
          (commentAuthorNorm.length >= 4 && inferredAuthor.includes(commentAuthorNorm)))
      );
      const isAuthorComment = hasAuthorBadge || matchesName;

      const urls = [];
      const hrefUrls = new Set();
      for (const a of art.querySelectorAll('a[href], a[data-lynx-uri]')) {
        for (const rawAttr of [a.getAttribute('data-lynx-uri'), a.getAttribute('href'), a.href]) {
          if (!rawAttr) continue;
          const ext = isExt(rawAttr);
          if (ext) {
            hrefUrls.add(ext);
            if (!urls.includes(ext)) urls.push(ext);
          }
        }
      }
      collectUrlsFromText(text, urls);
      // Also inspect individual text nodes/blocks (textContent avoids visual line-break splits!)
      for (const node of art.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
        const tc = stripZw(node.textContent || '');
        if (/https?:\/\//i.test(tc)) collectUrlsFromText(tc, urls);
      }
      if (urls.length === 0) continue;

      // Strongly prefer real <a href> / non-truncated URLs with an article path over truncated "..." preview text!
      urls.sort((a, b) => {
        const score = (u) => {
          let s = 0;
          if (hrefUrls.has(u)) s += 50;
          if (/\.\.\.|…/.test(u)) s -= 100;
          try {
            const p = new URL(u);
            if (p.pathname.length > 1) s += 10;
            if (p.pathname.split('/').filter(Boolean).length >= 2) s += 5;
          } catch {}
          return s;
        };
        return score(b) - score(a) || b.length - a.length;
      });

      candidates.push({
        index: i,
        commentAuthor: commentAuthor.slice(0, 80),
        isAuthorComment,
        hasAuthorBadge,
        matchesName,
        urls,
        snippet: text.replace(/\s+/g, ' ').slice(0, 140),
      });
    }

    return { inferredAuthor, articleCount: articles.length, candidates };
  }, expectedAuthorNorm);
}

/**
 * Open a Facebook Reel in headless Chrome using the saved 1-time fb-reader-profile
 * and extract external article/story links from the Page owner's comments.
 */
export async function extractLinkFromReelComments({
  reelUrl,
  pageAuthor = '',
  headless = true,
  onLog = () => {},
}) {
  const cleanUrl = String(reelUrl || '').trim();
  if (!/^https?:\/\/.*facebook\.com/i.test(cleanUrl)) {
    throw new Error('Link video không phải URL Facebook hợp lệ.');
  }
  if (!getFbStatus().hasProfile) {
    throw new Error('Chưa đăng nhập Facebook để đọc bình luận — vào tab Cài đặt → bấm "🔐 Đăng nhập Facebook (1 lần)" trước.');
  }

  return enqueueFbTask(async () => {
    const TASK_TIMEOUT_MS = 40000;
    let timer = null;
    let page = null;
    let timedOut = false;

    const runWork = async () => {
      onLog(`💬 Đang quét nhanh bình luận Reel để lọc link chủ page: ${cleanUrl}`);
      const ctx = await getOrLaunchSharedFbContext(headless);
      if (timedOut) return { ok: false, sourceUrl: '', allUrls: [], authorMatched: false, articleCount: 0 };
      page = await ctx.newPage();
      page.setDefaultTimeout(20000);

      await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 22000 });
      await page.waitForTimeout(2000);

      const curUrl = page.url();
      const loginCount = await page.locator('input[name="pass"], input[type="password"]').count().catch(() => 0);
      if (/\/checkpoint\/|two_step_verification|recover/i.test(curUrl)) {
        const err = new Error('Facebook đang yêu cầu xác minh/CAPTCHA trên nick đọc bình luận — vào tab Cài đặt → mở đăng nhập Facebook để xử lý trực tiếp.');
        err.code = 'FB_AUTH_DEAD';
        throw err;
      }
      if (/\/login/i.test(curUrl) || loginCount > 0) {
        const err = new Error('Phiên đăng nhập Facebook đã hết hạn — vào tab Cài đặt → bấm "🔐 Đăng nhập Facebook (1 lần)" lại.');
        err.code = 'FB_AUTH_DEAD';
        throw err;
      }

      // Open comments drawer if comments aren't already visible
      let articleCount = await page.locator('div[role="article"]').count().catch(() => 0);
      if (articleCount === 0) {
        const openDrawer = () => page.evaluate(() => {
          const selectors = [
            'div[role="button"][aria-label*="Comment" i]',
            'div[role="button"][aria-label*="Bình luận" i]',
            'button[aria-label*="Comment" i]',
            'button[aria-label*="Bình luận" i]',
          ];
          for (const sel of selectors) {
            const els = [...document.querySelectorAll(sel)].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 12 && r.height > 12;
            });
            // Exclude the comment input box itself
            const hit = els.find((el) => !/write a comment|viết bình luận|comment as|bình luận dưới tên/i.test(el.getAttribute('aria-label') || ''));
            if (hit) {
              hit.click();
              return hit.getAttribute('aria-label') || 'clicked';
            }
          }
          return '';
        }).catch(() => '');
        // Chờ tới khi bình luận hiện ra thật, thay vì chờ cứng 1,8 giây rồi quét khung trống.
        const waitComments = (ms) => page.waitForSelector(COMMENT_SEL, { state: 'attached', timeout: ms }).then(() => true).catch(() => false);
        let clicked = await openDrawer();
        if (!clicked) {
          await page.waitForTimeout(2000);
          clicked = await openDrawer();
        }
        if (clicked) {
          onLog(`Đã mở khung bình luận (${clicked.slice(0, 40)}).`);
          if (await waitComments(9000)) await page.waitForTimeout(900);
          else {
            // Lần mở đầu Facebook hay trả khung trống: tải lại trang và thử thêm một lần.
            onLog('Khung bình luận trống sau 9s — tải lại trang và thử thêm lần nữa...');
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
            await page.waitForTimeout(1500);
            await openDrawer();
            if (await waitComments(8000)) await page.waitForTimeout(900);
          }
        }
      }

      const expectedNorm = normName(pageAuthor);
      let scan = await scanCommentsOnce(page, expectedNorm);
      // Link thường hiện trễ hơn chữ: quét lại một lần trước khi kết luận.
      if (scan.articleCount > 0 && scan.candidates.length === 0) {
        await page.waitForTimeout(1500);
        scan = await scanCommentsOnce(page, expectedNorm);
      }

      // If no author-matched link yet, try switching sort filter from "Most relevant" -> "All comments"
      const hasOwnerHit = scan.candidates.some((c) => c.isAuthorComment);
      if (!hasOwnerHit) {
        const switched = await page.evaluate(() => {
          const btns = [...document.querySelectorAll('div[role="button"], span[role="button"]')];
          const sortBtn = btns.find((b) => /^(most relevant|phù hợp nhất|top comments|bình luận hàng đầu)$/i.test((b.textContent || '').trim()));
          if (!sortBtn) return false;
          sortBtn.click();
          return true;
        }).catch(() => false);
        if (switched) {
          await page.waitForTimeout(500);
          const pickedAll = await page.evaluate(() => {
            const items = [...document.querySelectorAll('div[role="menuitem"], div[role="option"], div[role="button"]')];
            const opt = items.find((el) => /all comments|tất cả bình luận/i.test((el.textContent || '').trim()));
            if (!opt) return false;
            opt.click();
            return true;
          }).catch(() => false);
          if (pickedAll) {
            await page.waitForTimeout(1500);
            scan = await scanCommentsOnce(page, expectedNorm);
          }
        }
      }

      // Priority 1: comment by Author / Page owner
      const ownerHits = scan.candidates.filter((c) => c.isAuthorComment);
      if (ownerHits.length > 0) {
        const best = ownerHits[0];
        const allUrls = [...new Set(ownerHits.flatMap((c) => c.urls))];
        onLog(`✅ Tìm thấy link dưới bình luận chủ Page (${best.commentAuthor || 'Author'}): ${best.urls[0]}`);
        return {
          ok: true,
          sourceUrl: best.urls[0],
          allUrls,
          authorMatched: true,
          commentAuthor: best.commentAuthor || pageAuthor || 'Author',
          snippet: best.snippet,
          articleCount: scan.articleCount,
        };
      }

      // Priority 2: any external link in top visible comments (fallback)
      if (scan.candidates.length > 0) {
        const best = scan.candidates[0];
        const allUrls = [...new Set(scan.candidates.flatMap((c) => c.urls))];
        onLog(`✅ Tìm thấy link ở bình luận đầu tiên (${best.commentAuthor || 'Comment'}): ${best.urls[0]}`);
        return {
          ok: true,
          sourceUrl: best.urls[0],
          allUrls,
          authorMatched: false,
          commentAuthor: best.commentAuthor || '',
          snippet: best.snippet,
          articleCount: scan.articleCount,
        };
      }

      // Save last diagnostic screenshot if nothing was found
      const shotPath = path.join(__dirname, 'outputs', 'fb_comment_last.png');
      fs.mkdirSync(path.dirname(shotPath), { recursive: true });
      await page.screenshot({ path: shotPath, fullPage: false }).catch(() => {});
      onLog(`⚠️ Đã quét ${scan.articleCount} bình luận nhưng chưa thấy link truyện/báo bên ngoài.`);
      return {
        ok: false,
        sourceUrl: '',
        allUrls: [],
        authorMatched: false,
        articleCount: scan.articleCount,
      };
    };

    try {
      return await Promise.race([
        runWork(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            closeSharedFbContext().catch(() => {});
            reject(new Error(`Quét bình luận FB quá ${Math.round(TASK_TIMEOUT_MS / 1000)}s — tự bỏ qua để không treo hàng chờ!`));
          }, TASK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
      scheduleFbIdleClose();
    }
  }, onLog);
}
