import fs from 'node:fs';
import path from 'node:path';
import { unwrapRedirectUrl } from './downloader.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------- Đọc HTML thành cây (không cần thư viện ngoài) ----------

const NAMED = { rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026' };
const safeCode = (n) => { try { return String.fromCodePoint(n); } catch { return ''; } };

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCode(parseInt(d, 10)))
    .replace(/&(rsquo|lsquo|rdquo|ldquo|mdash|ndash|hellip);/gi, (_, n) => NAMED[n.toLowerCase()])
    .replace(/&amp;/gi, '&');
}

const squash = (s) => String(s || '').replace(/[\s\u00a0]+/g, ' ').trim();

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'noscript', 'textarea', 'title', 'iframe', 'template']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'pre', 'table', 'tr', 'hr']);

function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, kids: [], parent: null };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<!(?:[^>]*)>|<\/([a-zA-Z][\w:-]*)[^>]*>|<([a-zA-Z][\w:-]*)((?:\s+|\/|[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*>/g;
  let last = 0;
  const text = (t) => { if (t) cur.kids.push({ text: decodeHtmlEntities(t), parent: cur }); };
  const closeTo = (tag, stops) => {
    for (let n = cur; n && n !== root; n = n.parent) {
      if (n.tag === tag) { cur = n.parent; return; }
      if (stops && stops.has(n.tag)) return;
    }
  };
  const LIST = new Set(['ul', 'ol']);
  const PSTOP = new Set(['div', 'section', 'article', 'main', 'li', 'blockquote', 'td', 'button']);
  let m;
  while ((m = re.exec(html)) !== null) {
    text(html.slice(last, m.index));
    last = re.lastIndex;
    if (m[1]) { closeTo(m[1].toLowerCase()); continue; }
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    const attrs = {};
    const ar = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let a;
    while ((a = ar.exec(m[3] || '')) !== null) {
      const k = a[1].toLowerCase();
      if (!(k in attrs)) attrs[k] = decodeHtmlEntities(a[2] ?? a[3] ?? a[4] ?? '');
    }
    if (tag === 'li') closeTo('li', LIST);
    if (BLOCK.has(tag)) closeTo('p', PSTOP);
    const node = { tag, attrs, kids: [], parent: cur };
    cur.kids.push(node);
    if (VOID.has(tag)) continue;
    if (RAW.has(tag)) {
      const end = new RegExp(`</${tag}\\s*>`, 'ig');
      end.lastIndex = last;
      const e = end.exec(html);
      const stop = e ? e.index : html.length;
      if (tag === 'title') node.kids.push({ text: decodeHtmlEntities(html.slice(last, stop)), parent: node });
      last = e ? end.lastIndex : html.length;
      re.lastIndex = last;
      continue;
    }
    cur = node;
  }
  text(html.slice(last));
  return root;
}

function* walk(n) {
  for (const k of n.kids || []) {
    if (k.tag) { yield k; yield* walk(k); }
  }
}
const find = (n, tags) => [...walk(n)].filter((x) => tags.includes(x.tag));
const textOf = (n) => (n.text !== undefined ? n.text : (n.kids || []).map(textOf).join(' '));

function metaContent(doc, name) {
  for (const n of find(doc, ['meta'])) {
    if ((n.attrs.property || n.attrs.name || '').toLowerCase() === name) return squash(n.attrs.content);
  }
  return '';
}

// ---------- Mục lục chương ----------

const RE_CHAPTER = /^[^\p{L}\p{N}]*(?:chapter|chap|part|parte|cap[ií]tulo|chapitre|kapitel|chương|chuong|phần|phan|page|trang)\s*[.:#-]?\s*(\d{1,4})(?!\d)[\s:.|–—-]*/iu;
const chapterNo = (t) => { const m = RE_CHAPTER.exec(String(t || '')); return m ? Number(m[1]) : 0; };
const stripChapterPrefix = (t) => { const m = RE_CHAPTER.exec(t); return m && m[0].length < t.length ? t.slice(m[0].length).trim() : t; };

// "03 Chapter 3 - Tên", "3 | Tên" -> { no: 3, title }
function parseTocLabel(raw) {
  const t = squash(raw);
  if (chapterNo(t)) return { no: chapterNo(t), title: t };
  if (/^\d{1,4}$/.test(t)) return { no: Number(t), title: '' };
  const m = /^(\d{1,4})(?:\s*[|.:)–—-]\s*|\s+)/.exec(t);
  const rest = m ? t.slice(m[0].length).trim() : '';
  if (rest) return { no: chapterNo(rest) || Number(m[1]), title: rest };
  return { no: 0, title: t };
}

function cleanHref(href, base) {
  try {
    const u = new URL(String(href || '').trim(), base);
    if (!/^https?:$/.test(u.protocol)) return '';
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm.*|fbclid|gclid|mibextid|igshid|ttclid)$/i.test(k)) u.searchParams.delete(k);
    }
    return u.href;
  } catch { return ''; }
}

function samePage(a, b) {
  try {
    const x = new URL(a); const y = new URL(b);
    const p = x.pathname.replace(/\/+$/, ''); const q = y.pathname.replace(/\/+$/, '');
    return x.host === y.host && p === q && (x.search === y.search || (p !== '' && (!x.search || !y.search)));
  } catch { return false; }
}

/**
 * Chỉ nhận chương từ MỘT danh sách có chứa chính trang đang mở (hoặc danh sách
 * đánh số, nếu link là trang giới thiệu). Không gom link rải rác khắp trang, nên
 * truyện gợi ý và bài liên quan không thể lọt vào thành chương.
 */
export function findChapterList(doc, pageUrl) {
  let best = null;
  let bestScore = 0;
  for (const box of find(doc, ['ul', 'ol', 'nav', 'div'])) {
    if (box.tag === 'div' && !/(^|[\s_-])(page-links|toc|chapter-?list|chapters)($|[\s_-])/i.test(box.attrs.class || '')) continue;
    const seen = new Map();
    let hasCurrent = false;
    const add = (url, label) => {
      if (!url) return;
      const p = parseTocLabel(label);
      if (samePage(url, pageUrl)) hasCurrent = true;
      const old = seen.get(url);
      if (!old || (!old.no && p.no)) seen.set(url, { ...p, url });
    };
    for (const n of walk(box)) {
      if (n.tag === 'a' && n.attrs.href && !n.attrs.href.startsWith('#')) add(cleanHref(n.attrs.href, pageUrl), textOf(n));
      else if ((/(^|\s)(is-)?current(\s|$)/i.test(n.attrs.class || '') || 'aria-current' in n.attrs) && n.tag !== 'a' && find(n, ['a']).length === 0) {
        add(cleanHref(pageUrl, pageUrl), textOf(n)); // chương đang đọc đôi khi không có link
      }
    }
    const all = [...seen.values()];
    const numbered = all.filter((x) => x.no > 0);
    if (numbered.length < 2 || numbered.length < all.length * 0.7) continue;
    if (!hasCurrent && numbered.length < 3) continue;
    const score = numbered.length + (hasCurrent ? 100000 : 0);
    if (score > bestScore) { best = numbered; bestScore = score; }
  }
  if (!best) return [];
  if (new Set(best.map((x) => x.no)).size === best.length) best.sort((a, b) => a.no - b.no);
  else best.forEach((x, i) => { x.no = i + 1; });
  return best;
}

// Số chương trong đường dẫn: /part-3-ten-truyen -> 3
function urlChapterNo(url) {
  try {
    const m = [...new URL(url).pathname.matchAll(/(?:^|[/_-])(?:chapter|chuong|chap|part|phan|episode)[/_-]?(\d{1,4})(?=$|[/_-])/gi)];
    return m.length ? Number(m.at(-1)[1]) : 0;
  } catch { return 0; }
}

const UNIT = '(?:chapter|part|page|episode|ch|chương|phần|trang)';
const STEP = {
  next: {
    // Ghi rõ là chương/phần sau: "Next Chapter", "NEXT: PART 3", "Continue to part 2"
    strong: new RegExp(`^(?:next\\s*[:–—-]?\\s*${UNIT}\\b|continue to ${UNIT}\\b|(?:chương|phần|trang) (?:sau|tiếp))`, 'i'),
    // Chỉ ghi "Next": có thể là bài khác, nên phải có thêm bằng chứng
    weak: /^(?:next|continue reading|read next|tiếp theo|tiếp)$/i,
    delta: 1,
  },
  prev: {
    strong: new RegExp(`^(?:prev(?:ious)?\\s*[:–—-]?\\s*${UNIT}\\b|(?:chương|phần|trang) trước)`, 'i'),
    weak: /^(?:prev|previous|trước)$/i,
    delta: -1,
  },
};

// Không dùng rel="next": trên WordPress nó trỏ sang BÀI KHÁC, làm gộp nhầm truyện.
function findStepUrl(doc, pageUrl, dir) {
  const { strong, weak, delta } = STEP[dir];
  const here = urlChapterNo(pageUrl);
  let fallback = '';
  for (const a of find(doc, ['a'])) {
    if (!a.attrs.href || a.attrs.href.startsWith('#')) continue;
    const u = cleanHref(a.attrs.href, pageUrl);
    if (!u || new URL(u).host !== new URL(pageUrl).host || samePage(u, pageUrl)) continue;
    const labels = [textOf(a), a.attrs['aria-label'] || '']
      .map((t) => squash(t).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''));
    if (labels.some((t) => strong.test(t))) return u;
    if (fallback || !labels.some((t) => weak.test(t))) continue;
    const inOrder = here > 0 && urlChapterNo(u) === here + delta;
    const inSeriesNav = /series-nav|chapter-?nav|chapters?-?navigation/i.test(`${a.attrs.class || ''} ${a.parent?.attrs?.class || ''}`);
    if (inOrder || inSeriesNav) fallback = u;
  }
  return fallback;
}

// ---------- Nội dung chương ----------

const JUNK_TAG = new Set(['script', 'style', 'noscript', 'nav', 'aside', 'form', 'button', 'iframe', 'svg', 'figure', 'template', 'header', 'footer', 'select', 'input', 'textarea']);
const JUNK_NAME = /(^|[\s_-])(ads?|adsbygoogle|advert\w*|banner|toc|chsp-\w+|share|sharing|social|report\w*|related|recommend\w*|not-prose|comments?|breadcrumbs?|pagination|page-links|post-page-numbers|series-nav\w*|newsletter|popup|modal)($|[\s_-])/i;
const NAV_TEXT = /^(tap next to see .*|[–—-]*\s*end of (part|chapter) \d+\s*[–—-]*(\s*click .*)?|click ["“]?next["”]? at the bottom .*|advertisement|quảng cáo|[←«]?\s*(previous|next)( (chapter|part))?\s*[→»]?)$/i;

export function extractStoryText(doc) {
  const body = find(doc, ['body'])[0] || doc;
  const len = new Map();
  const measure = (n) => {
    if (n.text !== undefined) return n.text.trim().length;
    if (JUNK_TAG.has(n.tag) || 'hidden' in n.attrs || /display:\s*none/i.test(n.attrs.style || '')) { len.set(n, -1); return 0; }
    let t = 0;
    for (const k of n.kids) t += measure(k);
    len.set(n, t);
    return t;
  };
  const half = body.kids.reduce((t, k) => t + measure(k), 0) / 2;
  // Tên class giống quảng cáo nhưng chứa quá nửa trang thì đó chính là bài viết.
  const isJunk = (n) => len.get(n) === -1
    || (len.get(n) <= half && (JUNK_NAME.test(n.attrs.class || '') || JUNK_NAME.test(n.attrs.id || '')));

  const score = new Map();
  const give = (n, v) => { if (n && n.tag && n.tag !== '#root') score.set(n, (score.get(n) || 0) + v); };
  const visit = (n) => {
    for (const k of n.kids) {
      if (k.text !== undefined) {
        const l = squash(k.text).length;
        if (!l) continue;
        let b = n;
        while (b && !BLOCK.has(b.tag) && b !== body && b.tag !== 'a') b = b.parent;
        if (!b || b.tag === 'a') continue;
        if (/^(p|blockquote|h\d)$/.test(b.tag)) b = b.parent;
        give(b, l);
        give(b?.parent, l / 2);
      } else if (!isJunk(k)) visit(k);
    }
  };
  visit(body);
  let best = null;
  for (const [n, v] of score) if (!best || v > score.get(best)) best = n;
  if (!best) return '';

  const out = [];
  let buf = '';
  const flush = () => { const t = squash(buf); buf = ''; if (t && !NAV_TEXT.test(t)) out.push(t); };
  const read = (n) => {
    for (const k of n.kids) {
      if (k.text !== undefined) { buf += k.text; continue; }
      if (isJunk(k)) continue;
      if (k.tag === 'br') { flush(); continue; }
      if (BLOCK.has(k.tag)) { flush(); read(k); flush(); } else read(k);
    }
  };
  read(best);
  flush();
  return out.join('\n\n');
}

export function extractStoryTitle(doc, pageUrl, list = []) {
  const site = metaContent(doc, 'og:site_name').toLowerCase();
  const host = new URL(pageUrl).host.toLowerCase();
  const curItem = list.find((c) => samePage(c.url, pageUrl));
  const chapName = curItem ? stripChapterPrefix(curItem.title).toLowerCase() : '';
  const trim = (t) => {
    for (const sep of [' | ', ' - ', ' – ']) {
      const i = t.lastIndexOf(sep);
      if (i <= 0) continue;
      const tail = t.slice(i + sep.length).trim().toLowerCase();
      if (tail && (tail === site || host === tail || host.startsWith(`${tail}.`))) t = t.slice(0, i);
    }
    return squash(t);
  };
  let fallback = '';
  const cands = [metaContent(doc, 'og:title'), ...find(doc, ['h1']).map(textOf), ...find(doc, ['title']).slice(0, 1).map(textOf)];
  for (const raw of cands) {
    const c = trim(squash(raw));
    if (!c || c.toLowerCase() === site || RE_CHAPTER.exec(c)?.[0] === c) continue;
    const s = stripChapterPrefix(c);
    if (list.length > 1 && (s !== c || (chapName && s.toLowerCase() === chapName))) { fallback ||= s; continue; }
    return s;
  }
  return fallback;
}

const pageH1 = (doc) => find(doc, ['h1']).map((n) => squash(textOf(n))).filter(Boolean).join(' | ').slice(0, 300);

// ---------- Tải trang ----------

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

async function fetchOnce(url, timeoutMs = 15000) {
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
      err.status = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }
    return { html, finalUrl: res.url || cleanUrl };
  } finally {
    clearTimeout(timer);
  }
}

// Giới hạn chung cho MỌI truyện đang cào: nhiều truyện chạy song song không dồn
// hàng chục request vào cùng một website (nguyên nhân bị chặn / rớt chương).
const MAX_PER_SITE = 6;
const RETRIES = 3;
const siteSlots = new Map();

function siteKey(url) {
  const p = new URL(url).hostname.split('.');
  return p.slice(p.length > 2 && p.at(-1).length === 2 && p.at(-2).length <= 3 ? -3 : -2).join('.');
}

async function withSiteSlot(url, fn) {
  const key = siteKey(url);
  const s = siteSlots.get(key) || { busy: 0, queue: [] };
  siteSlots.set(key, s);
  if (s.busy >= MAX_PER_SITE) await new Promise((ok) => s.queue.push(ok)); // nhận lại suất của người vừa xong
  else s.busy++;
  try {
    return await fn();
  } finally {
    const next = s.queue.shift();
    if (next) next();
    else if (--s.busy === 0) siteSlots.delete(key);
  }
}

async function fetchPageHtml(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withSiteSlot(url, () => fetchOnce(url));
    } catch (err) {
      const canRetry = err.code !== 'BLOCKED' && (!err.status || err.status === 429 || err.status >= 500);
      if (!canRetry || attempt >= RETRIES) {
        if (!err.code || err.name === 'AbortError') {
          throw Object.assign(new Error(`Lỗi mạng sau ${attempt} lần thử (${err.name === 'AbortError' ? 'quá thời gian chờ' : err.cause?.code || err.message}).`), { code: 'NETWORK' });
        }
        throw err;
      }
      await new Promise((ok) => setTimeout(ok, Math.max(800 * 2 ** (attempt - 1), Math.min(err.retryAfter || 0, 30) * 1000)));
    }
  }
}

/**
 * Cào một truyện/bài báo thành JSON + TXT. Mọi biến nằm trong hàm nên nhiều truyện
 * chạy cùng lúc không dùng chung dữ liệu. Gặp trang chặn bot thì dừng, không vượt.
 */
export const MAX_CHAPTERS_LIMIT = 20;

export async function scrapeStoryUrl({
  url,
  maxChapters = MAX_CHAPTERS_LIMIT,
  chapterConcurrency = 6,
  outDir = '',
  slug = 'story',
  onLog = () => {},
}) {
  const targetUrl = unwrapRedirectUrl(url);
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error('Link truyện/báo không hợp lệ.');
  if (targetUrl !== String(url || '').trim()) onLog(`Đã tự bóc link gốc (bỏ chuyển hướng Facebook): ${targetUrl}`);
  const hardCap = maxChapters > 0 ? Math.min(MAX_CHAPTERS_LIMIT, Number(maxChapters)) : MAX_CHAPTERS_LIMIT;

  onLog(`Đang cào trang: ${targetUrl}`);
  const first = await fetchPageHtml(targetUrl);
  const firstUrl = cleanHref(first.finalUrl, first.finalUrl) || first.finalUrl;
  const firstDoc = parseHtml(first.html);
  const firstBody = extractStoryText(firstDoc);
  const list = findChapterList(firstDoc, firstUrl);
  const storyTitle = extractStoryTitle(firstDoc, firstUrl, list) || targetUrl;
  let chapters = [];

  if (list.length >= 2) {
    const queue = list.slice(0, hardCap);
    const workers = Math.max(1, Math.min(8, Number(chapterConcurrency) || 6, queue.length));
    const capNote = list.length > hardCap ? ` — tự giới hạn lấy tối đa ${hardCap} chương đầu` : '';
    onLog(`Mục lục có ${list.length} chương${capNote} — cào song song ${workers} luồng (${queue.length} chương).`);
    chapters = new Array(queue.length); // mỗi chương một ô cố định, xong trước hay sau không đổi chỗ
    let nextIdx = 0;
    let blockedErr = null;
    const runWorker = async () => {
      while (!blockedErr) {
        const i = nextIdx++;
        if (i >= queue.length) break;
        const ch = queue[i];
        const title = chapterNo(ch.title) ? ch.title : `Chapter ${ch.no}${ch.title ? `: ${ch.title}` : ''}`;
        const base = { index: i + 1, title, url: ch.url };
        if (samePage(ch.url, firstUrl)) { chapters[i] = { ...base, sourceH1: pageH1(firstDoc), content: firstBody }; continue; }
        try {
          const pg = await fetchPageHtml(ch.url);
          if (!samePage(pg.finalUrl, ch.url) && list.some((o) => o !== ch && samePage(o.url, pg.finalUrl))) {
            throw new Error('Trang tự chuyển sang chương khác.');
          }
          const doc = parseHtml(pg.html);
          const content = extractStoryText(doc);
          if (content.length < 80) throw new Error('Không bóc được nội dung chương.');
          chapters[i] = { ...base, sourceH1: pageH1(doc), content };
        } catch (err) {
          if (err.code === 'BLOCKED') { blockedErr = err; break; }
          chapters[i] = { ...base, content: '', error: err.message };
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, () => runWorker()));
    if (blockedErr) throw blockedErr;
  } else {
    // Trang không có mục lục: lần theo nút chương trước / chương sau.
    if (firstBody.length < 80) throw new Error('Không bóc được nội dung trang.');
    const labelOf = (doc, fallback) => {
      const all = [metaContent(doc, 'og:title'), ...find(doc, ['h1']).map((n) => squash(textOf(n)))].filter(Boolean);
      return all.find((t) => chapterNo(t) > 0) || fallback;
    };
    const visited = new Set([firstUrl]);
    const loadStep = async (u) => {
      visited.add(u);
      const pg = await fetchPageHtml(u);
      const doc = parseHtml(pg.html);
      const finalUrl = cleanHref(pg.finalUrl, pg.finalUrl) || pg.finalUrl;
      visited.add(finalUrl);
      const content = extractStoryText(doc);
      if (content.length < 80) throw new Error('Không bóc được nội dung chương.');
      return { doc, url: finalUrl, content };
    };
    const back = [];
    let prevUrl = findStepUrl(firstDoc, firstUrl, 'prev');
    while (prevUrl && !visited.has(prevUrl) && back.length < 200) {
      const st = await loadStep(prevUrl).catch((err) => { onLog(`⚠️ Không lấy được chương trước: ${err.message}`); return null; });
      if (!st) break;
      back.unshift(st);
      prevUrl = findStepUrl(st.doc, st.url, 'prev');
    }
    const steps = [...back, { doc: firstDoc, url: firstUrl, content: firstBody }];
    let nextUrl = findStepUrl(firstDoc, firstUrl, 'next');
    while (nextUrl && !visited.has(nextUrl) && steps.length < hardCap) {
      try {
        const st = await loadStep(nextUrl);
        steps.push(st);
        nextUrl = findStepUrl(st.doc, st.url, 'next');
      } catch (err) {
        onLog(`⚠️ Dừng ở chương ${steps.length}, chương sau lỗi: ${err.message}`);
        break;
      }
    }
    if (nextUrl && !visited.has(nextUrl) && steps.length >= hardCap) {
      onLog(`ℹ️ Truyện còn chương tiếp — đã tự dừng ở tối đa ${hardCap} chương đầu.`);
    }
    chapters = steps.slice(0, hardCap).map((st, i) => ({
      index: i + 1,
      title: labelOf(st.doc, steps.length === 1 ? storyTitle : `Chapter ${i + 1}: ${storyTitle}`),
      url: st.url,
      sourceH1: pageH1(st.doc),
      content: st.content,
    }));
    if (chapters.length > 1) onLog(`Trang không có mục lục — lần theo nút Next được ${chapters.length} chương.`);
  }

  const missingChapters = chapters.filter((c) => !c.content).map((c) => c.index);
  if (missingChapters.length === chapters.length) throw new Error(chapters[0]?.error || 'Không cào được chương nào.');
  const totalChars = chapters.reduce((s, c) => s + c.content.length, 0);
  const result = {
    sourceUrl: targetUrl,
    finalUrl: first.finalUrl,
    title: storyTitle,
    chapterCount: chapters.length,
    missingChapters,
    totalChars,
    scrapedAt: new Date().toISOString(),
    preview: (chapters.find((c) => c.content)?.content || '').slice(0, 600),
    chapters,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const safeSlug = String(slug || 'story').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'story';
    const jsonPath = path.join(outDir, `${safeSlug}.json`);
    const txtPath = path.join(outDir, `${safeSlug}.txt`);
    fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2), 'utf8');
    fs.writeFileSync(txtPath, [
      `# ${storyTitle}`,
      `Nguồn: ${first.finalUrl}`,
      `Số chương: ${chapters.length}`,
      '',
      ...chapters.map((c) => `## ${c.title}\n${c.url}\n\n${c.content || `[THIẾU CHƯƠNG NÀY: ${c.error}]`}\n`),
    ].join('\n'), 'utf8');
    result.jsonPath = jsonPath;
    result.txtPath = txtPath;
  }

  if (missingChapters.length) onLog(`⚠️ "${storyTitle}" THIẾU chương ${missingChapters.join(', ')}: ${chapters[missingChapters[0] - 1].error}`);
  else onLog(`✅ Đã cào xong "${storyTitle}" (${chapters.length} chương, ${totalChars.toLocaleString()} ký tự).`);
  return result;
}
