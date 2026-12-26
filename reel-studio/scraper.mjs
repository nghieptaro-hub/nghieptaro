import fs from 'node:fs';
import path from 'node:path';
import { unwrapRedirectUrl } from './downloader.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(parseInt(d, 10)));
}

function stripTagsToText(html) {
  let s = String(html || '');
  // Drop script/style/noscript/svg/nav/header/footer/aside/form
  s = s.replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|h[1-6]|li|br|tr)>/gi, '\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeHtmlEntities(s);
  return s
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n\n');
}

function extractTitle(html) {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (og) return decodeHtmlEntities(og[1]).trim();
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) return stripTagsToText(h1[1]).replace(/\n+/g, ' ').trim();
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) return decodeHtmlEntities(t[1]).replace(/\s+/g, ' ').trim();
  return '';
}

function extractMainContentHtml(html) {
  const candidates = [
    /<article[^>]*>([\s\S]*?)<\/article>/i,
    /<main[^>]*>([\s\S]*?)<\/main>/i,
    /<div[^>]+class=["'][^"']*(entry-content|post-content|article-content|chapter-content|story-content|novel-content|reading-content|single-content)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
  ];
  for (const re of candidates) {
    const m = html.match(re);
    if (m) {
      const inner = m[2] || m[1] || '';
      if (inner.length > 180) return inner;
    }
  }
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return body ? body[1] : html;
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

function extractChapterLinks(html, baseUrl) {
  const found = [];
  const seen = new Set();
  let baseOrigin = '';
  let baseNorm = '';
  let baseNum = null;
  let baseWords = [];
  try {
    const bu = new URL(baseUrl);
    baseOrigin = bu.origin;
    bu.hash = '';
    bu.search = '';
    baseNorm = bu.href.replace(/\/+$/, '');
    baseNum = extractChapterNumFromUrl(baseUrl);
    baseWords = bu.pathname
      .toLowerCase()
      .replace(/(?:chapter|chuong|chap|part|phan)[\/\-_]?\d+/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !/^(blog|stories|story|news|article|post|this|that|with|from|into|have|been|were|when|what|your|their|about|after|before|then|front|over|back)$/.test(w));
  } catch {
    return found;
  }

  // Strip footer/aside/header so sidebar & related-story cards don't pollute chapter links
  const scanHtml = String(html || '')
    .replace(/<(aside|footer|header)[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const normAbs = (u) => {
    try {
      const x = new URL(u);
      x.hash = '';
      x.search = '';
      return x.href.replace(/\/+$/, '');
    } catch {
      return String(u || '').split('#')[0].replace(/\/+$/, '');
    }
  };

  const re = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(scanHtml)) !== null) {
    const rawHref = decodeHtmlEntities(m[1]).trim();
    const label = stripTagsToText(m[2]).replace(/\n+/g, ' ').trim();
    if (!rawHref || /^(javascript:|mailto:|tel:)/i.test(rawHref)) continue;
    let abs = '';
    try { abs = new URL(rawHref, baseUrl).href; } catch { continue; }
    if (!abs.startsWith(baseOrigin)) continue;
    const absKey = normAbs(abs);
    if (seen.has(absKey)) continue;

    // Detect chapter links by text ("Chapter 1", "Chương 2", "Ch. 3", "Part 2") or URL slug ("chapter-2", "chuong-2")
    const isChapLabel = /\b(chapter|chuong|chương|chap|part|phần)\s*\d+\b/i.test(label);
    const isChapUrl = /(chapter|chuong|chap|part)[-_/\s]*\d+/i.test(abs);
    if (isChapLabel || isChapUrl) {
      const candNum = extractChapterNumFromUrl(abs);
      // If the source page IS already Chapter 1/Part 1, reject OTHER unrelated Chapter 1/Part 1 links (e.g. sidebar related stories)!
      if (baseNum === 1 && candNum === 1 && absKey !== baseNorm) continue;
      seen.add(absKey);
      found.push({
        title: label.slice(0, 100) || abs.split('/').filter(Boolean).pop(),
        url: abs,
        absKey,
        urlNum: candNum,
      });
    }
  }

  // Deduplicate by canonical chapter number (keep at most 1 URL per chapter number, preferring the best match to baseUrl!)
  if (found.length >= 2) {
    const wordScore = (u) => {
      if (normAbs(u) === baseNorm) return 1000;
      if (baseWords.length === 0) return 0;
      const p = String(u || '').toLowerCase();
      let hits = 0;
      for (const w of baseWords) { if (p.includes(w)) hits++; }
      return hits;
    };
    const byNum = new Map();
    const noNum = [];
    found.forEach((item, origIdx) => {
      const entry = { item, origIdx, score: wordScore(item.url) };
      if (item.urlNum !== null) {
        const prev = byNum.get(item.urlNum);
        if (!prev || entry.score > prev.score || (entry.score === prev.score && entry.origIdx < prev.origIdx)) {
          byNum.set(item.urlNum, entry);
        }
      } else {
        noNum.push(entry);
      }
    });
    const combined = [...byNum.values(), ...noNum];
    combined.sort((a, b) => {
      const na = a.item.urlNum !== null ? a.item.urlNum : (90000 + a.origIdx);
      const nb = b.item.urlNum !== null ? b.item.urlNum : (90000 + b.origIdx);
      return na - nb || a.origIdx - b.origIdx;
    });
    return combined.map((x) => ({ title: x.item.title, url: x.item.url }));
  }
  return found.map((x) => ({ title: x.title, url: x.url }));
}

function detectNextPageUrl(html, baseUrl) {
  let baseOrigin = '';
  try { baseOrigin = new URL(baseUrl).origin; } catch {}
  const cleanBase = String(baseUrl || '').split('#')[0].replace(/\/+$/, '');

  const relNext = html.match(/<link[^>]+rel=["']next["'][^>]+href=["']([^"']+)["']/i)
    || html.match(/<a[^>]+rel=["']next["'][^>]+href=["']([^"']+)["']/i);
  if (relNext) {
    try {
      const u = new URL(decodeHtmlEntities(relNext[1]), baseUrl).href;
      if ((!baseOrigin || u.startsWith(baseOrigin)) && u.split('#')[0].replace(/\/+$/, '') !== cleanBase) {
        return u;
      }
    } catch {}
  }

  const normalizeNavLabel = (raw) => stripTagsToText(raw)
    .replace(/\n+/g, ' ')
    .replace(/[→➡➔➜▸▶›»<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  const isNextLabel = (txt) => (
    /^(next|next chapter|next part|next episode|next page|continue reading|read next|chương sau|chương tiếp|phần sau|phần tiếp|tiếp theo)$/.test(txt)
    || /^next\s*[:\-–—]\s*(chapter|part|episode|ch\.?|chương|phần|\d+)\b/.test(txt)
    || /^next\s+(chapter|part|episode|chương|phần)\s*\d*\b/.test(txt)
    || /^continue\s+to\s+(part|chapter|episode|chương|phần)\b/.test(txt)
  );

  const re = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawHref = decodeHtmlEntities(m[1]).trim();
    if (!rawHref || /^(javascript:|mailto:|tel:)/i.test(rawHref)) continue;
    const txt = normalizeNavLabel(m[2]);
    if (!txt || !isNextLabel(txt)) continue;
    try {
      const uObj = new URL(rawHref, baseUrl);
      if (baseOrigin && uObj.origin !== baseOrigin) continue;
      if (/\/(tag|category|author|terms|privacy|contact)\//i.test(uObj.pathname)) continue;
      const u = uObj.href;
      if (u.split('#')[0].replace(/\/+$/, '') !== cleanBase) return u;
    } catch {}
  }
  return '';
}

function isAntiBotBlocked(status, html) {
  if (status === 403 || status === 429 || status === 503) {
    if (/cloudflare|cf-browser-verification|just a moment|captcha|turnstile|recaptcha|hcaptcha|verify you are human/i.test(html)) {
      return true;
    }
  }
  if (/id=["']challenge-form["']|class=["']cf-challenge|__cf_chl_opt|<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(html)) {
    return true;
  }
  return false;
}

function cleanGluedDomainUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  try {
    const u = new URL(s);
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
      s = u.href;
    }
  } catch {}
  return s;
}

async function fetchPageHtml(url, timeoutMs = 15000) {
  const cleanUrl = cleanGluedDomainUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(cleanUrl, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8',
      },
    });
    const html = await res.text();
    if (isAntiBotBlocked(res.status, html)) {
      const err = new Error('Trang đích chặn bot / yêu cầu xác minh (Cloudflare/CAPTCHA) — hãy bấm "Check link" để mở thủ công.');
      err.code = 'BLOCKED';
      throw err;
    }
    if (!res.ok) {
      const isTruncated = /\.\.\.|…/.test(cleanUrl);
      const err = new Error(isTruncated
        ? `Link bị cắt gọn ("...") từ thẻ xem trước bình luận FB (HTTP ${res.status}) — hãy bấm "Check link" hoặc copy link đầy đủ.`
        : `Không tải được trang (HTTP ${res.status}).`);
      err.code = 'HTTP_ERROR';
      throw err;
    }
    return { html, finalUrl: res.url || cleanUrl };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Scrape a story or article URL into clean structured JSON + TXT.
 * Stops cleanly if blocked by anti-bot/CAPTCHA (never attempts to bypass).
 */
export const MAX_CHAPTERS_LIMIT = 20;

export async function scrapeStoryUrl({
  url,
  maxChapters = MAX_CHAPTERS_LIMIT, // always hard-capped at 20 chapters
  chapterConcurrency = 6,
  outDir = '',
  slug = 'story',
  onLog = () => {},
}) {
  const targetUrl = unwrapRedirectUrl(url);
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('Link truyện/báo không hợp lệ.');
  }
  if (targetUrl !== String(url || '').trim()) {
    onLog(`Đã tự bóc link gốc (bỏ chuyển hướng Facebook): ${targetUrl}`);
  }
  const hardCap = maxChapters > 0 ? Math.min(MAX_CHAPTERS_LIMIT, Number(maxChapters)) : MAX_CHAPTERS_LIMIT;

  onLog(`Đang cào trang: ${targetUrl}`);
  const first = await fetchPageHtml(targetUrl);
  const storyTitle = extractTitle(first.html) || targetUrl;
  const firstBody = stripTagsToText(extractMainContentHtml(first.html));

  // Try discovering chapter links on the landing page
  const chapLinks = extractChapterLinks(first.html, first.finalUrl);
  const chapters = [];

  if (chapLinks.length >= 2) {
    const normU = (u) => {
      try {
        const x = new URL(String(u || ''));
        x.hash = '';
        x.search = '';
        return x.href.replace(/\/+$/, '');
      } catch {
        return String(u || '').split('#')[0].split('?')[0].replace(/\/+$/, '');
      }
    };
    const firstNorm = normU(first.finalUrl);
    const hasFirstUrl = chapLinks.some((c) => normU(c.url) === firstNorm);
    const hasChap1Link = chapLinks.some((c) => extractChapterNumFromUrl(c.url) === 1);
    const orderedLinks = [...chapLinks];
    // Always include the ORIGINAL landing article as Chapter 1 if the page only links Chapter 2..N!
    if (!hasFirstUrl && !hasChap1Link && firstBody.length >= 150) {
      orderedLinks.unshift({ title: storyTitle, url: first.finalUrl });
    }
    const queue = orderedLinks.slice(0, hardCap);
    const workers = Math.max(1, Math.min(8, Number(chapterConcurrency) || 6, queue.length));
    const capNote = orderedLinks.length > hardCap ? ` — tự giới hạn lấy tối đa ${hardCap} chương đầu` : '';
    onLog(`Phát hiện ${orderedLinks.length} chương (gồm chương 1 từ bài gốc)${capNote} — cào song song ${workers} luồng (${queue.length} chương).`);
    const results = new Array(queue.length);
    let nextIdx = 0;
    let blockedErr = null;
    const runWorker = async () => {
      while (!blockedErr) {
        const i = nextIdx++;
        if (i >= queue.length) break;
        const ch = queue[i];
        if (normU(ch.url) === firstNorm) {
          results[i] = { index: i + 1, title: ch.title, url: ch.url, content: firstBody };
          continue;
        }
        try {
          const pg = await fetchPageHtml(ch.url);
          const content = stripTagsToText(extractMainContentHtml(pg.html));
          results[i] = { index: i + 1, title: ch.title || extractTitle(pg.html) || `Chapter ${i + 1}`, url: pg.finalUrl, content };
        } catch (err) {
          if (err.code === 'BLOCKED') {
            blockedErr = err;
            break;
          }
          results[i] = { index: i + 1, title: ch.title, url: ch.url, content: '', error: err.message };
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, () => runWorker()));
    if (blockedErr) throw blockedErr;
    for (const r of results) {
      if (r) chapters.push(r);
    }
  } else {
    // Follow rel=next / "Next chapter" pagination up to hardCap
    chapters.push({ index: 1, title: storyTitle, url: first.finalUrl, content: firstBody });
    const visited = new Set([first.finalUrl]);
    let nextUrl = detectNextPageUrl(first.html, first.finalUrl);
    while (nextUrl && !visited.has(nextUrl) && chapters.length < hardCap) {
      visited.add(nextUrl);
      try {
        const pg = await fetchPageHtml(nextUrl);
        const content = stripTagsToText(extractMainContentHtml(pg.html));
        if (!content || content.length < 80) break;
        const chTitle = extractTitle(pg.html) || `Chapter ${chapters.length + 1}`;
        chapters.push({ index: chapters.length + 1, title: chTitle, url: pg.finalUrl, content });
        nextUrl = detectNextPageUrl(pg.html, pg.finalUrl);
      } catch (err) {
        if (err.code === 'BLOCKED') break;
        break;
      }
    }
    if (nextUrl && chapters.length >= hardCap) {
      onLog(`ℹ️ Truyện còn chương tiếp — đã tự dừng ở tối đa ${hardCap} chương đầu.`);
    }
  }

  const totalChars = chapters.reduce((s, c) => s + (c.content?.length || 0), 0);
  const result = {
    sourceUrl: targetUrl,
    finalUrl: first.finalUrl,
    title: storyTitle,
    chapterCount: chapters.length,
    totalChars,
    scrapedAt: new Date().toISOString(),
    preview: (chapters[0]?.content || '').slice(0, 600),
    chapters,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const safeSlug = String(slug || 'story').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'story';
    const jsonPath = path.join(outDir, `${safeSlug}.json`);
    const txtPath = path.join(outDir, `${safeSlug}.txt`);
    fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2), 'utf8');
    const txtContent = [
      `# ${storyTitle}`,
      `Nguồn: ${first.finalUrl}`,
      `Số chương: ${chapters.length}`,
      '',
      ...chapters.map((c) => `## ${c.title}\n${c.url}\n\n${c.content}\n`),
    ].join('\n');
    fs.writeFileSync(txtPath, txtContent, 'utf8');
    result.jsonPath = jsonPath;
    result.txtPath = txtPath;
  }

  onLog(`✅ Đã cào xong "${storyTitle}" (${chapters.length} chương, ${totalChars.toLocaleString()} ký tự).`);
  return result;
}
