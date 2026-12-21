import fs from 'node:fs';
import path from 'node:path';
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

export async function openTtcLogin({
  portalUrl = 'https://cms.ttcnetwork.site',
  onLog = () => {},
  onAuthChange = () => {},
} = {}) {
  if (_ttcActive || _ttcPending > 0) {
    throw new Error('TTC Studio đang chạy đăng bài tự động — vui lòng chờ hoàn tất rồi mới mở cửa sổ đăng nhập.');
  }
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
        const txt = m[2].replace(/<[^>]+>/g, '').replace(/&rarr;|→|›|»/g, '').trim().toLowerCase();
        if (/^(next|next chapter|next page|chương sau|chương tiếp|tiếp theo)$/i.test(txt)) {
          try {
            const cand = new URL(m[1].replace(/&amp;/g, '&'), finalUrl).href;
            if (cand.startsWith(origin) && !seen.has(cand.split('#')[0])) {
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
export async function publishToTtcStudio({
  chapterUrls,
  storyTitle = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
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
    return _publishToTtcStudioInner({
      chapterUrls,
      storyTitle,
      portalUrl,
      siteId,
      maxChapters,
      headless,
      onLog,
    });
  }, onLog);
}

async function _publishToTtcStudioInner({
  chapterUrls,
  storyTitle = '',
  portalUrl = 'https://cms.ttcnetwork.site',
  siteId = '',
  maxChapters = 20,
  headless = true,
  onLog = () => {},
}) {
  const isTreeIq = chapterUrls.length === 1 && /treeiq\.biz/i.test(chapterUrls[0]);
  const batch = chapterUrls.slice(0, 20);
  const base = normalizeBase(portalUrl);
  const domainQuery = siteId ? `?domain=${encodeURIComponent(String(siteId).trim())}` : '';

  fs.mkdirSync(TTC_PROFILE_DIR, { recursive: true });
  const exe = findChromeExe();
  let ctx = null;
  try {
    ctx = await chromium.launchPersistentContext(TTC_PROFILE_DIR, {
      executablePath: exe,
      headless,
      viewport: { width: 1366, height: 860 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    page.setDefaultTimeout(30000);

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
    await page.waitForTimeout(1200);

    const curUrl = page.url();
    const hasLogin = await page.locator('input[type="password"]').count().catch(() => 0);
    if (/login|signin|sign-in/i.test(curUrl) || hasLogin > 0) {
      throw new Error('Chưa đăng nhập TTC Studio — vào tab Cài đặt → Cấu hình CMS → bấm "Đăng nhập TTC Studio" trước!');
    }

    // Select Target website dropdown (exact name="domain")
    let resolvedSiteId = String(siteId || '').trim();
    const domainSel = page.locator('select[name="domain"]').first();
    if (await domainSel.count()) {
      const opts = await domainSel.locator('option').evaluateAll((els) => els.map((o) => ({ v: o.value, t: (o.textContent || '').trim() })));
      if (resolvedSiteId) {
        const hit = opts.find((o) => o.v === resolvedSiteId || o.t.includes(resolvedSiteId));
        if (hit) {
          await domainSel.selectOption(hit.v).catch(() => {});
          resolvedSiteId = hit.v;
          onLog(`Site đích: ${hit.t} (ID: ${hit.v})`);
        } else if (opts[0]?.v) {
          await domainSel.selectOption(opts[0].v).catch(() => {});
          resolvedSiteId = opts[0].v;
          onLog(`Không thấy site ID "${siteId}" — tự dùng: ${opts[0].t} (ID: ${opts[0].v})`);
        }
      } else if (opts[0]?.v) {
        resolvedSiteId = opts[0].v;
        onLog(`Site đích: ${opts[0].t} (ID: ${opts[0].v})`);
      }
    }
    const qDomain = resolvedSiteId ? `?domain=${encodeURIComponent(resolvedSiteId)}` : '';
    let expectedCount = batch.length;

    // 2. Import Drafts (TreeIQ -> discover chapters, copy UP into Article URLs * -> click Import URLs as Drafts!)
    if (isTreeIq) {
      const treeUrl = batch[0];
      onLog(`Đang quét TreeIQ bằng "1. Find all chapters": ${treeUrl}`);
      const treeInp = page.locator('input#yield-treeiq-url, input[name="yield-treeiq-url"]').first();
      await treeInp.waitFor({ state: 'visible', timeout: 15000 });
      await treeInp.fill(treeUrl);

      const findBtn = page.getByRole('button', { name: /1\.\s*Find all chapters/i });
      await findBtn.click();

      // Wait until "Chapter URLs found" textarea is populated with discovered chapter URLs (and scan finishes!)
      await page.waitForFunction(() => {
        const ta = document.querySelector('#yield-treeiq-links, textarea[name="yield-treeiq-links"]');
        const txt = document.body.innerText || '';
        const hasLinks = ta && ta.value && /https?:\/\//i.test(ta.value);
        const doneScan = /ready to import|found\s+\d+\s+chapter/i.test(txt);
        return hasLinks && doneScan;
      }, undefined, { timeout: 60000 }).catch(async () => {
        // Fallback: wait just for links to show up
        await page.waitForFunction(() => {
          const ta = document.querySelector('#yield-treeiq-links, textarea[name="yield-treeiq-links"]');
          return Boolean(ta && ta.value && /https?:\/\//i.test(ta.value));
        }, undefined, { timeout: 45000 });
      });
      await page.waitForTimeout(800);

      const taTree = page.locator('#yield-treeiq-links, textarea[name="yield-treeiq-links"]').first();
      const rawLines = (await taTree.inputValue().catch(() => ''))
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => /^https?:\/\//i.test(s));
      if (rawLines.length === 0) {
        throw new Error('TreeIQ chưa trả về link chương nào trong ô "Chapter URLs found".');
      }

      const cap = Math.max(1, Math.min(20, Number(maxChapters) || 20));
      const pickedUrls = rawLines.slice(0, cap);
      expectedCount = pickedUrls.length;
      onLog(`✅ TreeIQ tìm được ${rawLines.length} chương — copy ${pickedUrls.length} link lên ô "Article URLs *" và bấm Import!`);

      // Copy discovered chapter URLs UP into the main "Article URLs *" textarea!
      const topTextarea = page.locator('textarea#yield-source-urls, textarea[name="source_urls"]').first();
      await topTextarea.scrollIntoViewIfNeeded();
      await topTextarea.click();
      await topTextarea.fill(pickedUrls.join('\n'));
      await topTextarea.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForTimeout(600);

      const importBtn = page.locator('button[data-yield-import-submit]').first();
      await importBtn.waitFor({ state: 'visible', timeout: 10000 });
      await importBtn.scrollIntoViewIfNeeded();
      onLog(`Đang bấm nút "Import URLs as Drafts" (${pickedUrls.length} chương)...`);

      // Click submit with noWaitAfter: true so slow server-side import (>30s) never triggers Playwright's 30s click timeout!
      const postPromise = page.waitForRequest((req) => req.method() === 'POST' && req.url().includes('/yield/import'), { timeout: 10000 }).catch(() => null);
      await importBtn.click({ noWaitAfter: true, timeout: 30000 });
      const postReq = await postPromise;
      if (!postReq && page.url().includes('/import')) {
        const inlineErr = await page.locator('[data-yield-import-feedback].is-error, [data-yield-import-count].is-error').first().innerText().catch(() => '');
        if (inlineErr) {
          throw new Error(`Form Import báo lỗi: ${inlineErr.trim()}`);
        }
        onLog('Đang gửi lại lệnh submit form Import...');
        await importBtn.evaluate((b) => {
          if (b.form && b.form.requestSubmit) b.form.requestSubmit(b);
          else if (b.form) b.form.submit();
          else b.click();
        });
      } else if (postReq) {
        onLog(`✅ Đã gửi POST Import (${pickedUrls.length} chương) — đang chờ TTC Studio xử lý xong...`);
      }
    } else {
      const textarea = page.locator('textarea#yield-source-urls, textarea[name="source_urls"]').first();
      await textarea.waitFor({ state: 'visible', timeout: 20000 });
      onLog(`Đang dán ${batch.length} link chương và bấm "Import URLs as Drafts"...`);
      await textarea.click();
      await textarea.fill(batch.join('\n'));
      await textarea.evaluate((el) => {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForTimeout(500);
      const importBtn = page.locator('button[data-yield-import-submit]').first();
      await importBtn.scrollIntoViewIfNeeded();
      await importBtn.click({ noWaitAfter: true, timeout: 30000 });
      onLog(`✅ Đã bấm Import (${batch.length} link) — đang chờ TTC Studio xử lý xong...`);
    }

    // Wait cleanly for redirect off /import (or detect explicit failure notice!)
    try {
      await page.waitForFunction(
        () => !location.pathname.includes('/import') || /import\s+failed|0\s+draft\(s\)\s+created/i.test(document.body.innerText),
        undefined,
        { timeout: 180000 }
      );
    } catch {
      const errShot = path.join(__dirname, 'outputs', 'ttc_error.png');
      await page.screenshot({ path: errShot, fullPage: false }).catch(() => {});
      throw new Error(`TTC Studio không chuyển trang sau khi bấm Import (URL hiện tại: ${page.url()}).`);
    }
    if (page.url().includes('/import')) {
      const errSnippet = await page.locator('body').innerText().catch(() => '');
      throw new Error(`TTC Studio báo lỗi tại trang Import: ${errSnippet.replace(/\s+/g, ' ').slice(0, 180)}`);
    }
    await page.waitForTimeout(1500);
    onLog('✅ Đã import xong thành Draft trên TTC Studio.');

    // 3. Click "Select visible drafts" & "Publish selected (N)"
    const selDraftsBtn = page.getByRole('button', { name: /Select visible drafts/i });
    await selDraftsBtn.waitFor({ state: 'visible', timeout: 20000 });
    await selDraftsBtn.click();
    await page.waitForTimeout(600);

    const bulkPubBtn = page.getByRole('button', { name: /Publish selected/i }).first();
    const pubLabel = (await bulkPubBtn.textContent().catch(() => '')).trim();
    const mCnt = pubLabel.match(/\((\d+)\)/);
    const importedExpected = expectedCount;
    if (mCnt && Number(mCnt[1]) > 0) {
      const visibleDrafts = Number(mCnt[1]);
      if (visibleDrafts > importedExpected) {
        onLog(`⚠️ Phát hiện ${visibleDrafts} bản nháp (nhiều hơn ${importedExpected} chương vừa import) — có thể có bài nháp cũ còn sót trên TTC Studio.`);
      }
      expectedCount = visibleDrafts;
    }

    if (!(await bulkPubBtn.isVisible().catch(() => false)) || (mCnt && Number(mCnt[1]) === 0)) {
      throw new Error('Không thấy bài Draft nào để Publish sau khi Import.');
    }
    onLog(`Đang bấm "${pubLabel}"...`);
    await bulkPubBtn.click({ noWaitAfter: true, timeout: 30000 });

    await page.waitForFunction(
      () => /Bulk\s*Publish|confirmed\s*published/i.test(document.body.innerText) || /Bulk/i.test(location.search),
      undefined,
      { timeout: 180000 }
    );
    await page.waitForTimeout(1500);
    onLog(`✅ Đã Publish ${expectedCount} bài!`);

    let chap1Url = '';
    const publishedLinks = [];

    // 4. Link Chapters via Chapter Links (if >= 2 chapters)
    if (expectedCount >= 2) {
      await page.goto(`${base}/partner/yield/series${qDomain}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1400);

      // Tick top N article checkboxes (exact name="articles")
      const rowCheckboxes = page.locator('input[name="articles"][type="checkbox"]');
      await rowCheckboxes.first().waitFor({ state: 'visible', timeout: 15000 });
      const totalRows = await rowCheckboxes.count();
      const pickCount = Math.min(expectedCount, totalRows);
      onLog(`Đang chọn ${pickCount} chương mới nhất để nối Chapter Links...`);
      for (let i = 0; i < pickCount; i++) {
        const cb = rowCheckboxes.nth(i);
        if (!(await cb.isChecked())) await cb.check();
      }

      let finalTitle = String(storyTitle || '').trim();
      if (!finalTitle) {
        const firstRowText = await page.locator('table tbody tr').first().innerText().catch(() => '');
        finalTitle = firstRowText.split(/\r?\n/)[0].replace(/#\d+.*$/, '').trim().slice(0, 120) || 'Story';
      }

      // Fill exact input[name="series_title"]
      const seriesTitleInp = page.locator('input[name="series_title"]').first();
      await seriesTitleInp.waitFor({ state: 'visible', timeout: 10000 });
      await seriesTitleInp.fill(finalTitle);
      onLog(`Điền Series title: "${finalTitle}"`);

      // Click exact "Preview chapter links"
      const previewBtn = page.getByRole('button', { name: /Preview chapter links/i }).first();
      await previewBtn.click({ noWaitAfter: true, timeout: 30000 });
      await page.waitForURL(/\/series\/preview/i, { timeout: 90000 });
      await page.waitForTimeout(1200);

      // Extract exact published Chapter 1 URL from Preview table's URL column
      const linksOnPreview = await page.locator('table tbody tr a[href^="http"]').evaluateAll((els) => els.map((a) => a.href));
      for (const u of linksOnPreview) {
        if (!publishedLinks.includes(u)) publishedLinks.push(u);
      }
      chap1Url = publishedLinks.find((u) => /chapter[-_]?1/i.test(u)) || publishedLinks[0] || '';
      onLog(`✅ Đã lấy Link Chương 1: ${chap1Url || '(chưa thấy)'}`);

      // Click "Apply navigation to N articles"
      const applyBtn = page.getByRole('button', { name: /Apply navigation/i });
      await applyBtn.waitFor({ state: 'visible', timeout: 15000 });
      onLog(`Đang bấm "Apply navigation"...`);
      await applyBtn.click({ noWaitAfter: true, timeout: 30000 });

      await page.waitForFunction(
        () => /DONE:.*chapter links applied|applied and verified|chapter links updated/i.test(document.body.innerText) || /DONE/i.test(location.search),
        undefined,
        { timeout: 150000 }
      );
      onLog('✅ Đã nối Chapter Links xong!');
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
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }
}
