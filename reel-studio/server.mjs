import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { downloadReel, resolveBinary, unwrapRedirectUrl, stripVideoMetadata } from './downloader.mjs';
import { renderWithPreset, probeVideo, resolveEsrgan } from './renderer.mjs';
import { exportExcel, exportCsv, formatCaptionWithCta } from './exporter.mjs';
import { resolveWhisper, listWhisperModels, transcribeVideo } from './subtitles.mjs';
import { scrapeStoryUrl } from './scraper.mjs';
import { openTtcLogin, autoLoginTtcStudio, fetchTtcWebsites, getTtcStatus, getTtcQueueStatus, closeSharedTtcContext, cancelPendingTtcTasks, discoverChapterUrlsForTtc, publishToTtcStudio } from './ttc_publisher.mjs';
import { openFbLogin, getFbStatus, extractLinkFromReelComments, cancelPendingFbTasks } from './fb_comments.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3457);
const UI_FILE = path.join(__dirname, 'ui', 'index.html');
const PRESETS_FILE = path.join(__dirname, 'presets.json');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const JOBS_FILE = path.join(__dirname, 'jobs.json');
const PROJECTS_FILE = path.join(__dirname, 'projects.json');
const MANUAL_FILE = path.join(__dirname, 'manual_contents.json');
const VERSION_FILE = path.join(__dirname, 'version.json');
const DEFAULT_UPDATE_URL = 'https://raw.githubusercontent.com/nghieptaro-hub/nghieptaro/main/reel-studio';
const ALLOWED_UPDATE_FILES = [
  'server.mjs',
  'downloader.mjs',
  'scraper.mjs',
  'renderer.mjs',
  'subtitles.mjs',
  'exporter.mjs',
  'ttc_publisher.mjs',
  'fb_comments.mjs',
  'ui/index.html',
  'Start_ReelStudio.bat',
];

function loadLocalVersion() {
  if (!fs.existsSync(VERSION_FILE)) return { version: '1.1.0', note: '' };
  try {
    const raw = fs.readFileSync(VERSION_FILE, 'utf8').replace(/^\uFEFF/, '');
    const d = JSON.parse(raw);
    return d && d.version ? d : { version: '1.1.0', note: '' };
  } catch {
    return { version: '1.1.0', note: '' };
  }
}

function resolveUpdateTarget(rel) {
  return path.join(__dirname, rel);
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

function getUpdateBaseUrl() {
  const cfg = loadSettings();
  return String(cfg.updateUrl || DEFAULT_UPDATE_URL).trim().replace(/\/+$/, '');
}

async function fetchRemoteVersion() {
  const baseUrl = getUpdateBaseUrl();
  const res = await fetch(`${baseUrl}/version.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Chưa tải được version.json từ GitHub (HTTP ${res.status}). Hãy đảm bảo đã upload thư mục "reel-studio" lên repo.`);
  }
  const rawTxt = (await res.text()).replace(/^\uFEFF/, '');
  const remote = JSON.parse(rawTxt);
  if (!remote || !remote.version) {
    throw new Error('File version.json trên GitHub không hợp lệ.');
  }
  return { baseUrl, remote };
}

function checkJsSyntax(filePath) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--check', filePath], { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => { err += d.toString('utf8'); });
    c.on('error', reject);
    c.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Lỗi cú pháp JS trong ${path.basename(filePath)}: ${err.trim().slice(0, 180)}`));
    });
  });
}
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const OUTPUTS_DIR = path.join(__dirname, 'outputs');
const PREVIEWS_DIR = path.join(__dirname, 'previews');
const THUMBS_DIR = path.join(PREVIEWS_DIR, 'thumbs');
const ASSETS_DIR = path.join(__dirname, 'assets');
const ICONS_DIR = path.join(ASSETS_DIR, 'icons');
const ICONS_CATALOG = path.join(ICONS_DIR, 'catalog.json');
const OUTROS_DIR = path.join(__dirname, 'outros');
const OUTROS_CATALOG = path.join(OUTROS_DIR, 'catalog.json');
const FONTS_DIR = path.join(__dirname, 'fonts');
const LUTS_DIR = path.join(__dirname, 'luts');

for (const d of [DOWNLOADS_DIR, OUTPUTS_DIR, PREVIEWS_DIR, THUMBS_DIR, ASSETS_DIR, ICONS_DIR, OUTROS_DIR, FONTS_DIR, LUTS_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

const mediaMetaCache = new Map(); // path|mtimeMs -> { size, width, height, duration }
function getDiskFreeGb(dirPath) {
  return getDiskInfo(dirPath).freeGb;
}

function getDiskInfo(dirPath) {
  try {
    const target = fs.existsSync(dirPath) ? dirPath : __dirname;
    const st = fs.statfsSync(target);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    const usedPct = total > 0 ? Math.round(((total - free) / total) * 100) : 0;
    return {
      freeGb: Number((free / (1024 ** 3)).toFixed(1)),
      totalGb: Number((total / (1024 ** 3)).toFixed(1)),
      usedPct,
    };
  } catch {
    return { freeGb: null, totalGb: null, usedPct: 0 };
  }
}

function getDirSizeBytes(dirPath) {
  let total = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  const walk = (d, depth = 0) => {
    if (depth > 4) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(full, depth + 1);
        else total += fs.statSync(full).size;
      } catch {}
    }
  };
  walk(dirPath);
  return total;
}

let cachedHw = null;
function detectHardware(force = false) {
  if (cachedHw && !force) return cachedHw;
  const cpuThreads = (os.cpus() || []).length || 4;
  const ramGb = Number((os.totalmem() / (1024 ** 3)).toFixed(1));
  let gpuName = 'Đồ họa tích hợp / CPU';
  let gpuAccel = 'none'; // 'amf' | 'nvenc' | 'none'
  try {
    const r = spawn('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join " | "'], { windowsHide: true });
    // Quick synchronous probe only on explicit scan via execSync isn't imported; keep fast fallback
    r.kill();
  } catch {}
  cachedHw = { cpuThreads, ramGb, gpuName, gpuAccel };
  return cachedHw;
}

function probeHardwareAsync() {
  return new Promise((resolve) => {
    const cpuThreads = (os.cpus() || []).length || 4;
    const ramGb = Number((os.totalmem() / (1024 ** 3)).toFixed(1));
    const recommended = cpuThreads >= 16 && ramGb >= 16 ? 2 : (cpuThreads >= 8 && ramGb >= 8 ? 2 : 1);
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name) -join " | "'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    const done = () => {
      const gpuName = out.trim() || 'Đồ họa tích hợp / CPU';
      let gpuAccel = 'none';
      if (/nvidia|geforce|rtx|gtx|quadro/i.test(gpuName)) gpuAccel = 'nvenc';
      else if (/radeon|amd/i.test(gpuName)) gpuAccel = 'amf';
      cachedHw = { cpuThreads, ramGb, gpuName, gpuAccel, recommended };
      resolve(cachedHw);
    };
    child.on('close', done);
    child.on('error', done);
  });
}

function loadProjects() {
  return loadJson(PROJECTS_FILE, []);
}

function loadManualContents() {
  return loadJson(MANUAL_FILE, []);
}

function computeContentStatus(it) {
  if (it.contentStatus && ['ready', 'queued', 'used', 'archived'].includes(it.contentStatus)) {
    return it.contentStatus;
  }
  const hasVid = Boolean(it.outputPath && fs.existsSync(it.outputPath));
  if (hasVid) return 'ready';
  return 'no_video';
}

async function enrichContentItem(it, batchId, batchDate) {
  const hasOut = Boolean(it.outputPath && fs.existsSync(it.outputPath));
  const hasSrc = Boolean(it.sourceVideoPath && fs.existsSync(it.sourceVideoPath));
  let fileSize = 0;
  let width = 0;
  let height = 0;
  let duration = 0;
  if (hasOut) {
    try {
      const stat = fs.statSync(it.outputPath);
      fileSize = stat.size;
      const key = `${it.outputPath}|${stat.mtimeMs}`;
      if (mediaMetaCache.has(key)) {
        ({ width, height, duration } = mediaMetaCache.get(key));
      } else {
        const pr = await probeVideo(it.outputPath).catch(() => null);
        if (pr) {
          width = pr.width || 0;
          height = pr.height || 0;
          duration = pr.duration || 0;
          mediaMetaCache.set(key, { width, height, duration });
        }
      }
    } catch {}
  }
  const cStatus = hasOut ? computeContentStatus(it) : (it.contentStatus === 'archived' ? 'archived' : 'no_video');
  const formattedCap = formatCaptionWithCta(it.cleanCaption ?? it.rawCaption ?? '');
  return {
    ...it,
    cleanCaption: formattedCap,
    batchId: it.batchId || batchId || 'manual',
    batchDate: it.finishedAt || it.createdAt || batchDate || '',
    title: it.title || (hasOut ? path.basename(it.outputPath, path.extname(it.outputPath)) : (it.reelId || it.presetName || 'Content mới')),
    project: it.project || '',
    contentStatus: cStatus,
    hasVideo: hasOut,
    hasSourceVideo: hasSrc,
    fileSize,
    width,
    height,
    duration,
    thumbUrl: hasOut ? `/api/video-thumb?path=${encodeURIComponent(it.outputPath)}` : '',
  };
}

function extractReelIdFromUrl(u) {
  const m = String(u || '').match(/(?:\/reel\/|\/videos\/|[?&]v=)(\d{8,})/i);
  return m ? m[1] : '';
}

function normStoryUrlForReuse(u) {
  const clean = unwrapRedirectUrl(String(u || '').trim());
  if (!/^https?:\/\//i.test(clean)) return '';
  try {
    const p = new URL(clean);
    p.hash = '';
    return p.href.replace(/\/+$/, '').toLowerCase();
  } catch {
    return clean.split('#')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function isOwnPublishedArticleUrl(rawUrl, settingsObj = null) {
  const clean = unwrapRedirectUrl(String(rawUrl || '').trim());
  if (!/^https?:\/\//i.test(clean)) return false;
  try {
    const host = new URL(clean).hostname.toLowerCase();
    if (/(^|\.)zaply\.live$/i.test(host)) return true;
    const cfgDom = String(settingsObj?.cmsConfig?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (cfgDom && cfgDom.includes('.') && (host === cfgDom || host.endsWith(`.${cfgDom}`))) return true;
    return false;
  } catch {
    return false;
  }
}

function checkScrapedJsonComplete(jsonPath) {
  if (!jsonPath || !fs.existsSync(jsonPath)) return { ok: false, count: 0 };
  try {
    const raw = fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    const chs = Array.isArray(data?.chapters) ? data.chapters : [];
    if (chs.length === 0) return { ok: false, count: 0 };
    const allHaveText = chs.every((c) => String(c?.content || c?.text || '').trim().length >= 100);
    return { ok: allHaveText, count: chs.length };
  } catch {
    return { ok: false, count: 0 };
  }
}

// Bản cào chỉ được dùng lại khi chắc còn đúng: do bộ cào mới tạo, đủ chương, và mới cào
// gần đây (nhiều trang đăng dần từng phần, bản cũ sẽ thiếu chương). Bài dán tay luôn giữ.
const SCRAPE_FRESH_MS = 3 * 60 * 60 * 1000;
function readTrustedScrape(jsonPath, sourceUrl = '', maxAgeMs = SCRAPE_FRESH_MS) {
  if (!checkScrapedJsonComplete(jsonPath).ok) return null;
  try {
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, ''));
    if (data.manualPasted) return data;
    if (!Array.isArray(data.missingChapters) || data.missingChapters.length > 0) return null;
    const age = Date.now() - Date.parse(data.scrapedAt || '');
    if (!(age >= 0 && age < maxAgeMs)) return null;
    const want = normStoryUrlForReuse(sourceUrl);
    if (want && ![data.sourceUrl, data.finalUrl].some((u) => normStoryUrlForReuse(u) === want)) return null;
    return data;
  } catch {
    return null;
  }
}

const toScrapedMeta = (sc) => ({
  title: sc.title,
  chapterCount: sc.chapterCount,
  totalChars: sc.totalChars,
  preview: sc.preview,
  jsonPath: sc.jsonPath,
  txtPath: sc.txtPath,
});

/**
 * Chuẩn bị dữ liệu trước khi đăng TTC: link chương và nội dung chương phải đến từ CÙNG một
 * bản cào. Bản cũ/thiếu thì cào lại. rescraped != null khi có bản cào mới cần lưu vào job.
 */
async function prepareStoryForTtc({ startUrl, scraped, maxChapters, outDir, slug, onLog }) {
  const fromData = (data, jsonPath) => ({
    chapterUrls: data.manualPasted ? [] : data.chapters.map((c) => unwrapRedirectUrl(c.url || '')).filter((u) => /^https:\/\//i.test(u)),
    skipUrlImport: Boolean(data.manualPasted),
    storyTitle: data.title || '',
    scrapedJsonPath: jsonPath,
    rescraped: null,
  });
  const viaDiscovery = async () => ({
    chapterUrls: await discoverChapterUrlsForTtc({ startUrl, maxChapters, onLog }),
    skipUrlImport: false,
    storyTitle: scraped?.title || '',
    scrapedJsonPath: scraped?.jsonPath || '',
    rescraped: null,
  });
  const cached = readTrustedScrape(scraped?.jsonPath, startUrl);
  if (cached) {
    const ready = fromData(cached, scraped.jsonPath);
    if (ready.skipUrlImport || ready.chapterUrls.length === cached.chapters.length) return ready;
  }
  if (!/treeiq\.biz/i.test(startUrl)) {
    if (scraped?.jsonPath) onLog('🔄 Bản cào đang lưu đã cũ hoặc thiếu chương — cào lại trước khi đăng để đủ và đúng chương.');
    let sc;
    try {
      sc = await scrapeStoryUrl({ url: startUrl, maxChapters, outDir, slug, onLog });
    } catch (err) {
      // Không cào lại được: dùng bản đủ chương đã có; chưa từng có bản nào thì để TTC tự nạp link.
      const older = readTrustedScrape(scraped?.jsonPath, startUrl, Infinity);
      if (older) {
        onLog(`⚠️ Không cào lại được (${err.message}) — dùng bản đã cào trước đó (${older.chapters.length} chương).`);
        return fromData(older, scraped.jsonPath);
      }
      if (scraped?.jsonPath) throw err;
      return viaDiscovery();
    }
    if (sc.missingChapters.length > 0) {
      throw new Error(`Bản cào thiếu chương ${sc.missingChapters.join(', ')} — chưa đăng để tránh truyện bị hụt chương. Hãy bấm "Cào" lại.`);
    }
    const ready = fromData(sc, sc.jsonPath);
    if (ready.chapterUrls.length === sc.chapters.length) return { ...ready, rescraped: toScrapedMeta(sc) };
  }
  return viaDiscovery();
}

function applyScrapedToJob(job, reel, meta) {
  if (!meta) return;
  reel.scraped = { ...meta };
  reel.scrapeStatus = 'done';
  reel.scrapeError = '';
  for (const it of (job.items || [])) {
    if (it.reelUrl !== reel.url) continue;
    it.scrapedTitle = meta.title;
    it.chapterCount = meta.chapterCount;
    it.scrapedJsonPath = meta.jsonPath;
    it.scrapedTxtPath = meta.txtPath;
  }
}

const scrapeDirOf = (job) => path.join(job.jobOutDir || path.join(job.outputDir || OUTPUTS_DIR, job.id), 'scraped');

function findReusableCompletedReel(currentJobId, reelUrl, sourceUrl, preloadedJobs = null) {
  const targetReelId = extractReelIdFromUrl(reelUrl);
  const targetSrcNorm = normStoryUrlForReuse(sourceUrl);
  if (!targetReelId && !targetSrcNorm) return null;
  const allJobs = Array.isArray(preloadedJobs) ? preloadedJobs : loadJobs();
  for (const j of allJobs) {
    if (!j || j.id === currentJobId) continue;
    for (const r of (j.reels || [])) {
      if (!r) continue;
      const rId = extractReelIdFromUrl(r.url || '');
      const rSrcNorm = normStoryUrlForReuse(r.sourceUrl || '');
      const rChapNorm = normStoryUrlForReuse(r.chap1Url || '');
      const hitByReel = Boolean(targetReelId && rId && targetReelId === rId);
      const hitBySrc = Boolean(targetSrcNorm && (targetSrcNorm === rSrcNorm || (rChapNorm && targetSrcNorm === rChapNorm)));
      if (!hitByReel && !hitBySrc) continue;

      const jsonCheck = (r.scrapeStatus === 'done' && r.scraped?.jsonPath)
        ? checkScrapedJsonComplete(r.scraped.jsonPath)
        : { ok: false, count: 0 };
      const chapCount = Number(r.scraped?.chapterCount || jsonCheck.count || 0);
      const ttcPubCnt = Number(r.ttcPublishedCount || 0);
      const isKnownPartialTtc = Boolean(
        r.ttcPartial
        || r.ttcStatus === 'error'
        || (ttcPubCnt > 0 && chapCount >= 2 && ttcPubCnt < chapCount)
      );
      const hasChap = Boolean(r.chap1Url && /^https?:\/\//i.test(r.chap1Url) && !isKnownPartialTtc);
      // Truyện đã đăng xong thì giữ; chưa đăng được thì chỉ dùng lại bản cào còn mới.
      const hasScrapedFile = jsonCheck.ok && (hasChap || Boolean(readTrustedScrape(r.scraped.jsonPath, sourceUrl)));
      if (!hasScrapedFile && !hasChap) continue;
      return {
        jobId: j.id,
        matchedBy: hitByReel ? 'reel' : 'source',
        sourceUrl: r.sourceUrl || '',
        cleanCaption: r.cleanCaption || '',
        rawCaption: r.rawCaption || '',
        scraped: hasScrapedFile ? r.scraped : null,
        chap1Url: hasChap ? r.chap1Url : '',
      };
    }
  }
  return null;
}

function isJobItemComplete(job, reel, item) {
  if (!item) return false;
  // 1. Rendered video must succeed and exist on disk
  if (item.status !== 'done') return false;
  if (!item.outputPath || !fs.existsSync(item.outputPath)) return false;
  // 2. Source Reel download must have succeeded
  if (reel && reel.status && reel.status !== 'downloaded') return false;
  // 3. Story/article scraping must have succeeded with content
  const hasScraped = Boolean(
    item.scrapedJsonPath
    || item.scrapedTxtPath
    || item.scrapedTitle
    || reel?.scraped?.title
    || reel?.scraped?.jsonPath
  );
  if (job?.skipDownloadAndScrape) {
    if (!hasScraped) return false;
  } else {
    if (reel && reel.scrapeStatus !== 'done') return false;
    if (!hasScraped) return false;
  }
  // 4. TTC Studio must not be errored/pending; if autoPublishTtc was enabled, it must have finished with Link Chap 1
  if (reel && ['error', 'publishing', 'queued'].includes(reel.ttcStatus)) return false;
  if (job?.autoPublishTtc) {
    const hasChap = Boolean(String(item.chapUrl || reel?.chap1Url || '').trim());
    if (!hasChap || (reel && reel.ttcStatus !== 'done')) return false;
  }
  return true;
}

async function buildAllContents({ onlyComplete = true } = {}) {
  const jobs = loadJobs();
  const manual = loadManualContents();
  const raw = [];
  for (const m of manual) {
    raw.push(enrichContentItem(m, 'Thủ công', m.createdAt));
  }
  for (const j of jobs) {
    for (const it of (j.items || [])) {
      if (onlyComplete) {
        const reel = (j.reels || []).find((r) => r.url === it.reelUrl)
          || ((j.reels || []).length === 1 ? j.reels[0] : null);
        if (!isJobItemComplete(j, reel, it)) continue;
      }
      raw.push(enrichContentItem(it, j.id, j.createdAt));
    }
  }
  return Promise.all(raw);
}

function findAndUpdateItem(itemId, updater) {
  const manual = loadManualContents();
  const mi = manual.findIndex((x) => x.itemId === itemId);
  if (mi >= 0) {
    const res = updater(manual[mi], manual, mi);
    saveJson(MANUAL_FILE, manual);
    return { source: 'manual', result: res };
  }
  const jobs = loadJobs();
  for (const j of jobs) {
    const ji = (j.items || []).findIndex((x) => x.itemId === itemId);
    if (ji >= 0) {
      const res = updater(j.items[ji], j.items, ji);
      saveJobs(jobs, j);
      return { source: 'job', job: j, result: res };
    }
  }
  return null;
}

function loadIcons() {
  const list = loadJson(ICONS_CATALOG, []);
  return list.filter((x) => x && x.path && fs.existsSync(x.path));
}

function tryRemoveBg(inputPath, outputPath) {
  return new Promise((resolve) => {
    const child = spawn('rembg', ['i', inputPath, outputPath], { windowsHide: true });
    let done = false;
    child.on('error', () => {
      if (done) return; done = true;
      resolve({ ok: false, reason: 'missing' });
    });
    child.on('close', (code) => {
      if (done) return; done = true;
      if (code === 0 && fs.existsSync(outputPath)) resolve({ ok: true });
      else resolve({ ok: false, reason: `exit_${code}` });
    });
  });
}

function sanitizeLayers(rawLayers) {
  if (!Array.isArray(rawLayers)) return null;
  const out = [];
  for (const l of rawLayers.slice(0, 20)) {
    if (!l || typeof l !== 'object') continue;
    const id = String(l.id || `lyr_${crypto.randomBytes(3).toString('hex')}`).slice(0, 48);
    if (l.type === 'text') {
      out.push({
        id,
        type: 'text',
        name: String(l.name || l.text || 'Text CTA').split(/\r?\n/)[0].trim().slice(0, 40) || 'Text CTA',
        text: String(l.text ?? ''),
        fontPath: String(l.fontPath || '').trim(),
        size: Math.max(12, Math.min(160, Number(l.size ?? 46))),
        color: String(l.color || '#FFFFFF'),
        strokeColor: String(l.strokeColor || '#000000'),
        strokeWidth: Math.max(0, Math.min(24, Number(l.strokeWidth ?? 3))),
        bg: l.bg !== false,
        bgColor: String(l.bgColor || '#000000'),
        bgOpacity: Math.max(0, Math.min(100, Number(l.bgOpacity ?? 55))),
        xPct: Math.max(0, Math.min(100, Number(l.xPct ?? 50))),
        yPct: Math.max(0, Math.min(100, Number(l.yPct ?? 18))),
        anim: ['none', 'typewriter', 'drop', 'bounce', 'wiggle', 'blink', 'pulse', 'slide'].includes(l.anim) ? l.anim : 'none',
        animSpeed: Math.max(0.5, Math.min(10, Number(l.animSpeed ?? 5.0))),
        start: l.start !== '' && l.start !== null && l.start !== undefined ? Math.max(0, Number(l.start)) : '',
        end: l.end !== '' && l.end !== null && l.end !== undefined ? Math.max(0, Number(l.end)) : '',
      });
    } else if (l.type === 'image') {
      out.push({
        id,
        type: 'image',
        name: String(l.name || 'Ảnh phủ').trim().slice(0, 40) || 'Ảnh phủ',
        sourceType: l.sourceType === 'video_frame' ? 'video_frame' : 'image',
        path: String(l.path || '').trim(),
        widthPct: Math.max(5, Math.min(300, Number(l.widthPct ?? 100))),
        heightPct: Math.max(0, Math.min(300, Number(l.heightPct ?? 0))),
        xPct: Math.max(-200, Math.min(300, Number(l.xPct ?? 50))),
        yPct: Math.max(-200, Math.min(300, Number(l.yPct ?? 100))),
        ...(l.freePos ? {
          freePos: true,
          leftPct: Math.max(-250, Math.min(350, Number(l.leftPct ?? 0))),
          topPct: Math.max(-250, Math.min(350, Number(l.topPct ?? 0))),
        } : {}),
        fit: ['cover', 'contain', 'stretch'].includes(l.fit) ? l.fit : 'cover',
        flipH: Boolean(l.flipH),
        flipV: Boolean(l.flipV),
        opacity: Math.max(0, Math.min(100, Number(l.opacity ?? 100))),
        blur: Math.max(0, Math.min(50, Number(l.blur ?? 0))),
        radius: Math.max(0, Math.min(150, Number(l.radius ?? 0))),
        start: l.start !== '' && l.start !== null && l.start !== undefined ? Math.max(0, Number(l.start)) : '',
        end: l.end !== '' && l.end !== null && l.end !== undefined ? Math.max(0, Number(l.end)) : '',
      });
    }
  }
  return out;
}

function loadOutros() {
  const list = loadJson(OUTROS_CATALOG, []);
  return list.filter((o) => o && o.path && fs.existsSync(o.path));
}

function extractVideoThumb(videoPath, thumbPath) {
  return new Promise((resolve) => {
    const ff = resolveBinary('ffmpeg');
    if (!ff) return resolve(false);
    const child = spawn(ff, ['-y', '-ss', '0.5', '-i', videoPath, '-frames:v', '1', '-vf', 'scale=160:-1', '-q:v', '4', thumbPath], { windowsHide: true });
    child.on('close', (code) => resolve(code === 0 && fs.existsSync(thumbPath)));
    child.on('error', () => resolve(false));
  });
}

function loadFonts() {
  const items = [];
  // 1. Built-in modern bold Google Fonts (OFL) — similar to CapCut's Lumdash / viral Reels fonts!
  const studioLabels = {
    'Kanit-BlackItalic.ttf': '★ Kanit Black Italic (Rất giống mẫu CapCut!)',
    'RacingSansOne-Regular.ttf': '★ Racing Sans One (Nghiêng đậm tốc độ)',
    'BarlowCondensed-BlackItalic.ttf': '★ Barlow Condensed Black Italic (Nghiêng mạnh)',
    'ChakraPetch-BoldItalic.ttf': '★ Chakra Petch Bold Italic (Vuông hiện đại)',
    'FasterOne-Regular.ttf': 'Faster One (Nét sọc tốc độ như Lumdash)',
    'RussoOne-Regular.ttf': 'Russo One (Đậm khỏe, dễ đọc)',
    'DelaGothicOne-Regular.ttf': 'Dela Gothic One (Rất đậm rộng)',
    'RubikMonoOne-Regular.ttf': 'Rubik Mono One (Đậm vuông)',
    'ArchivoBlack-Regular.ttf': 'Archivo Black (Đậm gọn, nổi bật)',
    'Poppins-Black.ttf': 'Poppins Black (Tròn hiện đại)',
    'Poppins-ExtraBold.ttf': 'Poppins ExtraBold (Đẹp, dễ đọc)',
    'Montserrat-Black.ttf': 'Montserrat Black (Viral Reels)',
    'BebasNeue-Regular.ttf': 'Bebas Neue (Cao gọn điện ảnh)',
    'BricolageGrotesque-Bold.ttf': 'Bricolage Grotesque Bold',
  };
  if (fs.existsSync(FONTS_DIR)) {
    for (const f of fs.readdirSync(FONTS_DIR).filter((x) => /\.(ttf|otf)$/i.test(x)).sort()) {
      const full = path.join(FONTS_DIR, f);
      const id = 'rsfont_' + safeFileName(path.basename(f, path.extname(f)));
      items.push({
        id,
        label: studioLabels[f] || path.basename(f, path.extname(f)),
        path: full,
        url: `/api/font-file?path=${encodeURIComponent(full)}`,
        custom: false,
      });
    }
  }
  // 2. User-uploaded custom fonts in assets/
  if (fs.existsSync(ASSETS_DIR)) {
    for (const f of fs.readdirSync(ASSETS_DIR).filter((x) => /\.(ttf|otf)$/i.test(x))) {
      const full = path.join(ASSETS_DIR, f);
      const id = 'rsfont_' + safeFileName(path.basename(f, path.extname(f)));
      items.push({
        id,
        label: `Custom: ${path.basename(f, path.extname(f))}`,
        path: full,
        url: `/api/font-file?path=${encodeURIComponent(full)}`,
        custom: true,
      });
    }
  }
  // 3. Curated Windows system fonts
  const winFontsDir = 'C:\\Windows\\Fonts';
  const curated = [
    ['Impact (Windows)', 'impact.ttf'],
    ['Arial Bold (Windows)', 'arialbd.ttf'],
    ['Segoe UI Bold (Windows)', 'segoeuib.ttf'],
    ['Tahoma Bold (Windows)', 'tahomabd.ttf'],
    ['Verdana Bold (Windows)', 'verdanab.ttf'],
    ['Trebuchet MS Bold (Windows)', 'trebucbd.ttf'],
    ['Georgia Bold (Windows)', 'georgiab.ttf'],
    ['Times New Roman Bold (Windows)', 'timesbd.ttf'],
    ['Calibri Bold (Windows)', 'calibrib.ttf'],
  ];
  for (const [label, file] of curated) {
    const full = path.join(winFontsDir, file);
    if (fs.existsSync(full)) {
      const id = 'rsfont_' + safeFileName(path.basename(file, path.extname(file)));
      items.push({
        id,
        label,
        path: full,
        url: `/api/font-file?path=${encodeURIComponent(full)}`,
        custom: false,
      });
    }
  }
  return items;
}

function loadLuts() {
  const catalog = loadJson(path.join(LUTS_DIR, 'catalog.json'), []);
  const byFile = new Map(catalog.map((c) => [c.file.toLowerCase(), c]));
  const items = [];
  if (fs.existsSync(LUTS_DIR)) {
    for (const f of fs.readdirSync(LUTS_DIR).filter((x) => x.toLowerCase().endsWith('.cube')).sort()) {
      const meta = byFile.get(f.toLowerCase()) || {};
      items.push({
        file: f,
        path: path.join(LUTS_DIR, f),
        title: meta.title || path.basename(f, '.cube'),
        desc: meta.desc || 'LUT tùy chỉnh',
        tag: meta.tag || 'Custom',
      });
    }
  }
  return items;
}

const sseClients = new Set();
const logsBuffer = [];
const MAX_LOGS = 500;
const activeJobs = new Map(); // jobId -> { cancelled, children: Set<ChildProcess> }

function loadJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function loadSettings() {
  return {
    defaultOutputDir: OUTPUTS_DIR,
    concurrency: 2,
    useGpuEncode: false,
    defaultSubModel: 'small.en',
    cookiesPath: '',
    fbPosterFormat: true,
    updateUrl: DEFAULT_UPDATE_URL,
    autoUpdate: true,
    cmsConfig: {
      type: 'ttc_studio',
      portalUrl: '',
      domain: '',
      email: '',
      siteId: '',
      postMode: '1_chap',
      publishStatus: 'PUBLISHED',
      hasPassword: false,
    },
    ...loadJson(SETTINGS_FILE, {}),
  };
}

function sanitizeSettingsForClient(s) {
  const copy = { ...s };
  if (copy.cmsConfig) {
    const c = { ...copy.cmsConfig };
    c.hasPassword = Boolean(c.password || c.hasPassword);
    delete c.password;
    copy.cmsConfig = c;
  }
  return copy;
}

function loadPresets() {
  return loadJson(PRESETS_FILE, []);
}

// ================= KHO JOB =================
// Mọi job nằm trong bộ nhớ, một bản duy nhất dùng chung, nên các job chạy song song
// không ghi đè lên nhau. Khi có thay đổi chỉ đúng các trường vừa đổi được ghi nối vào
// jobs.wal.jsonl và gửi ra giao diện. jobs.json (định dạng cũ) được gộp lại định kỳ.
const JOBS_WAL_FILE = path.join(__dirname, 'jobs.wal.jsonl');
const MAX_JOBS = 50;
const JOB_TICK_MS = 500;
const WAL_COMPACT_BYTES = 8 * 1024 * 1024;
const WAL_COMPACT_IDLE_MS = 5000;

const jobStore = {
  list: null, // các job đang sống
  base: new Map(), // jobId -> bản chụp trường đã ghi lần cuối
  snaps: new WeakMap(), // mảng do loadJobs trả ra -> các job có trong đó lúc đọc
  detached: new WeakSet(), // bản job của lượt chạy đã bị hủy
  dirty: new Set(),
  orderDirty: false,
  writable: false, // chỉ ghi khi server này giữ được cổng (mở tool 2 lần không phá dữ liệu)
  timer: null,
  idleTimer: null,
  pendingLines: [],
  walBytes: 0,
  compactAfter: 0,
  warned: false,
};

const fieldKey = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
const isGone = (v) => v === undefined || typeof v === 'function';

// So sánh object với bản chụp (Map), cập nhật bản chụp và trả về phần khác nhau.
function diffFields(obj, seen, skip) {
  let set = null;
  let del = null;
  for (const k of Object.keys(obj)) {
    if (skip && skip.has(k)) continue;
    const v = obj[k];
    if (isGone(v)) continue;
    const key = fieldKey(v);
    if (!seen.has(k) || !Object.is(seen.get(k), key)) {
      (set ||= {})[k] = v;
      seen.set(k, key);
    }
  }
  for (const k of seen.keys()) {
    if (isGone(obj[k])) { (del ||= []).push(k); }
  }
  if (del) for (const k of del) seen.delete(k);
  return set || del ? [set || {}, del || []] : null;
}

const JOB_ROWS = ['reels', 'items'];
const JOB_ROW_SKIP = new Set(JOB_ROWS);

function diffJob(job) {
  let b = jobStore.base.get(job.id);
  const isNew = !b;
  if (isNew) {
    b = { head: new Map(), reels: [], items: [] };
    jobStore.base.set(job.id, b);
  }
  const patch = { id: job.id };
  let changed = false;
  const h = diffFields(job, b.head, JOB_ROW_SKIP);
  if (h) { patch.head = h; changed = true; }
  for (const name of JOB_ROWS) {
    const rows = Array.isArray(job[name]) ? job[name] : [];
    const seen = b[name];
    const out = [];
    const oldLen = seen.length;
    seen.length = Math.min(seen.length, rows.length);
    for (let i = 0; i < rows.length; i++) {
      if (!seen[i]) seen[i] = new Map();
      const d = diffFields(rows[i] || {}, seen[i], null);
      if (d) out.push([i, d[0], d[1]]);
    }
    if (out.length || oldLen !== rows.length) { patch[name] = { n: rows.length, rows: out }; changed = true; }
  }
  if (isNew) return { full: job };
  return changed ? patch : null;
}

function applyFields(obj, set, del) {
  Object.assign(obj, set);
  for (const k of del || []) delete obj[k];
}

function applyJobPatch(job, p) {
  if (p.head) applyFields(job, p.head[0], p.head[1]);
  for (const name of JOB_ROWS) {
    if (!p[name]) continue;
    const rows = Array.isArray(job[name]) ? job[name] : (job[name] = []);
    rows.length = Math.min(rows.length, p[name].n);
    for (const [i, set, del] of p[name].rows) {
      if (!rows[i]) rows[i] = {};
      applyFields(rows[i], set, del);
    }
  }
}

const jobsFileMark = () => {
  try { const st = fs.statSync(JOBS_FILE); return `${st.size}:${Math.floor(st.mtimeMs)}`; } catch { return 'none'; }
};

function openJobStore() {
  if (jobStore.list) return jobStore.list;
  let list = [];
  if (fs.existsSync(JOBS_FILE)) {
    const raw = fs.readFileSync(JOBS_FILE, 'utf8').replace(/^\uFEFF/, '');
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data)) list = data.filter((j) => j && j.id);
      else throw new Error('jobs.json không phải danh sách');
    } catch (err) {
      // File hỏng: giữ lại một bản để cứu, không ghi đè mất dữ liệu.
      const bad = path.join(__dirname, `jobs.hong-${Date.now()}.json`);
      try { fs.copyFileSync(JOBS_FILE, bad); } catch {}
      console.error(`[JOBS] jobs.json bị hỏng (${err?.message || err}) — đã giữ bản gốc tại ${bad}`);
    }
  }
  // Phát lại các thay đổi chưa kịp gộp (tool bị tắt ngang / mất điện).
  if (fs.existsSync(JOBS_WAL_FILE)) {
    try {
      const lines = fs.readFileSync(JOBS_WAL_FILE, 'utf8').split('\n');
      let head = null;
      try { head = JSON.parse(lines[0]); } catch {}
      if (head && head.base === jobsFileMark()) {
        const byId = new Map(list.map((j) => [j.id, j]));
        for (const line of lines.slice(1)) {
          if (!line) continue;
          let p;
          try { p = JSON.parse(line); } catch { break; } // dòng cuối ghi dở
          if (p.full) byId.set(p.full.id, p.full);
          else if (p.order) {
            const next = new Map();
            for (const id of p.order) if (byId.has(id)) next.set(id, byId.get(id));
            byId.clear();
            for (const [id, j] of next) byId.set(id, j);
          } else if (byId.has(p.id)) applyJobPatch(byId.get(p.id), p);
        }
        list = [...byId.values()];
      }
    } catch (err) {
      console.error('[JOBS] Không đọc được jobs.wal.jsonl:', err?.message || err);
    }
  }
  jobStore.list = list;
  for (const j of list) diffJob(j); // chụp trạng thái ban đầu
  return list;
}

function loadJobs() {
  const arr = [...openJobStore()];
  jobStore.snaps.set(arr, new Map(arr.map((j) => [j.id, j])));
  return arr;
}

const getLiveJob = (id) => openJobStore().find((j) => j.id === id) || null;

// Ghi nhận danh sách job. Chỉ thêm/xóa/sắp xếp đúng như bên gọi đã làm; job được thêm
// hoặc xóa bởi nơi khác trong lúc đó vẫn được giữ nguyên. Truyền onlyJob nếu biết job nào đổi.
function saveJobs(jobs, onlyJob = null) {
  const live = openJobStore();
  const snap = jobStore.snaps.get(jobs) || new Map(live.map((j) => [j.id, j]));
  const liveById = new Map(live.map((j) => [j.id, j]));
  const given = new Set();
  const next = [];
  for (const j of jobs) {
    if (!j || !j.id || given.has(j.id)) continue;
    given.add(j.id);
    const cur = liveById.get(j.id);
    if (!cur) {
      if (!snap.has(j.id) && !jobStore.detached.has(j)) next.push(j); // job mới; còn lại là job đã bị xóa
      continue;
    }
    const replaced = j !== cur && snap.get(j.id) !== j && !jobStore.detached.has(j);
    next.push(replaced ? j : cur);
  }
  const others = live.filter((j) => !given.has(j.id) && !snap.has(j.id));
  let merged = [...others, ...next];
  if (merged.length > MAX_JOBS) {
    let extra = merged.length - MAX_JOBS;
    merged = merged.reverse().filter((j) => !(extra > 0 && !activeJobs.has(j.id) && extra--)).reverse();
  }
  if (merged.length !== live.length || merged.some((j, i) => j.id !== live[i].id)) jobStore.orderDirty = true;
  const keep = new Set(merged.map((j) => j.id));
  for (const id of [...jobStore.base.keys()]) if (!keep.has(id)) jobStore.base.delete(id);
  jobStore.list = merged;
  if (onlyJob) touchJob(onlyJob);
  else for (const j of merged) jobStore.dirty.add(j.id);
  for (const j of merged) if (!jobStore.base.has(j.id)) jobStore.dirty.add(j.id);
  scheduleJobTick();
}

function touchJob(job) {
  if (!job || jobStore.detached.has(job) || !getLiveJob(job.id)) return;
  jobStore.dirty.add(job.id);
  scheduleJobTick();
}

// Khi hủy job: tách bản đang dùng ra, để tác vụ cũ kết thúc trễ không ghi vào lượt chạy sau.
function detachLiveJob(id) {
  const i = openJobStore().findIndex((j) => j.id === id);
  if (i < 0) return;
  const old = jobStore.list[i];
  jobStore.list = [...jobStore.list];
  jobStore.list[i] = JSON.parse(JSON.stringify(old));
  jobStore.detached.add(old);
  jobStore.dirty.add(id);
  scheduleJobTick();
}

function scheduleJobTick() {
  if (jobStore.timer) return;
  jobStore.timer = setTimeout(() => { jobStore.timer = null; runJobTick(); }, JOB_TICK_MS);
  jobStore.timer.unref?.();
}

function runJobTick() {
  const ids = [...jobStore.dirty];
  jobStore.dirty.clear();
  const byId = new Map(openJobStore().map((j) => [j.id, j]));
  for (const id of ids) {
    const job = byId.get(id);
    if (!job) continue;
    const p = diffJob(job);
    if (!p) continue;
    jobStore.pendingLines.push(JSON.stringify(p));
    sendJobChange(job, p);
  }
  if (jobStore.orderDirty) {
    jobStore.orderDirty = false;
    jobStore.pendingLines.push(JSON.stringify({ order: jobStore.list.map((j) => j.id) }));
  }
  writeJobWal();
}

function writeJobWal() {
  if (!jobStore.writable || jobStore.pendingLines.length === 0) return;
  try {
    const head = jobStore.walBytes === 0 ? `${JSON.stringify({ base: jobsFileMark() })}\n` : '';
    const text = `${head}${jobStore.pendingLines.join('\n')}\n`;
    if (head) fs.writeFileSync(JOBS_WAL_FILE, text, 'utf8');
    else fs.appendFileSync(JOBS_WAL_FILE, text, 'utf8');
    jobStore.walBytes += Buffer.byteLength(text);
    jobStore.pendingLines = [];
    jobStore.warned = false;
  } catch (err) {
    // Ổ đầy / file bị khóa: giữ lại trong bộ nhớ và thử lại.
    if (!jobStore.warned) {
      jobStore.warned = true;
      pushLog(`⚠️ Chưa ghi được dữ liệu job, sẽ thử lại: ${err?.message || err}`, 'warn', 'JOBS');
    }
    setTimeout(writeJobWal, 3000).unref?.();
    return;
  }
  if (jobStore.walBytes > WAL_COMPACT_BYTES && Date.now() > jobStore.compactAfter) compactJobs();
  else {
    clearTimeout(jobStore.idleTimer);
    jobStore.idleTimer = setTimeout(compactJobs, WAL_COMPACT_IDLE_MS);
    jobStore.idleTimer.unref?.();
  }
}

// Gộp toàn bộ vào jobs.json (ghi file tạm rồi đổi tên, không bao giờ để file dở dang).
function compactJobs() {
  if (!jobStore.writable || !jobStore.list) return;
  clearTimeout(jobStore.idleTimer);
  const tmp = `${JOBS_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(jobStore.list, null, 1), 'utf8');
    fs.renameSync(tmp, JOBS_FILE);
    try { fs.rmSync(JOBS_WAL_FILE, { force: true }); } catch {}
    jobStore.walBytes = 0;
    jobStore.pendingLines = [];
  } catch (err) {
    jobStore.compactAfter = Date.now() + 30000;
    console.error('[JOBS] Chưa gộp được jobs.json, thay đổi vẫn nằm trong jobs.wal.jsonl:', err?.message || err);
  }
}

process.on('exit', () => {
  if (!jobStore.writable || !jobStore.list) return;
  compactJobs();
});

// ---------- Gửi thay đổi job ra giao diện ----------
const SSE_BUSY_BYTES = 1024 * 1024;

function sendJobChange(job, patch) {
  if (sseClients.size === 0) return;
  const payload = patch.full
    ? `event: job\ndata: ${JSON.stringify(job)}\n\n`
    : `event: job_patch\ndata: ${JSON.stringify(patch)}\n\n`;
  for (const res of sseClients) {
    try {
      if (res.destroyed || res.writableEnded) { sseClients.delete(res); continue; }
      // Tab nhận chậm: bỏ các bản vá, khi thông lại thì gửi bản đầy đủ mới nhất một lần.
      if (res._staleJobs || res.writableLength > SSE_BUSY_BYTES) {
        if (!res._staleJobs) {
          res._staleJobs = new Set();
          res.once('drain', () => {
            const stale = res._staleJobs;
            res._staleJobs = null;
            for (const id of stale) {
              const j = getLiveJob(id);
              if (j) res.write(`event: job\ndata: ${JSON.stringify(j)}\n\n`);
            }
          });
        }
        res._staleJobs.add(job.id);
        continue;
      }
      res.write(payload);
    } catch { sseClients.delete(res); }
  }
}

function broadcast(event, data) {
  if (event === 'job') { touchJob(data); return; }
  if (sseClients.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      if (res.destroyed || res.writableEnded) { sseClients.delete(res); continue; }
      if (res.writableLength > 1024 * 1024 && event === 'log') continue;
      res.write(payload);
    } catch { sseClients.delete(res); }
  }
}

function pushLog(text, level = 'info', tag = 'STUDIO') {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = {
      ts: new Date().toLocaleTimeString('vi-VN', { hour12: false }),
      tag,
      text: line.trim(),
      level,
    };
    logsBuffer.push(entry);
    if (logsBuffer.length > MAX_LOGS) logsBuffer.shift();
    broadcast('log', entry);
  }
}

function safeFileName(s) {
  return String(s || 'item').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'item';
}

const FOCUS_ONLY_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class WinFocus3 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_SHOWWINDOW = 0x0040;
  public static List<IntPtr> FindByPidOrProc(uint targetPid, string procRegex) {
    var list = new List<IntPtr>();
    var re = new System.Text.RegularExpressions.Regex(procRegex, System.Text.RegularExpressions.RegexOptions.IgnoreCase);
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      if (GetWindowText(h, sb, 256) <= 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (targetPid > 0 && pid == targetPid) { list.Add(h); return true; }
      if (targetPid == 0) {
        try {
          var p = System.Diagnostics.Process.GetProcessById((int)pid);
          if (re.IsMatch(p.ProcessName)) list.Add(h);
        } catch {}
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static void ForceTop(IntPtr h) {
    IntPtr fg = GetForegroundWindow();
    uint fgPid, tgtPid;
    uint fgTid = GetWindowThreadProcessId(fg, out fgPid);
    uint curTid = GetCurrentThreadId();
    uint tgtTid = GetWindowThreadProcessId(h, out tgtPid);
    AttachThreadInput(curTid, fgTid, true);
    AttachThreadInput(curTid, tgtTid, true);
    ShowWindow(h, 9);
    SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    SetWindowPos(h, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
    SetForegroundWindow(h);
    AttachThreadInput(curTid, tgtTid, false);
    AttachThreadInput(curTid, fgTid, false);
  }
}
"@
$targetPid = [uint32]($env:RS_TARGET_PID)
$hint = $env:RS_PROC_HINT
$excludeSet = @{}
if ($env:RS_EXCLUDE) {
  foreach ($s in ($env:RS_EXCLUDE -split ',')) {
    if ($s) { $excludeSet[$s] = $true }
  }
}
$target = [IntPtr]::Zero
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 150
  $hits = [WinFocus3]::FindByPidOrProc($targetPid, $hint)
  if ($hits.Count -eq 0 -and $targetPid -gt 0) {
    # Fallback: Chrome may hand off to existing browser-profile process
    $hits = [WinFocus3]::FindByPidOrProc(0, $hint) | Where-Object { -not $excludeSet.ContainsKey($_.ToString()) }
  }
  if ($hits.Count -gt 0) { $target = $hits[0]; break }
}
if ($target -ne [IntPtr]::Zero) {
  [WinFocus3]::ForceTop($target)
  Start-Sleep -Milliseconds 300
  [WinFocus3]::ForceTop($target)
}
`;

function focusWindowAsync(targetPid, procHint, excludeHwnds = '') {
  const b64 = Buffer.from(FOCUS_ONLY_PS, 'utf16le').toString('base64');
  spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      RS_TARGET_PID: String(targetPid || 0),
      RS_PROC_HINT: String(procHint || ''),
      RS_EXCLUDE: String(excludeHwnds || ''),
    },
  }).unref();
}

function openFolderOnTop(targetPath) {
  const child = spawn('explorer.exe', [targetPath], { detached: true, stdio: 'ignore' });
  child.unref();
  focusWindowAsync(0, 'explorer', '');
}

function killProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    proc.kill('SIGTERM');
  }
}

// Video nào đang được render bởi ai. Tránh hai nơi cùng render một video (pipeline và "render bù").
const renderClaims = new Map(); // itemId -> chủ (coi như trống nếu chủ đã bị hủy)
function claimRender(itemId, owner) {
  const cur = renderClaims.get(itemId);
  if (cur && cur !== owner && !cur.cancelled) return false;
  renderClaims.set(itemId, owner);
  return true;
}
function releaseRender(itemId, owner) {
  if (renderClaims.get(itemId) === owner) renderClaims.delete(itemId);
}

// Video Facebook đã xóa / riêng tư / không còn: bỏ khỏi job. Lỗi khác (mất mạng, thiếu yt-dlp,
// đầy ổ...) thì giữ lại, vì đó không phải lỗi của link và chạy lại có thể tải được.
const VIDEO_GONE = /no video found|not available|unavailable|isn.t available|private|been (?:removed|deleted)|no longer (?:available|exists)|HTTP Error (?:404|410)|unsupported url/i;
const isVideoGone = (msg) => VIDEO_GONE.test(String(msg || ''));

// Dòng reel chỉ đánh dấu "removed" (giữ nguyên vị trí vì các tác vụ khác đang dùng số thứ tự),
// còn video của nó thì gỡ hẳn khỏi danh sách.
function dropDeadReel(job, reel) {
  reel.status = 'removed';
  reel.scrapeStatus = 'skipped';
  job.items = (job.items || []).filter((it) => it.reelUrl !== reel.url);
}

async function runPipelineJob(jobId, { isResume = false } = {}) {
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return;

  const ctrl = {
    cancelled: false,
    paused: false,
    children: new Set(),
    onCancel: null,
    pauseWaiters: [],
    wakePause() {
      const list = this.pauseWaiters;
      this.pauseWaiters = [];
      for (const r of list) r();
    },
  };
  const waitIfPaused = async () => {
    while (ctrl.paused && !ctrl.cancelled) {
      await new Promise((resolve) => ctrl.pauseWaiters.push(resolve));
    }
  };
  activeJobs.set(jobId, ctrl);
  const settings = loadSettings();
  const allPresets = loadPresets();
  const selectedPresets = job.presetIds
    .map((pid) => allPresets.find((p) => p.id === pid))
    .filter(Boolean);

  const persistJob = () => {
    if (!ctrl.cancelled) touchJob(job);
  };

  const reelCache = new Map();
  // On Resume: preserve already-done items & downloaded reels, re-queue unfinished ones cleanly
  if (isResume) {
    let resetItems = 0;
    for (const r of (job.reels || [])) {
      if (r.status === 'downloaded' && r.meta?.videoPath && fs.existsSync(r.meta.videoPath)) {
        reelCache.set(r.url, r.meta);
      } else if (r.status === 'downloading') {
        r.status = 'pending';
      }
      if (r.scrapeStatus === 'scraping') r.scrapeStatus = 'pending';
      if (r.ttcStatus === 'publishing' || r.ttcStatus === 'queued') r.ttcStatus = r.chap1Url ? 'done' : undefined;
    }
    for (const it of (job.items || [])) {
      if (it.status === 'done' && it.outputPath && fs.existsSync(it.outputPath)) continue;
      if (['pending', 'queued_render', 'rendering', 'cancelled', 'waiting_article'].includes(it.status)) {
        const parentReel = (job.reels || []).find((r) => r.url === it.reelUrl);
        const dlReady = parentReel?.status === 'downloaded' && (it.sourceVideoPath || parentReel?.meta?.videoPath);
        const needScrapeFirst = job.autoScrape !== false && !job.skipDownloadAndScrape && parentReel?.scrapeStatus !== 'done';
        it.status = dlReady ? (needScrapeFirst ? 'waiting_article' : 'queued_render') : 'pending';
        if (dlReady && !it.sourceVideoPath && parentReel?.meta?.videoPath) {
          it.sourceVideoPath = parentReel.meta.videoPath;
        }
        it.progress = 0;
        resetItems++;
      }
    }
    pushLog(`▶ Tiếp tục chạy job ${jobId} (${resetItems} mục còn lại — giữ nguyên các bài đã xong!)`, 'info', jobId);
  }

  job.status = 'running';
  delete job.pausedAt;
  job.startedAt = job.startedAt || new Date().toISOString();
  persistJob();

  const jobOutDir = path.join(job.outputDir || settings.defaultOutputDir || OUTPUTS_DIR, jobId);
  fs.mkdirSync(jobOutDir, { recursive: true });
  job.jobOutDir = jobOutDir;

  // Streaming render queue: start FFmpeg rendering IMMEDIATELY as soon as each Reel finishes Scrape (+ optional TTC)!
  const concurrency = Math.max(1, Math.min(8, Number(job.concurrency || settings.concurrency || 2)));
  const renderQueue = [];
  const enqueuedItemIds = new Set();
  const reservedOutPaths = new Set();
  const subCache = new Map(); // cache Whisper transcript per (sourceVideoPath|lang|speed)
  let producerDone = false;
  let renderWaiters = [];
  const wakeRenderWorkers = () => {
    const list = renderWaiters;
    renderWaiters = [];
    for (const r of list) r();
  };
  ctrl.onCancel = () => {
    ctrl.wakePause();
    wakeRenderWorkers();
  };

  const enqueueRenderForReel = (reelUrl) => {
    if (ctrl.cancelled) return;
    let added = 0;
    for (const it of job.items) {
      if (it.reelUrl === reelUrl && it.status === 'queued_render' && !enqueuedItemIds.has(it.itemId)) {
        enqueuedItemIds.add(it.itemId);
        renderQueue.push(it);
        added++;
      }
    }
    if (added > 0) {
      pushLog(`🎬 Đã đưa ${added} video hoàn tất cào/TTC vào render ngay!`, 'info', jobId);
      wakeRenderWorkers();
    }
  };

  const nextRenderItem = async () => {
    while (!ctrl.cancelled) {
      if (renderQueue.length > 0) return renderQueue.shift();
      if (producerDone) return null;
      await new Promise((resolve) => renderWaiters.push(resolve));
    }
    return null;
  };

  const runRenderWorker = async () => {
    while (!ctrl.cancelled) {
      await waitIfPaused();
      if (ctrl.cancelled) break;
      const item = await nextRenderItem();
      if (!item || ctrl.cancelled) break;
      await waitIfPaused();
      if (ctrl.cancelled) {
        if (item.status !== 'done') item.status = 'cancelled';
        break;
      }
      if (item.status === 'done' && item.outputPath && fs.existsSync(item.outputPath)) continue;
      if (!claimRender(item.itemId, ctrl)) continue;
      const preset = selectedPresets.find((p) => p.id === item.presetId);
      if (!preset) {
        item.status = 'error';
        item.error = 'Không tìm thấy Preset.';
        releaseRender(item.itemId, ctrl);
        persistJob();
        continue;
      }

      item.status = 'rendering';
      item.progress = 1;
      persistJob();

      const baseName = `${safeFileName(item.reelId || 'reel')}_${safeFileName(preset.name)}`;
      let outName = `${baseName}.mp4`;
      let outPath = path.join(jobOutDir, outName);
      let verIdx = 2;
      while (fs.existsSync(outPath) || reservedOutPaths.has(outPath)) {
        outName = `${baseName}_v${verIdx++}.mp4`;
        outPath = path.join(jobOutDir, outName);
      }
      reservedOutPaths.add(outPath);

      try {
        let precomputedWords = null;
        if (preset.subEnabled) {
          const cacheKey = `${item.sourceVideoPath}|${preset.subModel || 'small.en'}|${preset.subLang || 'auto'}|${preset.speed || 1}`;
          if (subCache.has(cacheKey)) {
            precomputedWords = subCache.get(cacheKey);
          } else {
            pushLog(`🎙 Đang tạo phụ đề tự động bằng Whisper offline (${preset.subModel || 'small.en'})...`, 'info', jobId);
            const tr = await transcribeVideo({
              videoPath: item.sourceVideoPath,
              language: preset.subLang || 'auto',
              modelId: preset.subModel || 'small.en',
              speed: preset.speed || 1,
              onLog: (m) => pushLog(m, 'info', jobId),
              onChild: (child) => ctrl.children.add(child),
            });
            precomputedWords = tr.words;
            subCache.set(cacheKey, precomputedWords);
          }
        }
        pushLog(`🎬 Đang render: ${outName}`, 'info', jobId);
        let lastBroadcast = 0;
        const rRes = await renderWithPreset({
          inputPath: item.sourceVideoPath,
          outputPath: outPath,
          preset,
          precomputedWords,
          onLog: (m) => pushLog(m, 'info', jobId),
          onChild: (child) => ctrl.children.add(child),
          onProgress: (pct) => {
            item.progress = pct;
            if (Date.now() - lastBroadcast > 700 || pct === 100) {
              lastBroadcast = Date.now();
              broadcast('job', job);
            }
          },
        });
        // Final lossless metadata scrub right after render before publishing to output/export!
        const finalStrip = await stripVideoMetadata(outPath).catch(() => ({ ok: false }));
        if (finalStrip?.ok) {
          pushLog(`🛡 Đã xóa sạch Metadata lần cuối (sau render): ${outName}`, 'info', jobId);
        }
        const parentReel = job.reels.find((r) => r.url === item.reelUrl);
        item.metaStrippedL1 = Boolean(item.metaStrippedL1 || parentReel?.meta?.metadataStripped);
        item.metaStrippedL2 = Boolean(rRes?.metadataCleaned || finalStrip?.ok);
        item.metaStrippedFinal = Boolean(finalStrip?.ok);
        item.status = 'done';
        item.progress = 100;
        item.outputPath = outPath;
        item.finishedAt = new Date().toISOString();
        pushLog(`✅ Hoàn tất: ${outName}${item.metaStrippedL1 && item.metaStrippedL2 ? ' (🛡 Meta ×2)' : ''}`, 'success', jobId);
      } catch (err) {
        if (ctrl.cancelled) {
          item.status = 'cancelled';
          item.error = 'Đã hủy bởi người dùng.';
        } else {
          item.status = 'error';
          item.error = err?.message || String(err);
          pushLog(`❌ Lỗi render ${outName}: ${item.error}`, 'error', jobId);
        }
      }
      releaseRender(item.itemId, ctrl);
      persistJob();
    }
  };

  // Start render worker pool immediately so completed Reels render right away without waiting for slower ones!
  const renderPoolPromise = Promise.all(Array.from({ length: concurrency }, () => runRenderWorker()));

  // Step 1/3 & 2/3: Skipped cleanly for rerender-only clone jobs (reuses downloaded video, caption, scraped story & Link Chap 1!)
  const jobConc = concurrency;
  if (job.skipDownloadAndScrape) {
    pushLog(`🎨 [Nhân bản Preset] Bỏ qua tải/cào/TTC — chỉ render ${job.items.length} biến thể và giữ nguyên caption & Link Chap 1!`, 'info', jobId);
    for (const it of job.items) {
      if (it.status === 'queued_render' && !enqueuedItemIds.has(it.itemId)) {
        enqueuedItemIds.add(it.itemId);
        renderQueue.push(it);
      }
    }
    wakeRenderWorkers();
  } else {
  const dlConc = Math.max(1, Math.min(4, job.reels.length));
  pushLog(`📥 [Bước 1/3] Bắt đầu tải ${job.reels.length} video song song (${dlConc} luồng)...`, 'info', jobId);
  let dlCursor = 0;
  const runDownloadWorker = async () => {
    while (!ctrl.cancelled) {
      await waitIfPaused();
      if (ctrl.cancelled) break;
      const i = dlCursor++;
      if (i >= job.reels.length) break;
      const reel = job.reels[i];
      if (reel.status === 'removed') continue;
      if (isResume && reel.status === 'downloaded' && reel.meta?.videoPath && fs.existsSync(reel.meta.videoPath)) {
        reelCache.set(reel.url, reel.meta);
        continue;
      }
      reel.status = 'downloading';
      persistJob();
      try {
        const tryDownload = () => downloadReel({
          url: reel.url,
          outDir: path.join(DOWNLOADS_DIR, jobId),
          cookiesPath: settings.cookiesPath || '',
          onLog: (m) => pushLog(m, 'info', `REEL#${i + 1}`),
          onChild: (child) => ctrl.children.add(child),
        });
        let dl;
        try {
          dl = await tryDownload();
        } catch (firstErr) {
          if (ctrl.cancelled || /yt-dlp trên máy/i.test(String(firstErr?.message))) throw firstErr;
          pushLog(`↻ Tải lỗi, thử lại lần nữa sau 4 giây...`, 'warn', `REEL#${i + 1}`);
          await new Promise((r) => setTimeout(r, 4000));
          if (ctrl.cancelled) throw firstErr;
          dl = await tryDownload();
        }
        reel.error = '';
        reel.status = 'downloaded';
        reel.meta = dl;
        reel.sourceUrl = (dl.sourceUrls && dl.sourceUrls[0]) || '';
        reelCache.set(reel.url, dl);

        const mustWaitScrapeNow = job.autoScrape !== false && !job.skipDownloadAndScrape;
        for (const item of job.items) {
          if (item.reelUrl === reel.url) {
            item.reelId = dl.id;
            item.rawCaption = dl.rawCaption;
            item.cleanCaption = dl.cleanCaption;
            item.sourceUrls = dl.sourceUrls;
            item.sourceVideoPath = dl.videoPath;
            if (job.targetProject) item.project = job.targetProject;
            // Strict gate: ONLY queue render immediately if autoScrape is OFF; otherwise wait until scrape succeeds!
            item.status = mustWaitScrapeNow ? 'waiting_article' : 'queued_render';
          }
        }
        persistJob();
      } catch (err) {
        reel.status = 'error';
        reel.error = err?.message || String(err);
        if (!ctrl.cancelled && isVideoGone(reel.error)) {
          dropDeadReel(job, reel);
          pushLog(`🗑 Đã tự bỏ ${reel.url} khỏi danh sách: video không còn hoặc không xem được công khai.`, 'warn', `REEL#${i + 1}`);
          persistJob();
          continue;
        }
        pushLog(`❌ Lỗi tải ${reel.url}: ${reel.error}`, 'error', `REEL#${i + 1}`);
        for (const item of job.items) {
          if (item.reelUrl === reel.url) {
            item.status = 'error';
            item.error = reel.error;
          }
        }
        persistJob();
      }
    }
  };
  await Promise.all(Array.from({ length: dlConc }, () => runDownloadWorker()));
  const downloadedCount = job.reels.filter((r) => r.status === 'downloaded').length;
  pushLog(`✅ [Bước 1/3] Hoàn tất tải video: ${downloadedCount}/${job.reels.length} thành công${job.reels.some((r) => r.status === 'removed') ? `, đã tự bỏ ${job.reels.filter((r) => r.status === 'removed').length} link không tải được` : ''}.`, 'info', jobId);

  // Step 2/3: Parallel Scrape (up to 8 workers + 6 chapters/story) overlapped with warm single-Chrome FIFO TTC publishing!
  if (!ctrl.cancelled && downloadedCount > 0) {
    const readyIndices = job.reels
      .map((r, idx) => (r.status === 'downloaded' ? idx : -1))
      .filter((idx) => idx >= 0)
      .sort((a, b) => {
        // Prioritize Reels that ALREADY have a caption story link first so FB comment scans NEVER block them!
        const hasA = Boolean(job.reels[a].sourceUrl || reelCache.get(job.reels[a].url)?.sourceUrls?.[0]);
        const hasB = Boolean(job.reels[b].sourceUrl || reelCache.get(job.reels[b].url)?.sourceUrls?.[0]);
        if (hasA !== hasB) return hasA ? -1 : 1;
        return a - b;
      });
    const scrapeConc = Math.max(1, Math.min(8, readyIndices.length));
    if (job.autoScrape !== false || job.autoPublishTtc) {
      pushLog(`📰 [Bước 2/3] Cào báo song song ${scrapeConc} luồng (ưu tiên bài có sẵn link caption trước)${job.autoPublishTtc ? ' + đăng TTC gối đầu' : ''} cho ${downloadedCount} video...`, 'info', jobId);
    }

    let scCursor = 0;
    let fbAuthDead = false;
    const ttcPromises = [];

    const runScrapeWorker = async () => {
      while (!ctrl.cancelled) {
        await waitIfPaused();
        if (ctrl.cancelled) break;
        const pos = scCursor++;
        if (pos >= readyIndices.length) break;
        const i = readyIndices[pos];
        const reel = job.reels[i];
        if (isResume && (reel.scrapeStatus === 'done' || reel.scrapeStatus === 'skipped')) {
          const allItemsDone = job.items
            .filter((it) => it.reelUrl === reel.url)
            .every((it) => it.status === 'done' && it.outputPath && fs.existsSync(it.outputPath));
          if (allItemsDone && (!job.autoPublishTtc || reel.chap1Url)) continue;
          if (!job.autoPublishTtc || reel.chap1Url) {
            enqueueRenderForReel(reel.url);
            continue;
          }
        }
        const dl = reelCache.get(reel.url) || reel.meta || {};
        let primarySrc = unwrapRedirectUrl(reel.sourceUrl || (dl.sourceUrls && dl.sourceUrls[0]) || '');
        if (primarySrc) reel.sourceUrl = primarySrc;

        // If caption had no story/article link, inspect Page owner's comments (warm Chrome + 40s hard timeout!)
        if (!primarySrc && job.autoCommentLink !== false && /facebook\.com/i.test(reel.url)) {
          if (fbAuthDead) {
            reel.scrapeError = 'Bỏ qua quét bình luận FB (phiên Facebook đã hết hạn/cần xác minh — vào Cài đặt đăng nhập lại).';
          } else if (getFbStatus().hasProfile) {
            reel.scrapeStatus = 'scraping';
            reel.scrapeError = 'Đang quét link dưới bình luận chủ Page...';
            persistJob();
            try {
              const cmt = await extractLinkFromReelComments({
                reelUrl: reel.url,
                pageAuthor: dl.uploader || reel.meta?.uploader || '',
                headless: true,
                onLog: (m) => pushLog(m, 'info', `CMT#${i + 1}`),
              });
              if (cmt.ok && cmt.sourceUrl) {
                primarySrc = cmt.sourceUrl;
                reel.sourceUrl = primarySrc;
                reel.sourceOrigin = cmt.authorMatched ? 'comment_author' : 'comment';
                reel.scrapeError = '';
                for (const item of job.items) {
                  if (item.reelUrl === reel.url) {
                    item.sourceUrls = [primarySrc];
                    item.sourceOrigin = reel.sourceOrigin;
                  }
                }
              } else {
                reel.scrapeError = cmt.articleCount > 0
                  ? `Đã quét ${cmt.articleCount} bình luận nhưng không thấy link truyện — hãy dán link thủ công.`
                  : 'Facebook chưa tải được bình luận nào — bấm "Cmt" để quét lại, hoặc dán link thủ công.';
              }
            } catch (cmtErr) {
              if (cmtErr?.code === 'FB_AUTH_DEAD') {
                fbAuthDead = true;
                pushLog(`⛔ Tạm dừng quét bình luận FB cho phần còn lại của job: ${cmtErr.message}`, 'warn', jobId);
              } else {
                pushLog(`⚠️ Quét bình luận #${i + 1} lỗi: ${cmtErr?.message || cmtErr}`, 'warn', `CMT#${i + 1}`);
              }
              reel.scrapeError = cmtErr?.message || String(cmtErr);
            }
          } else {
            reel.scrapeError = 'Caption không có link — vào Cài đặt đăng nhập Facebook 1 lần để tự lấy link dưới bình luận chủ Page.';
          }
        }
        reel.sourceUrl = primarySrc;

        // Smart Repost Reuse:
        // 1) If this Reel ID or source URL already has scraped content + Link Chap 1 from a previous job,
        //    keep original Caption + scraped story + Link Chap 1 and jump straight to rendering!
        // 2) If primarySrc is already a published article on the user's own site (*.zaply.live / cms domain),
        //    NEVER re-import it to TTC Studio — reuse it directly as Link Chap 1!
        const settingsNowForReuse = loadSettings();
        const reusedPrev = job.noReuse ? null : findReusableCompletedReel(job.id, reel.url, primarySrc, jobs);
        const isOwnPub = isOwnPublishedArticleUrl(primarySrc, settingsNowForReuse);

        if (reusedPrev) {
          if (!primarySrc && reusedPrev.sourceUrl) {
            primarySrc = reusedPrev.sourceUrl;
            reel.sourceUrl = primarySrc;
          }
          if ((!reel.cleanCaption || reel.cleanCaption.length < 20) && reusedPrev.cleanCaption) {
            reel.cleanCaption = reusedPrev.cleanCaption;
            reel.rawCaption = reusedPrev.rawCaption || reusedPrev.cleanCaption;
            for (const item of job.items) {
              if (item.reelUrl === reel.url) {
                item.cleanCaption = reel.cleanCaption;
                item.rawCaption = reel.rawCaption;
              }
            }
          }
        }

        let skipTtcForReuse = false;

        const cfgCmsHost = String(settingsNowForReuse.cmsConfig?.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
        let reusedChapHost = '';
        if (reusedPrev?.chap1Url) {
          try { reusedChapHost = new URL(reusedPrev.chap1Url).hostname.toLowerCase(); } catch {}
        }
        const isReusedWrongChapNum = (u) => {
          const s = String(u || '').toLowerCase();
          if (!s) return false;
          if (/(?:chapter|part|chuong|phan)[-_]?1(?![\d])/i.test(s)) return false;
          return /(?:chapter|part|chuong|phan)[-_]?(?:[2-9]|\d{2,})(?![\d])/i.test(s);
        };
        const reusedChapBadNum = Boolean(reusedPrev?.chap1Url) && isReusedWrongChapNum(reusedPrev.chap1Url);
        const reusedChapMatchesSite = Boolean(reusedPrev?.chap1Url) && !reusedChapBadNum && (!cfgCmsHost || !reusedChapHost || reusedChapHost === cfgCmsHost);

        if (reusedPrev && reusedPrev.scraped && (reusedChapMatchesSite || isOwnPub)) {
          const finalChap = reusedChapMatchesSite ? reusedPrev.chap1Url : primarySrc;
          reel.scrapeStatus = 'done';
          reel.scraped = { ...reusedPrev.scraped };
          reel.scrapeError = '';
          reel.ttcStatus = 'done';
          reel.chap1Url = finalChap;
          reel.ttcError = '';
          reel.reusedFromJobId = reusedPrev.jobId;
          skipTtcForReuse = true;
          for (const item of job.items) {
            if (item.reelUrl === reel.url) {
              item.scrapedTitle = reel.scraped.title;
              item.chapterCount = reel.scraped.chapterCount;
              item.scrapedJsonPath = reel.scraped.jsonPath;
              item.scrapedTxtPath = reel.scraped.txtPath;
              item.chapUrl = finalChap;
              if (item.status === 'waiting_article') item.status = 'queued_render';
              if (primarySrc && (!item.sourceUrls || item.sourceUrls.length === 0)) {
                item.sourceUrls = [primarySrc];
              }
            }
          }
          pushLog(`♻️ Bài đăng lại đã có sẵn báo cào + Link Chap 1 (${reusedPrev.jobId}) — giữ nguyên Caption & thông tin, bỏ qua cào/TTC và render ngay!`, 'success', `REUSE#${i + 1}`);
          persistJob();
          if (!ctrl.cancelled) enqueueRenderForReel(reel.url);
          continue;
        }
        if (reusedPrev && reusedPrev.chap1Url && !reusedChapMatchesSite) {
          if (reusedChapBadNum) {
            pushLog(`⚠️ Link cũ (${reusedPrev.chap1Url}) KHÔNG phải Chapter 1 — không tái sử dụng, sẽ xử lý lại!`, 'warn', `REUSE#${i + 1}`);
          } else {
            pushLog(`ℹ️ Bài cũ đã đăng ở domain khác (${reusedChapHost} ≠ ${cfgCmsHost}) — giữ nguyên báo cào, đăng mới về đúng ${cfgCmsHost}!`, 'info', `REUSE#${i + 1}`);
          }
        }

        if (reusedPrev && reusedPrev.scraped) {
          reel.scrapeStatus = 'done';
          reel.scraped = { ...reusedPrev.scraped };
          reel.scrapeError = '';
          reel.reusedFromJobId = reusedPrev.jobId;
          pushLog(`♻️ Đã tái sử dụng nội dung báo cào từ lô trước (${reusedPrev.jobId}) — không cần cào lại!`, 'info', `REUSE#${i + 1}`);
        } else if (job.autoScrape !== false) {
          if (!primarySrc) {
            reel.scrapeStatus = 'needs_manual';
            if (!reel.scrapeError) {
              reel.scrapeError = 'Chưa tìm thấy link truyện/báo ở caption lẫn bình luận — hãy dán link thủ công.';
            }
          } else if (job.pauseForReview) {
            reel.scrapeStatus = 'await_review';
            reel.scrapeError = '';
          } else {
            reel.scrapeStatus = 'scraping';
            persistJob();
            try {
              const sc = await scrapeStoryUrl({
                url: primarySrc,
                maxChapters: Math.max(1, Math.min(20, Number(job.maxChapters || 20) || 20)),
                chapterConcurrency: 6,
                outDir: path.join(jobOutDir, 'scraped'),
                slug: dl.id || `reel_${i + 1}`,
                onLog: (m) => pushLog(m, 'info', `CÀO#${i + 1}`),
              });
              reel.scrapeStatus = 'done';
              reel.scraped = {
                title: sc.title,
                chapterCount: sc.chapterCount,
                totalChars: sc.totalChars,
                preview: sc.preview,
                jsonPath: sc.jsonPath,
                txtPath: sc.txtPath,
              };
              reel.scrapeError = '';
            } catch (scErr) {
              reel.scrapeStatus = isOwnPub ? 'done' : 'needs_manual';
              reel.scrapeError = isOwnPub ? '' : (scErr?.message || String(scErr));
              pushLog(isOwnPub
                ? `♻️ Link báo đã xuất bản sẵn không cần cào lại — giữ nguyên Caption & Link Chap 1.`
                : `⚠️ Cào link #${i + 1} cần nhập tay: ${reel.scrapeError}`, isOwnPub ? 'info' : 'warn', `CÀO#${i + 1}`);
            }
          }
        } else {
          reel.scrapeStatus = 'skipped';
        }

        // If primarySrc is already a published article on the user's own site, use it directly as Link Chap 1 (skip TTC!)
        const reusedChapHost2 = (() => {
          try { return reusedPrev?.chap1Url ? new URL(reusedPrev.chap1Url).hostname.toLowerCase() : ''; } catch { return ''; }
        })();
        const reusedOk2 = Boolean(reusedPrev?.chap1Url) && !reusedChapBadNum && (!cfgCmsHost || !reusedChapHost2 || reusedChapHost2 === cfgCmsHost);
        if (isOwnPub || reusedOk2) {
          const finalChap = isOwnPub ? primarySrc : reusedPrev.chap1Url;
          reel.ttcStatus = 'done';
          reel.chap1Url = finalChap;
          reel.ttcError = '';
          reel.reusedLink = true;
          skipTtcForReuse = true;
          for (const item of job.items) {
            if (item.reelUrl === reel.url) {
              item.chapUrl = finalChap;
            }
          }
          pushLog(`♻️ Đã có sẵn Link Chap 1 (${finalChap}) — bỏ qua đăng trùng lên TTC Studio!`, 'success', `TTC#${i + 1}`);
        }

        if (reel.scraped) {
          for (const item of job.items) {
            if (item.reelUrl === reel.url) {
              item.scrapedTitle = reel.scraped.title;
              item.chapterCount = reel.scraped.chapterCount;
              item.scrapedJsonPath = reel.scraped.jsonPath;
              item.scrapedTxtPath = reel.scraped.txtPath;
            }
          }
        }
        persistJob();

        const mustWaitScrapeHere = job.autoScrape !== false && !job.skipDownloadAndScrape;
        const canRenderReel = !mustWaitScrapeHere || reel.scrapeStatus === 'done';

        // Strict gate: if scraping did NOT succeed, DO NOT render or publish TTC yet!
        if (!canRenderReel) {
          for (const item of job.items) {
            if (item.reelUrl === reel.url && item.status !== 'done') {
              item.status = 'waiting_article';
              item.error = '';
            }
          }
          persistJob();
          pushLog(`⏸ Chưa cào được báo cho #${i + 1} — tạm hoãn render! Hãy dán link báo thủ công ở cột 3 rồi bấm "▶ Gắn link & Tiếp tục render".`, 'warn', `CÀO#${i + 1}`);
          continue;
        }

        // Scrape succeeded (or autoScrape is OFF) -> IMMEDIATELY start rendering in parallel with TTC queue!
        // (Link Chap 1 is metadata for Excel/CSV/poster, NOT burned into pixels, so GPU never sits idle waiting for TTC!)
        for (const item of job.items) {
          if (item.reelUrl === reel.url && item.status === 'waiting_article') {
            item.status = 'queued_render';
          }
        }
        persistJob();
        if (!ctrl.cancelled) {
          enqueueRenderForReel(reel.url);
        }

        // Overlap TTC Studio publishing into warm FIFO queue while GPU renders & remaining stories scrape in parallel!
        await waitIfPaused();
        if (!ctrl.cancelled && !skipTtcForReuse && job.autoPublishTtc && primarySrc && !job.pauseForReview && !(isResume && reel.chap1Url)) {
          const qInfo = getTtcQueueStatus();
          reel.ttcStatus = qInfo.total > 0 ? 'queued' : 'publishing';
          persistJob();

          const pTtc = (async () => {
            try {
              const settingsNow = loadSettings();
              const cms = settingsNow.cmsConfig || {};
              const maxCh = Math.max(1, Math.min(20, Number(job.maxChapters || 20) || 20));
              const prep = await prepareStoryForTtc({
                startUrl: primarySrc,
                scraped: reel.scraped,
                maxChapters: maxCh,
                outDir: path.join(jobOutDir, 'scraped'),
                slug: extractReelIdFromUrl(reel.url) || `reel_${i + 1}`,
                onLog: (m) => pushLog(m, 'info', `TTC#${i + 1}`),
              });
              if (prep.rescraped) { applyScrapedToJob(job, reel, prep.rescraped); persistJob(); }
              const pub = await publishToTtcStudio({
                chapterUrls: prep.chapterUrls,
                skipUrlImport: prep.skipUrlImport,
                storyTitle: prep.storyTitle,
                scrapedJsonPath: prep.scrapedJsonPath,
                portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
                siteId: cms.siteId || '',
                targetDomain: cms.domain || '',
                cmsEmail: cms.email || '',
                cmsPassword: cms.password || '',
                maxChapters: maxCh,
                headless: true,
                onStart: () => {
                  reel.ttcStatus = 'publishing';
                  persistJob();
                },
                onLog: (m) => pushLog(m, 'info', `TTC#${i + 1}`),
              });
              reel.ttcStatus = 'done';
              reel.chap1Url = pub.chap1Url || '';
              reel.ttcPublishedCount = Number(pub.count || 0);
              reel.ttcExpectedCount = Number(pub.expectedCount || pub.count || 0);
              reel.ttcPartial = Boolean(pub.partial);
              reel.ttcError = pub.partial
                ? `Cảnh báo: chỉ đăng được ${reel.ttcPublishedCount}/${reel.ttcExpectedCount} chương (bài chưa đủ, sẽ không tự tái sử dụng).`
                : '';
              for (const item of job.items) {
                if (item.reelUrl === reel.url && pub.chap1Url) {
                  item.chapUrl = pub.chap1Url;
                }
              }
              if (pub.partial) {
                pushLog(`⚠️ TTC Studio xong một phần #${i + 1} (${reel.ttcPublishedCount}/${reel.ttcExpectedCount} chương) — Link: ${pub.chap1Url || '(trống)'}`, 'warn', `TTC#${i + 1}`);
              } else {
                pushLog(`🎉 TTC Studio xong #${i + 1} (${reel.ttcPublishedCount} chương) — Link Chap 1: ${pub.chap1Url || '(trống)'}`, 'success', `TTC#${i + 1}`);
              }
            } catch (ttcErr) {
              if (ctrl.cancelled) return;
              reel.ttcStatus = 'error';
              reel.ttcError = ttcErr?.message || String(ttcErr);
              pushLog(`⚠️ TTC Studio #${i + 1} lỗi: ${reel.ttcError}`, 'warn', `TTC#${i + 1}`);
            }
            persistJob();
          })();
          ttcPromises.push(pTtc);
        }
      }
    };

    await Promise.all(Array.from({ length: scrapeConc }, () => runScrapeWorker()));
    if (ttcPromises.length > 0) {
      await Promise.allSettled(ttcPromises);
    }
    if (job.autoScrape !== false || job.autoPublishTtc) {
      const scrapedDone = job.reels.filter((r) => r.scrapeStatus === 'done').length;
      pushLog(`✅ [Bước 2/3] Hoàn tất cào báo (${scrapedDone}/${downloadedCount} thành công).`, 'info', jobId);
    }
  }
  } // end if (!job.skipDownloadAndScrape)

  // Flush any remaining queued_render items (ONLY if scrape gate is satisfied!) and wait for all render workers to drain
  const mustWaitScrapeFinal = job.autoScrape !== false && !job.skipDownloadAndScrape;
  if (!ctrl.cancelled) {
    for (const it of job.items) {
      if (it.status === 'queued_render' && !enqueuedItemIds.has(it.itemId)) {
        const pr = job.reels.find((r) => r.url === it.reelUrl);
        if (mustWaitScrapeFinal && pr?.scrapeStatus !== 'done') {
          it.status = 'waiting_article';
          continue;
        }
        enqueuedItemIds.add(it.itemId);
        renderQueue.push(it);
      }
    }
  }
  producerDone = true;
  wakeRenderWorkers();
  await renderPoolPromise;

  // Auto-export Excel + CSV into job folder when finished
  const doneItems = job.items.filter((it) => it.status === 'done');
  if (doneItems.length > 0) {
    try {
      const xlsxPath = path.join(jobOutDir, `${jobId}.xlsx`);
      const csvPath = path.join(jobOutDir, `${jobId}.csv`);
      await exportExcel({ items: doneItems, outputPath: xlsxPath, fbPosterFormat: settings.fbPosterFormat });
      exportCsv({ items: doneItems, outputPath: csvPath, fbPosterFormat: settings.fbPosterFormat });
      job.xlsxPath = xlsxPath;
      job.csvPath = csvPath;
      pushLog(`📊 Đã tự xuất Excel & CSV tại: ${jobOutDir}`, 'success', jobId);
    } catch (err) {
      pushLog(`⚠️ Lỗi tự xuất file: ${err?.message || err}`, 'warn', jobId);
    }
  }

  const errCount = job.items.filter((it) => it.status === 'error').length;
  const waitingCount = job.items.filter((it) => it.status === 'waiting_article').length;
  job.status = ctrl.cancelled
    ? 'cancelled'
    : (waitingCount > 0 ? 'partial' : (doneItems.length > 0 ? (errCount > 0 ? 'partial' : 'done') : 'error'));
  job.finishedAt = new Date().toISOString();
  persistJob();
  if (activeJobs.get(jobId) === ctrl) activeJobs.delete(jobId); // không xóa nhầm lượt chạy lại
  pushLog(`🏁 Job ${jobId} kết thúc (${doneItems.length}/${job.items.length} thành công${waitingCount ? `, ${waitingCount} chờ link báo` : ''}, ${errCount} lỗi).`, 'info', jobId);
}

async function renderWaitingItemsForReel(jobId, reelIdx) {
  const settings = loadSettings();
  const presets = loadPresets();
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === jobId);
  if (!job || !job.reels || !job.reels[reelIdx]) return 0;
  const reel = job.reels[reelIdx];
  const jobOutDir = job.jobOutDir || path.join(job.outputDir || OUTPUTS_DIR, jobId);
  fs.mkdirSync(jobOutDir, { recursive: true });

  const targets = (job.items || []).filter((it) => (
    it.reelUrl === reel.url
    && it.status !== 'done'
    && it.status !== 'rendering'
    && (it.sourceVideoPath || reel.meta?.videoPath)
  ));
  if (targets.length === 0) return 0;

  const owner = { cancelled: false };
  const saveAndBroadcast = () => {
    const live = getLiveJob(jobId);
    if (!live) return;
    // Job vừa bị hủy/chạy lại: chép kết quả các video này sang bản đang dùng.
    if (live !== job) {
      for (const t of targets) {
        if (t.status !== 'done') continue;
        const cur = (live.items || []).find((x) => x.itemId === t.itemId);
        if (cur) Object.assign(cur, t);
      }
    }
    touchJob(live);
  };

  for (const item of targets) {
    if (item.status === 'done' || !claimRender(item.itemId, owner)) continue;
    if (!item.sourceVideoPath && reel.meta?.videoPath) item.sourceVideoPath = reel.meta.videoPath;
    if (!item.sourceVideoPath || !fs.existsSync(item.sourceVideoPath)) {
      item.status = 'error';
      item.error = 'Không tìm thấy file video nguồn đã tải.';
      releaseRender(item.itemId, owner);
      saveAndBroadcast();
      continue;
    }
    const preset = presets.find((p) => p.id === item.presetId);
    if (!preset) {
      item.status = 'error';
      item.error = 'Không tìm thấy Preset.';
      releaseRender(item.itemId, owner);
      saveAndBroadcast();
      continue;
    }

    item.status = 'rendering';
    item.progress = 1;
    item.error = '';
    saveAndBroadcast();

    const baseName = `${safeFileName(item.reelId || reel.meta?.id || `reel_${reelIdx + 1}`)}_${safeFileName(preset.name)}`;
    let outName = `${baseName}.mp4`;
    let outPath = path.join(jobOutDir, outName);
    let verIdx = 2;
    while (fs.existsSync(outPath)) {
      outName = `${baseName}_v${verIdx++}.mp4`;
      outPath = path.join(jobOutDir, outName);
    }

    try {
      let precomputedWords = null;
      if (preset.subEnabled) {
        pushLog(`🎙 Đang tạo phụ đề tự động bằng Whisper offline (${preset.subModel || 'small.en'})...`, 'info', jobId);
        const tr = await transcribeVideo({
          videoPath: item.sourceVideoPath,
          language: preset.subLang || 'auto',
          modelId: preset.subModel || 'small.en',
          speed: preset.speed || 1,
          onLog: (m) => pushLog(m, 'info', jobId),
        });
        precomputedWords = tr.words;
      }
      pushLog(`🎬 Đang render bù sau khi gắn link báo: ${outName}`, 'info', jobId);
      let lastBc = 0;
      const rRes = await renderWithPreset({
        inputPath: item.sourceVideoPath,
        outputPath: outPath,
        preset,
        precomputedWords,
        onLog: (m) => pushLog(m, 'info', jobId),
        onProgress: (pct) => {
          item.progress = pct;
          if (Date.now() - lastBc > 700 || pct === 100) {
            lastBc = Date.now();
            broadcast('job', job);
          }
        },
      });
      const finalStrip = await stripVideoMetadata(outPath).catch(() => ({ ok: false }));
      if (finalStrip?.ok) {
        pushLog(`🛡 Đã xóa sạch Metadata lần cuối (sau render): ${outName}`, 'info', jobId);
      }
      item.metaStrippedL1 = Boolean(item.metaStrippedL1 || reel.meta?.metadataStripped);
      item.metaStrippedL2 = Boolean(rRes?.metadataCleaned || finalStrip?.ok);
      item.metaStrippedFinal = Boolean(finalStrip?.ok);
      item.status = 'done';
      item.progress = 100;
      item.outputPath = outPath;
      item.finishedAt = new Date().toISOString();
      pushLog(`✅ Hoàn tất render bù: ${outName}${item.metaStrippedL1 && item.metaStrippedL2 ? ' (🛡 Meta ×2)' : ''}`, 'success', jobId);
    } catch (err) {
      item.status = 'error';
      item.error = err?.message || String(err);
      pushLog(`❌ Lỗi render bù ${outName}: ${item.error}`, 'error', jobId);
    }
    releaseRender(item.itemId, owner);
    saveAndBroadcast();
  }

  // Re-export Excel & CSV and update job status cleanly
  const doneItems = (job.items || []).filter((it) => it.status === 'done');
  if (doneItems.length > 0) {
    try {
      const xlsxPath = path.join(jobOutDir, `${jobId}.xlsx`);
      const csvPath = path.join(jobOutDir, `${jobId}.csv`);
      await exportExcel({ items: doneItems, outputPath: xlsxPath, fbPosterFormat: settings.fbPosterFormat });
      exportCsv({ items: doneItems, outputPath: csvPath, fbPosterFormat: settings.fbPosterFormat });
      job.xlsxPath = xlsxPath;
      job.csvPath = csvPath;
    } catch {}
  }
  const waitCnt = (job.items || []).filter((it) => it.status === 'waiting_article').length;
  const errCnt = (job.items || []).filter((it) => it.status === 'error').length;
  const pendCnt = (job.items || []).filter((it) => ['pending', 'queued_render', 'rendering'].includes(it.status)).length;
  // Pipeline còn chạy thì để pipeline tự chốt trạng thái job.
  if (pendCnt === 0 && !activeJobs.has(jobId)) {
    job.status = waitCnt > 0 || errCnt > 0 ? 'partial' : (doneItems.length > 0 ? 'done' : 'error');
    job.finishedAt = new Date().toISOString();
  }
  saveAndBroadcast();
  return targets.length;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
      if (body.length > 4 * 1024 * 1024) reject(new Error('Body quá lớn'));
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

function pickDialogWin(mode, filterDesc = 'All Files|*.*', initialDir = '') {
  const safeInit = String(initialDir || '').replace(/'/g, "''");
  const psScript = mode === 'folder'
    ? `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Width = 1
$owner.Height = 1
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = 'Chon thu muc luu video'
$d.ValidateNames = $false
$d.CheckFileExists = $false
$d.CheckPathExists = $true
$d.FileName = 'Chon_thu_muc_nay'
$d.Filter = 'Thu muc|*.*'
$initDir = '${safeInit}'
if ($initDir -and (Test-Path $initDir)) { $d.InitialDirectory = $initDir }
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  $sel = [System.IO.Path]::GetDirectoryName($d.FileName)
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $sel
}
$owner.Close()
$owner.Dispose()`
    : `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.Width = 1
$owner.Height = 1
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Filter = '${filterDesc.replace(/'/g, "''")}'
$d.Title = 'Chon file'
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $d.FileName
}
$owner.Close()
$owner.Dispose()`;
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript]);
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('close', () => resolve(out.trim()));
    child.on('error', () => resolve(''));
  });
}

function isAllowedMediaPath(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const resolved = path.resolve(filePath).toLowerCase();
  const ext = path.extname(resolved);
  if (!['.mp4', '.mov', '.mkv', '.webm', '.xlsx', '.csv', '.png', '.jpg'].includes(ext)) return false;
  const settings = loadSettings();
  const allowedRoots = [
    path.resolve(__dirname).toLowerCase(),
    path.resolve(settings.defaultOutputDir || OUTPUTS_DIR).toLowerCase(),
  ];
  return allowedRoots.some((r) => resolved.startsWith(r));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      return res.end(fs.readFileSync(UI_FILE, 'utf8'));
    }

    if (req.method === 'GET' && p === '/api/version') {
      const lv = loadLocalVersion();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify({ version: lv.version, note: lv.note || '' }));
    }

    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sseClients.add(res);
      res.write(`event: init\ndata: ${JSON.stringify({
        version: loadLocalVersion().version,
        presets: loadPresets(),
        luts: loadLuts(),
        fonts: loadFonts(),
        icons: loadIcons(),
        outros: loadOutros(),
        jobs: loadJobs(),
        settings: sanitizeSettingsForClient(loadSettings()),
        logs: logsBuffer,
        env: {
          ffmpeg: resolveBinary('ffmpeg'),
          ffprobe: resolveBinary('ffprobe'),
          ytdlp: resolveBinary('yt-dlp'),
          whisper: resolveWhisper().ready,
          whisperModels: listWhisperModels(),
          esrgan: resolveEsrgan(),
        },
      })}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'GET' && p === '/api/status') {
      return sendJson(res, 200, {
        ffmpeg: resolveBinary('ffmpeg'),
        ffprobe: resolveBinary('ffprobe'),
        ytdlp: resolveBinary('yt-dlp'),
        whisper: resolveWhisper().ready,
        whisperModels: listWhisperModels(),
        esrgan: resolveEsrgan(),
        settings: sanitizeSettingsForClient(loadSettings()),
      });
    }

    // Settings
    if (req.method === 'GET' && p === '/api/settings') return sendJson(res, 200, sanitizeSettingsForClient(loadSettings()));
    if (req.method === 'POST' && p === '/api/settings') {
      const body = await readJsonBody(req);
      const cur = loadSettings();
      const next = { ...cur, ...body };
      next.concurrency = Math.max(1, Math.min(8, Number(next.concurrency || 2)));
      next.useGpuEncode = Boolean(next.useGpuEncode);
      next.defaultSubModel = ['small.en', 'base.en', 'base'].includes(next.defaultSubModel) ? next.defaultSubModel : 'small.en';
      next.defaultOutputDir = String(next.defaultOutputDir || '').trim() || OUTPUTS_DIR;
      if (body.cmsConfig && typeof body.cmsConfig === 'object') {
        const curCms = cur.cmsConfig || {};
        const mergedCms = { ...curCms, ...body.cmsConfig };
        if (body.cmsConfig.password === '') delete mergedCms.password;
        const emailChanged = body.cmsConfig.email !== undefined
          && String(body.cmsConfig.email || '').trim().toLowerCase() !== String(curCms.email || '').trim().toLowerCase();
        const portalChanged = body.cmsConfig.portalUrl !== undefined
          && String(body.cmsConfig.portalUrl || '').trim().replace(/\/+$/, '') !== String(curCms.portalUrl || '').trim().replace(/\/+$/, '');
        const passChanged = Boolean(body.cmsConfig.password);
        if (emailChanged || portalChanged || passChanged) {
          mergedCms.activeSessionKey = '';
          if (emailChanged || portalChanged) mergedCms.sites = [];
        }
        mergedCms.hasPassword = Boolean(mergedCms.password);
        next.cmsConfig = mergedCms;
      }
      try { fs.mkdirSync(next.defaultOutputDir, { recursive: true }); } catch (e) {
        return sendJson(res, 400, { error: `Không tạo/mở được thư mục lưu: ${e?.message || e}` });
      }
      saveJson(SETTINGS_FILE, next);
      return sendJson(res, 200, { ...sanitizeSettingsForClient(next), fallbackOutputDir: OUTPUTS_DIR });
    }

    // Real system hardware, disk & cache info for Settings dashboard
    if (req.method === 'GET' && p === '/api/system-info') {
      const refresh = url.searchParams.get('refresh') === '1';
      const hw = (!cachedHw || refresh) ? await probeHardwareAsync() : cachedHw;
      const settings = loadSettings();
      const outDir = settings.defaultOutputDir || OUTPUTS_DIR;
      const disk = getDiskInfo(outDir);
      const videosSizeBytes = getDirSizeBytes(outDir);
      const cacheSizeBytes = getDirSizeBytes(PREVIEWS_DIR);
      const isDefaultDir = path.resolve(outDir).toLowerCase() === path.resolve(OUTPUTS_DIR).toLowerCase();
      return sendJson(res, 200, {
        ...hw,
        disk,
        videosSizeBytes,
        cacheSizeBytes,
        outDir,
        defaultOutputsDir: OUTPUTS_DIR,
        isDefaultDir,
        version: loadLocalVersion().version,
        updateUrl: getUpdateBaseUrl(),
        ffmpegReady: Boolean(resolveBinary('ffmpeg')),
        whisperReady: resolveWhisper().ready,
        esrganReady: resolveEsrgan().ready,
        ttcReady: getTtcStatus().hasProfile,
        fbReady: getFbStatus().hasProfile,
      });
    }

    // GitHub Auto-Update (code files only — never touches profiles/settings/jobs/outputs)
    if (req.method === 'GET' && p === '/api/check-update') {
      const local = loadLocalVersion();
      const { baseUrl, remote } = await fetchRemoteVersion();
      const hasUpdate = compareVersions(remote.version, local.version) > 0;
      return sendJson(res, 200, {
        currentVersion: local.version,
        latestVersion: remote.version,
        note: remote.note || '',
        files: (Array.isArray(remote.files) ? remote.files : ALLOWED_UPDATE_FILES).filter((f) => ALLOWED_UPDATE_FILES.includes(f)),
        hasUpdate,
        updateUrl: baseUrl,
      });
    }

    // Shared safe update applier (used by both manual POST /api/apply-update and automatic background updater)
    let _autoUpdateInFlight = false;
    function getUpdateBusyReason() {
      if (activeJobs.size > 0) {
        return 'Đang có job Auto Pipeline chạy — hãy chờ xong hoặc Hủy Job trước khi cập nhật.';
      }
      const ttcQ = getTtcQueueStatus();
      const fbQ = getFbStatus().queue;
      if (ttcQ.active || ttcQ.total > 0 || fbQ.active || fbQ.total > 0) {
        return 'Đang có tác vụ TTC Studio / quét bình luận FB chạy — hãy chờ xong rồi mới cập nhật.';
      }
      if (listPosterAccounts().some((a) => a.running)) {
        return 'Đang có nick VIA chạy đăng FB — hãy bấm "Dừng tất cả" trước khi cập nhật.';
      }
      return '';
    }

    async function applyUpdateCore(local, baseUrl, remote) {
      const filesToUpdate = (Array.isArray(remote.files) ? remote.files : ALLOWED_UPDATE_FILES)
        .filter((f) => ALLOWED_UPDATE_FILES.includes(f));
      if (filesToUpdate.length === 0) {
        throw new Error('Không có file hợp lệ để cập nhật.');
      }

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

        const backupDir = path.join(__dirname, 'backup', `v${local.version}_${Date.now()}`);
        fs.mkdirSync(backupDir, { recursive: true });
        for (const rel of [...filesToUpdate, 'version.json']) {
          const oldPath = rel === 'version.json' ? VERSION_FILE : resolveUpdateTarget(rel);
          if (fs.existsSync(oldPath)) {
            const bakPath = path.join(backupDir, rel);
            fs.mkdirSync(path.dirname(bakPath), { recursive: true });
            fs.copyFileSync(oldPath, bakPath);
          }
        }

        const updatedFiles = [];
        for (const rel of filesToUpdate) {
          const tmpPath = path.join(tmpDir, rel);
          const dstPath = resolveUpdateTarget(rel);
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(tmpPath, dstPath);
          updatedFiles.push(rel);
        }

        fs.writeFileSync(VERSION_FILE, JSON.stringify({
          version: remote.version,
          note: remote.note || '',
          files: updatedFiles,
        }, null, 2), 'utf8');

        return {
          ok: true,
          fromVersion: local.version,
          toVersion: remote.version,
          note: remote.note || '',
          updatedCount: updatedFiles.length,
          backupDir,
          restartRequired: true,
        };
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }

    function scheduleSelfRestart() {
      // Wait briefly so HTTP response / SSE event flushes, then spawn a hidden fresh server.mjs after port frees.
      setTimeout(() => {
        try { server.close(() => {}); } catch {}
        try {
          if (process.platform === 'win32') {
            const exeEsc = process.execPath.replace(/'/g, "''");
            const dirEsc = __dirname.replace(/'/g, "''");
            const child = spawn(
              'powershell.exe',
              ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Sleep -Milliseconds 1000; Start-Process -FilePath '${exeEsc}' -ArgumentList 'server.mjs' -WorkingDirectory '${dirEsc}' -WindowStyle Hidden`],
              { detached: true, stdio: 'ignore', windowsHide: true }
            );
            child.unref();
          } else {
            const child = spawn(process.execPath, ['server.mjs'], {
              cwd: __dirname,
              detached: true,
              stdio: 'ignore',
            });
            child.unref();
          }
        } catch (err) {
          console.error('[AUTO-RESTART] Failed to respawn server.mjs:', err?.message || err);
        }
        process.exit(0);
      }, 900).unref();
    }

    if (req.method === 'POST' && p === '/api/apply-update') {
      const busy = getUpdateBusyReason();
      if (busy) return sendJson(res, 409, { error: busy });
      if (_autoUpdateInFlight) {
        return sendJson(res, 409, { error: 'Tool đang tự động tải bản cập nhật — vui lòng chờ vài giây!' });
      }
      _autoUpdateInFlight = true;
      try {
        const local = loadLocalVersion();
        const { baseUrl, remote } = await fetchRemoteVersion();
        const result = await applyUpdateCore(local, baseUrl, remote);
        pushLog(`✅ Đã cập nhật Reel Studio từ v${result.fromVersion} lên v${result.toVersion} (${result.updatedCount} file) — đang tự khởi động lại server!`, 'success', 'UPDATE');
        broadcast('auto_updated', result);
        sendJson(res, 200, { ...result, autoRestarting: true });
        scheduleSelfRestart();
        return;
      } finally {
        _autoUpdateInFlight = false;
      }
    }

    if (req.method === 'POST' && p === '/api/clear-cache') {
      const before = getDirSizeBytes(PREVIEWS_DIR);
      if (fs.existsSync(PREVIEWS_DIR)) {
        for (const e of fs.readdirSync(PREVIEWS_DIR)) {
          const full = path.join(PREVIEWS_DIR, e);
          try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
        }
      }
      fs.mkdirSync(THUMBS_DIR, { recursive: true });
      const after = getDirSizeBytes(PREVIEWS_DIR);
      return sendJson(res, 200, { ok: true, freedBytes: Math.max(0, before - after) });
    }

    // LUTs, Fonts, Icons & Outros catalogs
    if (req.method === 'GET' && p === '/api/luts') return sendJson(res, 200, loadLuts());
    if (req.method === 'GET' && p === '/api/fonts') return sendJson(res, 200, loadFonts());
    if (req.method === 'GET' && p === '/api/icons') return sendJson(res, 200, loadIcons());
    if (req.method === 'GET' && p === '/api/outros') return sendJson(res, 200, loadOutros());

    if (req.method === 'POST' && p === '/api/icons') {
      const rawName = String(url.searchParams.get('name') || 'icon.png');
      const label = String(url.searchParams.get('label') || '').trim() || path.basename(rawName, path.extname(rawName));
      const wantRembg = url.searchParams.get('removeBg') === '1';
      const ext = path.extname(rawName).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
        return sendJson(res, 400, { error: 'Chỉ hỗ trợ ảnh .png, .jpg, .jpeg, .webp' });
      }
      const id = `icon_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const rawPath = path.join(ICONS_DIR, `${id}${ext}`);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(rawPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
      let finalPath = rawPath;
      let rembgWarning = '';
      if (wantRembg) {
        const outPng = path.join(ICONS_DIR, `${id}_nobg.png`);
        const rb = await tryRemoveBg(rawPath, outPng);
        if (rb.ok) {
          finalPath = outPng;
          try { fs.unlinkSync(rawPath); } catch {}
        } else {
          rembgWarning = 'Máy chưa cài AI rembg offline (Python) — đã lưu ảnh gốc vào kho.';
        }
      }
      const entry = {
        id,
        name: label,
        path: finalPath,
        url: `/api/thumb?path=${encodeURIComponent(finalPath)}`,
        createdAt: new Date().toISOString(),
      };
      const list = loadIcons();
      list.unshift(entry);
      saveJson(ICONS_CATALOG, list);
      broadcast('icons', list);
      return sendJson(res, 200, { ...entry, rembgWarning });
    }

    const delIcon = p.match(/^\/api\/icons\/([^/]+)$/);
    if (req.method === 'DELETE' && delIcon) {
      const id = decodeURIComponent(delIcon[1]);
      const list = loadIcons();
      const hit = list.find((o) => o.id === id);
      if (hit && hit.path && fs.existsSync(hit.path)) {
        try { fs.unlinkSync(hit.path); } catch {}
      }
      const next = list.filter((o) => o.id !== id);
      saveJson(ICONS_CATALOG, next);
      broadcast('icons', next);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/outros') {
      const rawName = String(url.searchParams.get('name') || 'outro.mp4');
      const label = String(url.searchParams.get('label') || '').trim() || path.basename(rawName, path.extname(rawName));
      const ext = path.extname(rawName).toLowerCase();
      if (!['.mp4', '.mov', '.mkv', '.webm'].includes(ext)) {
        return sendJson(res, 400, { error: 'Chỉ hỗ trợ video .mp4, .mov, .mkv, .webm' });
      }
      const id = `outro_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const destPath = path.join(OUTROS_DIR, `${id}${ext}`);
      const thumbPath = path.join(OUTROS_DIR, `${id}.jpg`);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
      const meta = await probeVideo(destPath).catch(() => ({ duration: 0, width: 0, height: 0 }));
      const hasThumb = await extractVideoThumb(destPath, thumbPath);
      const entry = {
        id,
        name: label,
        path: destPath,
        thumbUrl: hasThumb ? `/api/thumb?path=${encodeURIComponent(thumbPath)}` : '',
        videoUrl: `/api/file?path=${encodeURIComponent(destPath)}`,
        duration: Number((meta.duration || 0).toFixed(1)),
        width: meta.width || 0,
        height: meta.height || 0,
        createdAt: new Date().toISOString(),
      };
      const list = loadOutros();
      list.unshift(entry);
      saveJson(OUTROS_CATALOG, list);
      broadcast('outros', list);
      return sendJson(res, 200, entry);
    }

    const delOutro = p.match(/^\/api\/outros\/([^/]+)$/);
    if (req.method === 'DELETE' && delOutro) {
      const id = decodeURIComponent(delOutro[1]);
      const list = loadOutros();
      const hit = list.find((o) => o.id === id);
      if (hit) {
        if (fs.existsSync(hit.path)) { try { fs.unlinkSync(hit.path); } catch {} }
        const tp = path.join(OUTROS_DIR, `${id}.jpg`);
        if (fs.existsSync(tp)) { try { fs.unlinkSync(tp); } catch {} }
      }
      const next = list.filter((o) => o.id !== id);
      saveJson(OUTROS_CATALOG, next);
      broadcast('outros', next);
      return sendJson(res, 200, { ok: true });
    }

    // Presets CRUD
    if (req.method === 'GET' && p === '/api/presets') return sendJson(res, 200, loadPresets());
    if (req.method === 'POST' && p === '/api/presets') {
      const body = await readJsonBody(req);
      const list = loadPresets();
      const id = body.id ? String(body.id).trim() : `preset-${crypto.randomBytes(3).toString('hex')}`;
      const preset = {
        id,
        name: String(body.name || 'Preset mới').trim(),
        zoomPercent: Math.max(30, Math.min(300, Number(body.zoomPercent ?? 110))),
        videoXPercent: Math.max(-100, Math.min(200, Number(body.videoXPercent ?? 50))),
        videoYPercent: Math.max(-100, Math.min(200, Number(body.videoYPercent ?? 50))),
        ...(body.videoLayerIndex !== undefined && body.videoLayerIndex !== null && body.videoLayerIndex !== ''
          ? { videoLayerIndex: Math.max(0, Math.min(20, Math.round(Number(body.videoLayerIndex)))) }
          : {}),
        speed: Math.max(0.5, Math.min(2.5, Number(body.speed ?? 1.1))),
        flipH: Boolean(body.flipH),
        kenBurns: ['none', 'zoom_in', 'zoom_out'].includes(body.kenBurns) ? body.kenBurns : 'none',
        trimStart: Math.max(0, Number(body.trimStart ?? 0)),
        trimEnd: Math.max(0, Number(body.trimEnd ?? 0)),
        fadeInSec: Math.max(0, Number(body.fadeInSec ?? 0)),
        fadeOutSec: Math.max(0, Number(body.fadeOutSec ?? 0)),
        audioVolumePct: Math.max(0, Math.min(200, Number(body.audioVolumePct ?? 100))),
        audioLoudnorm: body.audioLoudnorm !== undefined ? Boolean(body.audioLoudnorm) : true,
        audioVoiceClarity: Boolean(body.audioVoiceClarity),
        brightness: Number(body.brightness ?? 0),
        contrast: Number(body.contrast ?? 1),
        saturation: Number(body.saturation ?? 1),
        gamma: Number(body.gamma ?? 1),
        sharpness: Number(body.sharpness ?? 0),
        lutPath: String(body.lutPath || '').trim(),
        lutStrength: Math.max(0, Math.min(100, Number(body.lutStrength ?? 80))),
        text: String(body.text ?? ''),
        textSize: Math.max(12, Math.min(160, Number(body.textSize ?? 46))),
        textColor: String(body.textColor || '#FFFFFF'),
        textStrokeColor: String(body.textStrokeColor || '#000000'),
        textStrokeWidth: Math.max(0, Math.min(24, Number(body.textStrokeWidth ?? 3))),
        textBg: body.textBg !== false,
        textBgColor: String(body.textBgColor || '#000000'),
        textBgOpacity: Math.max(0, Math.min(100, Number(body.textBgOpacity ?? 55))),
        textFontPath: String(body.textFontPath || '').trim(),
        textAnim: ['none', 'typewriter', 'drop', 'bounce', 'wiggle', 'blink', 'pulse', 'slide'].includes(body.textAnim) ? body.textAnim : 'none',
        textAnimSpeed: Math.max(0.5, Math.min(10, Number(body.textAnimSpeed ?? 5.0))),
        textXPercent: Math.max(0, Math.min(100, Number(body.textXPercent ?? 50))),
        textYPercent: Math.max(0, Math.min(100, Number(body.textYPercent ?? 18))),
        textPosition: String(body.textPosition || 'upper'),
        subEnabled: Boolean(body.subEnabled),
        subModel: ['small.en', 'base.en', 'base'].includes(body.subModel) ? body.subModel : 'small.en',
        subLang: String(body.subLang || 'auto'),
        subMode: body.subMode === 'phrase' ? 'phrase' : 'karaoke',
        subWordsPerLine: Math.max(1, Math.min(10, Number(body.subWordsPerLine ?? 4))),
        subFontFamily: String(body.subFontFamily || 'Arial'),
        subFontSize: Math.max(18, Math.min(140, Number(body.subFontSize ?? 70))),
        subColor: String(body.subColor || '#FFFFFF'),
        subHighlightColor: String(body.subHighlightColor || '#FFE066'),
        subOutlineColor: String(body.subOutlineColor || '#000000'),
        subOutlineWidth: Math.max(0, Math.min(16, Number(body.subOutlineWidth ?? 6))),
        subBg: Number(body.subBgOpacity ?? (body.subBg ? 55 : 0)) > 0,
        subBgOpacity: Math.max(0, Math.min(100, Number(body.subBgOpacity ?? (body.subBg ? 55 : 0)))),
        subBgColor: String(body.subBgColor || '#000000'),
        subUppercase: Boolean(body.subUppercase),
        subXPercent: Math.max(5, Math.min(95, Number(body.subXPercent ?? 50))),
        subYPercent: Math.max(5, Math.min(95, Number(body.subYPercent ?? 62))),
        overlayImagePath: String(body.overlayImagePath || '').trim(),
        overlayWidthPct: Math.max(5, Math.min(100, Number(body.overlayWidthPct ?? 100))),
        overlayHeightPct: Math.max(0, Math.min(100, Number(body.overlayHeightPct ?? 0))),
        overlayFit: ['cover', 'contain', 'stretch'].includes(body.overlayFit) ? body.overlayFit : 'cover',
        overlayXPercent: Math.max(0, Math.min(100, Number(body.overlayXPercent ?? 50))),
        overlayYPercent: Math.max(0, Math.min(100, Number(body.overlayYPercent ?? 100))),
        overlayOpacity: Math.max(0, Math.min(100, Number(body.overlayOpacity ?? 100))),
        overlayBlur: Math.max(0, Math.min(50, Number(body.overlayBlur ?? 0))),
        overlayRadius: Math.max(0, Math.min(150, Number(body.overlayRadius ?? 0))),
        overlayStart: body.overlayStart !== '' && body.overlayStart !== null && body.overlayStart !== undefined ? Number(body.overlayStart) : '',
        overlayEnd: body.overlayEnd !== '' && body.overlayEnd !== null && body.overlayEnd !== undefined ? Number(body.overlayEnd) : '',
        outroPath: String(body.outroPath || '').trim(),
        exportFps: [0, 24, 30, 60].includes(Number(body.exportFps)) ? Number(body.exportFps) : 30,
        exportRes: ['keep', '1080x1920', '720x1280'].includes(body.exportRes) ? body.exportRes : 'keep',
        exportCrf: Math.max(14, Math.min(32, Number(body.exportCrf ?? 20))),
        cleanMetadata: body.cleanMetadata !== false,
        enhanceMode: ['none', 'cas', 'esrgan'].includes(body.enhanceMode) ? body.enhanceMode : 'none',
      };
      const cleanLayers = sanitizeLayers(body.layers);
      if (cleanLayers !== null) {
        preset.layers = cleanLayers;
        const firstImg = cleanLayers.find((l) => l.type === 'image' && l.path);
        const firstTxt = cleanLayers.find((l) => l.type === 'text' && l.text.trim());
        preset.overlayImagePath = firstImg ? firstImg.path : '';
        preset.text = firstTxt ? firstTxt.text : '';
      }
      const idx = list.findIndex((x) => x.id === id);
      if (idx >= 0) list[idx] = preset;
      else list.push(preset);
      saveJson(PRESETS_FILE, list);
      broadcast('presets', list);
      return sendJson(res, 200, preset);
    }

    const delPreset = p.match(/^\/api\/presets\/([^/]+)$/);
    if (req.method === 'DELETE' && delPreset) {
      const id = decodeURIComponent(delPreset[1]);
      const list = loadPresets().filter((x) => x.id !== id);
      saveJson(PRESETS_FILE, list);
      broadcast('presets', list);
      return sendJson(res, 200, { ok: true });
    }

    // Preview 5s render for a preset
    if (req.method === 'POST' && p === '/api/presets/preview') {
      const body = await readJsonBody(req);
      let samplePath = String(body.samplePath || '').trim();
      if (!samplePath || !fs.existsSync(samplePath)) {
        // Fallback: latest downloaded .mp4 in downloads/
        const found = [];
        const walk = (d) => {
          if (!fs.existsSync(d)) return;
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walk(full);
            else if (/\.mp4$/i.test(e.name)) found.push({ p: full, t: fs.statSync(full).mtimeMs });
          }
        };
        walk(DOWNLOADS_DIR);
        found.sort((a, b) => b.t - a.t);
        samplePath = found[0]?.p || '';
      }
      if (!samplePath || !fs.existsSync(samplePath)) {
        return sendJson(res, 400, { error: 'Hãy chọn 1 video mẫu (.mp4) hoặc tải 1 Reel trước khi bấm Xem thử.' });
      }
      const outPath = path.join(PREVIEWS_DIR, `preview_${Date.now()}.mp4`);
      await renderWithPreset({
        inputPath: samplePath,
        outputPath: outPath,
        preset: body.preset || {},
        previewSeconds: 5,
      });
      return sendJson(res, 200, { ok: true, videoUrl: `/api/file?path=${encodeURIComponent(outPath)}` });
    }

    // Jobs
    if (req.method === 'GET' && p === '/api/jobs') return sendJson(res, 200, loadJobs());
    if (req.method === 'POST' && p === '/api/jobs') {
      const body = await readJsonBody(req);
      const rawUrls = String(body.urls || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s));
      const uniqueUrls = [...new Set(rawUrls)];
      const presetIds = Array.isArray(body.presetIds) ? body.presetIds.filter(Boolean) : [];
      if (uniqueUrls.length === 0) return sendJson(res, 400, { error: 'Hãy dán ít nhất 1 link Facebook Reels hợp lệ.' });
      if (presetIds.length === 0) return sendJson(res, 400, { error: 'Hãy chọn ít nhất 1 Preset để render.' });

      const presets = loadPresets();
      const settings = loadSettings();
      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const jobId = `job-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;

      const items = [];
      for (const u of uniqueUrls) {
        for (const pid of presetIds) {
          const pr = presets.find((x) => x.id === pid);
          items.push({
            itemId: `${crypto.randomBytes(4).toString('hex')}`,
            reelUrl: u,
            presetId: pid,
            presetName: pr?.name || pid,
            status: 'pending',
            progress: 0,
            id: '',
            page: '',
            cleanCaption: '',
            rawCaption: '',
            sourceUrls: [],
            chapUrl: '',
            project: String(body.targetProject || '').trim(),
            outputPath: '',
            error: '',
          });
        }
      }

      const job = {
        id: jobId,
        createdAt: ts.toISOString(),
        status: 'pending',
        outputDir: body.outputDir || settings.defaultOutputDir || OUTPUTS_DIR,
        concurrency: Math.max(1, Math.min(8, Number(body.concurrency || settings.concurrency || 2))),
        autoScrape: body.autoScrape !== false,
        autoCommentLink: body.autoCommentLink !== false,
        autoPublishTtc: Boolean(body.autoPublishTtc),
        pauseForReview: Boolean(body.pauseForReview),
        noReuse: Boolean(body.noReuse),
        maxChapters: Math.max(1, Math.min(20, Number(body.maxChapters || 20) || 20)),
        targetProject: String(body.targetProject || '').trim(),
        presetIds,
        reels: uniqueUrls.map((u) => ({ url: u, status: 'pending', scrapeStatus: 'pending', sourceUrl: '' })),
        items,
      };

      const jobs = loadJobs();
      jobs.unshift(job);
      saveJobs(jobs, job);

      // Start asynchronously
      runPipelineJob(jobId).catch((err) => {
        pushLog(`❌ Lỗi nghiêm trọng job ${jobId}: ${err?.message || err}`, 'error', jobId);
      });
      return sendJson(res, 200, job);
    }

    // TTC Studio Playwright Login & Auto-Publish endpoints
    if (req.method === 'POST' && p === '/api/ttc/login') {
      const q = getTtcQueueStatus();
      if (q.active || q.total > 0) {
        return sendJson(res, 409, { error: 'TTC Studio đang có bài đang đăng/chờ lượt — hãy chờ xong rồi mới mở đăng nhập.' });
      }
      const cms = loadSettings().cmsConfig || {};
      openTtcLogin({
        portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
        onLog: (m) => pushLog(m, 'info', 'TTC-LOGIN'),
        onAuthChange: (info) => {
          broadcast('auth_status', {
            ...info,
            ttcReady: Boolean(info.target === 'ttc' ? info.loggedIn : getTtcStatus().hasProfile),
            fbReady: getFbStatus().hasProfile,
          });
        },
      }).catch((err) => {
        pushLog(`Lỗi mở đăng nhập TTC Studio: ${err?.message || err}`, 'error', 'TTC-LOGIN');
        broadcast('auth_status', { target: 'ttc', loggedIn: false, error: err?.message || String(err), ttcReady: getTtcStatus().hasProfile, fbReady: getFbStatus().hasProfile });
      });
      return sendJson(res, 200, { ok: true, msg: 'Đã mở cửa sổ Chrome đăng nhập TTC Studio.' });
    }
    if (req.method === 'POST' && p === '/api/ttc/auto-login') {
      const cms = loadSettings().cmsConfig || {};
      if (!cms.email || !cms.password) {
        return sendJson(res, 400, { error: 'Hãy nhập Email và Mật khẩu CMS rồi bấm "Lưu cấu hình CMS" trước!' });
      }
      try {
        const result = await autoLoginTtcStudio({
          portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
          email: cms.email,
          password: cms.password,
          expectedSessionKey: cms.activeSessionKey || '',
          forceRelogin: true,
          onLog: (m) => pushLog(m, 'info', 'TTC-LOGIN'),
        });
        let updatedSettings = null;
        if ((Array.isArray(result.sites) && result.sites.length > 0) || result.sessionKey) {
          const cur = loadSettings();
          const mergedCms = { ...(cur.cmsConfig || {}) };
          if (Array.isArray(result.sites) && result.sites.length > 0) mergedCms.sites = result.sites;
          if (result.sessionKey) mergedCms.activeSessionKey = result.sessionKey;
          updatedSettings = { ...cur, cmsConfig: mergedCms };
          saveJson(SETTINGS_FILE, updatedSettings);
        }
        broadcast('auth_status', {
          target: 'ttc',
          loggedIn: true,
          autoLoggedIn: true,
          ttcReady: true,
          fbReady: getFbStatus().hasProfile,
        });
        return sendJson(res, 200, {
          ...result,
          settings: updatedSettings ? sanitizeSettingsForClient(updatedSettings) : sanitizeSettingsForClient(loadSettings()),
        });
      } catch (err) {
        pushLog(`⚠️ Đăng nhập tự động TTC Studio thất bại: ${err?.message || err}`, 'warn', 'TTC-LOGIN');
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }
    if (req.method === 'POST' && p === '/api/ttc/sites') {
      const cms = loadSettings().cmsConfig || {};
      try {
        const result = await fetchTtcWebsites({
          portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
          email: cms.email || '',
          password: cms.password || '',
          expectedSessionKey: cms.activeSessionKey || '',
          onLog: (m) => pushLog(m, 'info', 'TTC-SITES'),
        });
        const cur = loadSettings();
        const curCms = cur.cmsConfig || {};
        const mergedCms = { ...curCms, sites: result.sites };
        if (result.sessionKey) mergedCms.activeSessionKey = result.sessionKey;
        // Sync stale siteId automatically if user switched TTC account!
        const curSiteStillValid = result.sites.some((s) => s.id === String(curCms.siteId || ''));
        if (!curSiteStillValid && result.sites.length > 0) {
          const domainMatch = curCms.domain
            ? result.sites.find((s) => String(s.domain || '').toLowerCase() === String(curCms.domain).toLowerCase())
            : null;
          const pickedSite = domainMatch || result.sites[0];
          mergedCms.siteId = pickedSite.id;
          if (pickedSite.domain) mergedCms.domain = pickedSite.domain;
        }
        const saved = { ...cur, cmsConfig: mergedCms };
        saveJson(SETTINGS_FILE, saved);
        broadcast('auth_status', {
          target: 'ttc',
          loggedIn: true,
          ttcReady: true,
          fbReady: getFbStatus().hasProfile,
        });
        pushLog(`✅ Đã tải ${result.sites.length} Website từ TTC Studio.`, 'success', 'TTC-SITES');
        return sendJson(res, 200, {
          ok: true,
          sites: result.sites,
          settings: sanitizeSettingsForClient(saved),
        });
      } catch (err) {
        pushLog(`⚠️ Tải danh sách Website TTC Studio thất bại: ${err?.message || err}`, 'warn', 'TTC-SITES');
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }
    if (req.method === 'GET' && p === '/api/ttc/status') {
      return sendJson(res, 200, { ...getTtcStatus(), queue: getTtcQueueStatus() });
    }

    // Facebook 1-time Login & Comment Link Extraction endpoints
    if (req.method === 'POST' && p === '/api/fb/login') {
      const q = getFbStatus().queue;
      if (q.active || q.total > 0) {
        return sendJson(res, 409, { error: 'Tool đang quét bình luận Facebook — vui lòng chờ xong rồi mới mở đăng nhập.' });
      }
      openFbLogin({
        onLog: (m) => pushLog(m, 'info', 'FB-LOGIN'),
        onAuthChange: (info) => {
          broadcast('auth_status', {
            ...info,
            ttcReady: getTtcStatus().hasProfile,
            fbReady: Boolean(info.target === 'fb' ? info.loggedIn : getFbStatus().hasProfile),
          });
        },
      }).catch((err) => {
        pushLog(`Lỗi mở đăng nhập Facebook: ${err?.message || err}`, 'error', 'FB-LOGIN');
        broadcast('auth_status', { target: 'fb', loggedIn: false, error: err?.message || String(err), ttcReady: getTtcStatus().hasProfile, fbReady: getFbStatus().hasProfile });
      });
      return sendJson(res, 200, { ok: true, msg: 'Đã mở cửa sổ Chrome đăng nhập Facebook.' });
    }
    if (req.method === 'GET' && p === '/api/fb/status') {
      return sendJson(res, 200, getFbStatus());
    }

    // ================= EXCHANGE APIs (Reel Studio <-> Standalone FB Poster) =================
    const getStudioExchangePaths = () => {
      const customDir = String(loadSettings()?.exchangeDir || '').trim();
      const exchangeDir = customDir ? path.resolve(customDir) : path.resolve(__dirname, '..', 'reel-exchange');
      return {
        exchangeDir,
        contentPackFile: path.join(exchangeDir, 'content-pack.json'),
        postedReportFile: path.join(exchangeDir, 'posted-report.json'),
      };
    };

    if (req.method === 'GET' && p === '/api/exchange/info') {
      const ex = getStudioExchangePaths();
      let packCount = 0;
      let packExportedAt = null;
      if (fs.existsSync(ex.contentPackFile)) {
        try {
          const j = JSON.parse(fs.readFileSync(ex.contentPackFile, 'utf8').replace(/^\uFEFF/, ''));
          packCount = Array.isArray(j?.items) ? j.items.length : 0;
          packExportedAt = j?.exportedAt || null;
        } catch {}
      }
      let reportCount = 0;
      let reportExportedAt = null;
      if (fs.existsSync(ex.postedReportFile)) {
        try {
          const r = JSON.parse(fs.readFileSync(ex.postedReportFile, 'utf8').replace(/^\uFEFF/, ''));
          reportCount = Array.isArray(r?.records) ? r.records.length : 0;
          reportExportedAt = r?.exportedAt || null;
        } catch {}
      }
      return sendJson(res, 200, {
        ...ex,
        contentPackExists: fs.existsSync(ex.contentPackFile),
        packCount,
        packExportedAt,
        postedReportExists: fs.existsSync(ex.postedReportFile),
        reportCount,
        reportExportedAt,
      });
    }

    if (req.method === 'POST' && p === '/api/exchange/export-pack') {
      const body = await readJsonBody(req).catch(() => ({}));
      const idFilter = Array.isArray(body.itemIds) && body.itemIds.length > 0
        ? new Set(body.itemIds.map(String))
        : null;
      const all = await buildAllContents({ onlyComplete: true });
      const items = all
        .filter((it) => it.hasVideo && it.outputPath && (!idFilter || idFilter.has(String(it.itemId))))
        .map((it) => {
          let thumbPath = '';
          try {
            const st = fs.statSync(it.outputPath);
            const hash = crypto.createHash('md5').update(`${it.outputPath}|${st.mtimeMs}`).digest('hex');
            const candidate = path.join(THUMBS_DIR, `${hash}.jpg`);
            if (fs.existsSync(candidate)) thumbPath = candidate;
          } catch {}
          return {
            itemId: String(it.itemId),
            title: String(it.title || path.basename(it.outputPath || '')),
            projectId: String(it.project || 'studio'),
            projectName: String(it.project || 'Reel Studio'),
            videoPath: String(it.outputPath),
            thumbPath,
            presetId: String(it.presetId || ''),
            presetName: String(it.presetName || ''),
            hasVideo: Boolean(it.outputPath && fs.existsSync(it.outputPath)),
            caption: String(it.cleanCaption || it.caption || it.rawCaption || ''),
            cleanCaption: String(it.cleanCaption || it.caption || it.rawCaption || ''),
            chapUrl: String(it.chapUrl || ''),
            sourceUrl: String(it.reelUrl || it.storyUrl || ''),
            uploader: String(it.uploader || ''),
            duration: Number(it.duration || 0) || 0,
            contentStatus: String(it.contentStatus || 'ready'),
            createdAt: it.createdAt || new Date().toISOString(),
          };
        });
      const ex = getStudioExchangePaths();
      fs.mkdirSync(ex.exchangeDir, { recursive: true });
      const payload = {
        schemaVersion: 1,
        tool: 'reel-studio',
        exportedAt: new Date().toISOString(),
        total: items.length,
        items,
      };
      fs.writeFileSync(ex.contentPackFile, JSON.stringify(payload, null, 2), 'utf8');
      pushLog(`📤 Đã xuất gói ${items.length} video sang Poster: ${ex.contentPackFile}`, 'success');
      return sendJson(res, 200, { ok: true, filePath: ex.contentPackFile, exchangeDir: ex.exchangeDir, count: items.length, exportedAt: payload.exportedAt });
    }

    if (req.method === 'POST' && p === '/api/exchange/import-report') {
      const body = await readJsonBody(req).catch(() => ({}));
      const ex = getStudioExchangePaths();
      let report = body.report || null;
      let filePath = ex.postedReportFile;
      if (!report) {
        if (!fs.existsSync(ex.postedReportFile)) {
          return sendJson(res, 404, { error: `Chưa tìm thấy "${ex.postedReportFile}". Hãy bấm "📤 Xuất báo cáo về Studio" bên Tool FB Reel Poster trước!` });
        }
        report = JSON.parse(fs.readFileSync(ex.postedReportFile, 'utf8').replace(/^\uFEFF/, ''));
      } else {
        filePath = 'uploaded-json';
      }
      const records = Array.isArray(report?.records) ? report.records : (Array.isArray(report) ? report : []);
      let updatedItems = 0;
      const seenItemUpdates = new Set();
      for (const rec of records) {
        const itemId = String(rec?.itemId || '').trim();
        if (!itemId) continue;
        const st = String(rec?.status || '').toLowerCase();
        const isFinal = ['done', 'sheet_done', 'dispatched', 'posted'].includes(st);
        const hit = findAndUpdateItem(itemId, (it) => {
          let changed = false;
          if (isFinal && it.contentStatus !== 'used' && it.contentStatus !== 'archived') {
            it.contentStatus = 'used';
            changed = true;
          } else if (st === 'csv_saved' && (!it.contentStatus || it.contentStatus === 'ready')) {
            it.contentStatus = 'queued';
            changed = true;
          }
          if (rec.postedAt && (!it.lastPostedAt || Date.parse(rec.postedAt) > Date.parse(it.lastPostedAt))) {
            it.lastPostedAt = rec.postedAt;
            it.lastPostedAccount = rec.account || '';
            it.lastPostedPageUrl = rec.pageUrl || '';
            changed = true;
          }
          return changed;
        });
        if (hit && !seenItemUpdates.has(itemId)) {
          seenItemUpdates.add(itemId);
          updatedItems++;
        }
      }
      if (updatedItems > 0) broadcast('jobs_sync', { jobs: loadJobs() });
      pushLog(`📥 Đã đọc báo cáo Poster (${records.length} bản ghi, cập nhật ${updatedItems} content).`, 'info');
      return sendJson(res, 200, { ok: true, filePath, totalRecords: records.length, updatedItems });
    }

    const bulkScrapeTtcMatch = p.match(/^\/api\/jobs\/([^/]+)\/bulk-scrape-ttc$/);
    if (req.method === 'POST' && bulkScrapeTtcMatch) {
      const jobId = decodeURIComponent(bulkScrapeTtcMatch[1]);
      const body = await readJsonBody(req);
      const doTtc = body.autoPublishTtc !== false;
      const initJobs = loadJobs();
      const initJob = initJobs.find((j) => j.id === jobId);
      if (!initJob) return sendJson(res, 404, { error: 'Không tìm thấy job.' });

      const targets = [];
      for (let i = 0; i < (initJob.reels || []).length; i++) {
        const r = initJob.reels[i];
        if (!r || r.status !== 'downloaded') continue;
        if (r.scrapeStatus === 'done') continue;
        const firstIt = (initJob.items || []).find((it) => it.reelUrl === r.url);
        const srcUrl = unwrapRedirectUrl(String(r.sourceUrl || firstIt?.sourceUrls?.[0] || '').trim());
        if (!/^https?:\/\//i.test(srcUrl)) continue;
        if (/cloudflare|captcha|chặn bot/i.test(String(r.scrapeError || ''))) continue;
        targets.push({ idx: i, srcUrl });
      }
      if (targets.length === 0) {
        return sendJson(res, 400, { error: 'Không còn bài nào có link báo chưa cào (bài bị Cloudflare chặn cần tự xử lý tay).' });
      }

      const maxCh = Math.max(1, Math.min(20, Number(body.maxChapters ?? initJob.maxChapters ?? 20) || 20));
      for (const t of targets) {
        const r = initJob.reels[t.idx];
        r.sourceUrl = t.srcUrl;
        r.scrapeStatus = 'scraping';
        r.scrapeError = '';
      }
      saveJobs(initJobs, initJob);
      pushLog(`↻ Bắt đầu cào hàng loạt ${targets.length} bài${doTtc ? ' + tự đăng TTC lấy Link Chap 1' : ''}...`, 'info', jobId);

      const updateOne = (idx, fn) => {
        const fj = loadJobs();
        const fjob = fj.find((x) => x.id === jobId);
        if (!fjob || !fjob.reels || !fjob.reels[idx]) return null;
        fn(fjob, fjob.reels[idx]);
        saveJobs(fj, fjob);
        return fjob;
      };

      void (async () => {
        const scrapedOk = [];
        let cursor = 0;
        const workers = Math.max(1, Math.min(6, targets.length));
        const runScrape = async () => {
          while (true) {
            const k = cursor++;
            if (k >= targets.length) break;
            const { idx, srcUrl } = targets[k];
            const snapJob = loadJobs().find((x) => x.id === jobId);
            const snapReel = snapJob?.reels?.[idx];
            if (!snapJob || !snapReel) continue;
            try {
              const scDir = path.join(snapJob.jobOutDir || path.join(snapJob.outputDir || OUTPUTS_DIR, snapJob.id), 'scraped');
              const sc = await scrapeStoryUrl({
                url: srcUrl,
                maxChapters: maxCh,
                outDir: scDir,
                slug: safeFileName(snapReel.meta?.id || `reel_${idx + 1}`),
                onLog: (m) => pushLog(m, 'info', `CÀO#${idx + 1}`),
              });
              let pendingCnt = 0;
              updateOne(idx, (j, r) => {
                r.scrapeStatus = 'done';
                r.scrapeError = '';
                r.scraped = {
                  title: sc.title,
                  chapterCount: sc.chapterCount,
                  totalChars: sc.totalChars,
                  jsonPath: sc.jsonPath,
                  txtPath: sc.txtPath,
                };
                for (const it of (j.items || [])) {
                  if (it.reelUrl === r.url) {
                    it.scrapedTitle = sc.title;
                    it.chapterCount = sc.chapterCount;
                    it.scrapedJsonPath = sc.jsonPath;
                    it.scrapedTxtPath = sc.txtPath;
                    if (it.status === 'waiting_article') {
                      it.status = 'queued_render';
                      it.error = '';
                      pendingCnt++;
                    }
                  }
                }
              });
              if (pendingCnt > 0) {
                renderWaitingItemsForReel(jobId, idx).catch(() => {});
              }
              scrapedOk.push({ idx, srcUrl, title: sc.title, jsonPath: sc.jsonPath });
            } catch (scErr) {
              updateOne(idx, (_j, r) => {
                r.scrapeStatus = 'needs_manual';
                r.scrapeError = scErr?.message || String(scErr);
              });
            }
          }
        };
        await Promise.all(Array.from({ length: workers }, () => runScrape()));
        pushLog(`✅ Đã cào xong ${scrapedOk.length}/${targets.length} bài!`, 'success', jobId);

        if (doTtc && scrapedOk.length > 0) {
          const settings = loadSettings();
          const cms = settings.cmsConfig || {};
          for (const entry of scrapedOk) {
            const { idx, srcUrl, title, jsonPath } = entry;
            const snapJob = loadJobs().find((x) => x.id === jobId);
            const snapReel = snapJob?.reels?.[idx];
            if (!snapJob || !snapReel) continue;
            if (/^https?:\/\//i.test(String(snapReel.chap1Url || ''))) continue;
            updateOne(idx, (_j, r) => { r.ttcStatus = 'queued'; r.ttcError = ''; });
            try {
              const prep = await prepareStoryForTtc({
                startUrl: srcUrl,
                scraped: { title, jsonPath },
                maxChapters: maxCh,
                outDir: scrapeDirOf(snapJob),
                slug: safeFileName(snapReel.meta?.id || `reel_${idx + 1}`),
                onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
              });
              if (prep.rescraped) updateOne(idx, (j, r) => applyScrapedToJob(j, r, prep.rescraped));
              const pub = await publishToTtcStudio({
                chapterUrls: prep.chapterUrls,
                skipUrlImport: prep.skipUrlImport,
                storyTitle: prep.storyTitle,
                scrapedJsonPath: prep.scrapedJsonPath,
                portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
                siteId: cms.siteId || '',
                targetDomain: cms.domain || '',
                cmsEmail: cms.email || '',
                cmsPassword: cms.password || '',
                maxChapters: maxCh,
                headless: true,
                onStart: () => updateOne(idx, (_j, r) => { r.ttcStatus = 'publishing'; }),
                onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
              });
              updateOne(idx, (j, r) => {
                r.ttcStatus = 'done';
                r.chap1Url = pub.chap1Url || '';
                r.ttcPublishedCount = Number(pub.count || 0);
                r.ttcExpectedCount = Number(pub.expectedCount || pub.count || 0);
                r.ttcPartial = Boolean(pub.partial);
                r.ttcError = pub.partial ? `Cảnh báo: chỉ đăng được ${r.ttcPublishedCount}/${r.ttcExpectedCount} chương (bài chưa đủ, sẽ không tự tái sử dụng).` : '';
                for (const it of (j.items || [])) {
                  if (it.reelUrl === r.url && pub.chap1Url) it.chapUrl = pub.chap1Url;
                }
              });
              pushLog(`🎉 Xong TTC #${idx + 1} — Link Chap 1: ${pub.chap1Url || '(trống)'}`, 'success', `TTC#${idx + 1}`);
            } catch (ttcErr) {
              updateOne(idx, (_j, r) => { r.ttcStatus = 'error'; r.ttcError = ttcErr?.message || String(ttcErr); });
              pushLog(`⚠️ TTC #${idx + 1} lỗi: ${ttcErr?.message || ttcErr}`, 'warn', `TTC#${idx + 1}`);
            }
          }
        }
      })();

      return sendJson(res, 200, { ok: true, count: targets.length });
    }

    const activeBulkCmtJobs = globalThis.__rsBulkCmtJobs || (globalThis.__rsBulkCmtJobs = new Map());

    const stopBulkCmtMatch = p.match(/^\/api\/jobs\/([^/]+)\/stop-bulk-comments$/);
    if (req.method === 'POST' && stopBulkCmtMatch) {
      const jobId = decodeURIComponent(stopBulkCmtMatch[1]);
      const st = activeBulkCmtJobs.get(jobId);
      if (st) st.cancelled = true;
      const dropped = cancelPendingFbTasks('Đã dừng quét bình luận hàng loạt.');
      activeBulkCmtJobs.delete(jobId);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (job) {
        job.bulkCmtRunning = false;
        saveJobs(jobs, job);
      }
      pushLog(`⏹ Đã dừng quét Cmt hàng loạt cho job ${jobId}${dropped ? ` (hủy ${dropped} bài đang chờ)` : ''}.`, 'warn', jobId);
      return sendJson(res, 200, { ok: true, dropped });
    }

    const bulkCmtMatch = p.match(/^\/api\/jobs\/([^/]+)\/bulk-scan-comments$/);
    if (req.method === 'POST' && bulkCmtMatch) {
      const jobId = decodeURIComponent(bulkCmtMatch[1]);
      if (activeBulkCmtJobs.has(jobId)) {
        return sendJson(res, 409, { error: 'Job này đang quét Cmt hàng loạt rồi!' });
      }
      if (!getFbStatus().hasProfile) {
        return sendJson(res, 400, { error: 'Chưa đăng nhập Facebook để đọc bình luận — vào tab Cài đặt → Đăng nhập Facebook (1 lần) trước.' });
      }
      const body = await readJsonBody(req);
      const autoScrapeFound = body.autoScrape !== false;
      const initJobs = loadJobs();
      const initJob = initJobs.find((j) => j.id === jobId);
      if (!initJob) return sendJson(res, 404, { error: 'Không tìm thấy job.' });

      const targets = [];
      for (let i = 0; i < (initJob.reels || []).length; i++) {
        const r = initJob.reels[i];
        if (!r || r.status !== 'downloaded') continue;
        if (!/facebook\.com/i.test(String(r.url || ''))) continue;
        const firstIt = (initJob.items || []).find((it) => it.reelUrl === r.url);
        const curSrc = String(r.sourceUrl || firstIt?.sourceUrls?.[0] || '').trim();
        if (/^https?:\/\//i.test(curSrc)) continue;
        targets.push(i);
      }
      if (targets.length === 0) {
        return sendJson(res, 400, { error: 'Không còn bài nào thiếu link báo cần quét Cmt!' });
      }

      const st = { cancelled: false };
      activeBulkCmtJobs.set(jobId, st);
      initJob.bulkCmtRunning = true;
      saveJobs(initJobs, initJob);
      pushLog(`💬 Bắt đầu quét Cmt hàng loạt cho ${targets.length} bài thiếu link (1 Chrome ấm, timeout 40s/bài)...`, 'info', jobId);

      const updateOne = (idx, fn) => {
        const fj = loadJobs();
        const fjob = fj.find((x) => x.id === jobId);
        if (!fjob || !fjob.reels || !fjob.reels[idx]) return null;
        fn(fjob, fjob.reels[idx]);
        saveJobs(fj, fjob);
        return fjob;
      };

      void (async () => {
        let foundCnt = 0;
        let scrapedCnt = 0;
        let missCnt = 0;
        try {
          for (let k = 0; k < targets.length; k++) {
            if (st.cancelled) break;
            const idx = targets[k];
            const snapJob = loadJobs().find((x) => x.id === jobId);
            const snapReel = snapJob?.reels?.[idx];
            if (!snapJob || !snapReel) continue;
            const alreadySrc = String(snapReel.sourceUrl || '').trim();
            if (/^https?:\/\//i.test(alreadySrc)) continue;

            updateOne(idx, (_j, r) => {
              r.scrapeStatus = 'scraping';
              r.scrapeError = `Đang quét Cmt (${k + 1}/${targets.length})...`;
            });
            try {
              const cmt = await extractLinkFromReelComments({
                reelUrl: snapReel.url,
                pageAuthor: snapReel.meta?.uploader || '',
                headless: true,
                onLog: (m) => pushLog(m, 'info', `CMT#${idx + 1}`),
              });
              if (cmt.ok && cmt.sourceUrl) {
                foundCnt++;
                const maxCh = Math.max(1, Math.min(20, Number(snapJob.maxChapters || 20) || 20));
                updateOne(idx, (j, r) => {
                  r.sourceUrl = cmt.sourceUrl;
                  r.sourceOrigin = cmt.authorMatched ? 'comment_author' : 'comment';
                  r.scrapeStatus = autoScrapeFound ? 'scraping' : 'needs_manual';
                  r.scrapeError = '';
                  for (const it of (j.items || [])) {
                    if (it.reelUrl === r.url) {
                      it.sourceUrls = [cmt.sourceUrl];
                      it.sourceOrigin = r.sourceOrigin;
                    }
                  }
                });
                if (autoScrapeFound && !st.cancelled) {
                  try {
                    const scDir = path.join(snapJob.jobOutDir || path.join(snapJob.outputDir || OUTPUTS_DIR, snapJob.id), 'scraped');
                    const sc = await scrapeStoryUrl({
                      url: cmt.sourceUrl,
                      maxChapters: maxCh,
                      outDir: scDir,
                      slug: safeFileName(snapReel.meta?.id || `reel_${idx + 1}`),
                      onLog: (m) => pushLog(m, 'info', `CÀO#${idx + 1}`),
                    });
                    scrapedCnt++;
                    updateOne(idx, (j, r) => {
                      r.scrapeStatus = 'done';
                      r.scrapeError = '';
                      r.scraped = {
                        title: sc.title,
                        chapterCount: sc.chapterCount,
                        totalChars: sc.totalChars,
                        jsonPath: sc.jsonPath,
                        txtPath: sc.txtPath,
                      };
                      for (const it of (j.items || [])) {
                        if (it.reelUrl === r.url) {
                          it.scrapedTitle = sc.title;
                          it.chapterCount = sc.chapterCount;
                          it.scrapedJsonPath = sc.jsonPath;
                          it.scrapedTxtPath = sc.txtPath;
                        }
                      }
                    });
                  } catch (scErr) {
                    updateOne(idx, (_j, r) => {
                      r.scrapeStatus = 'needs_manual';
                      r.scrapeError = scErr?.message || String(scErr);
                    });
                  }
                }
              } else {
                missCnt++;
                updateOne(idx, (_j, r) => {
                  r.scrapeStatus = 'needs_manual';
                  r.scrapeError = `Đã quét ${cmt.articleCount || 0} bình luận nhưng chưa thấy link truyện/báo bên ngoài.`;
                });
              }
            } catch (cmtErr) {
              missCnt++;
              updateOne(idx, (_j, r) => {
                r.scrapeStatus = 'needs_manual';
                r.scrapeError = cmtErr?.message || String(cmtErr);
              });
              if (cmtErr?.code === 'FB_AUTH_DEAD') {
                pushLog(`⛔ Dừng quét Cmt hàng loạt vì phiên Facebook hết hạn/cần xác minh: ${cmtErr.message}`, 'warn', jobId);
                break;
              }
            }
          }
        } finally {
          activeBulkCmtJobs.delete(jobId);
          const fj = loadJobs();
          const fjob = fj.find((x) => x.id === jobId);
          if (fjob) {
            fjob.bulkCmtRunning = false;
            saveJobs(fj, fjob);
          }
          pushLog(`✅ Hoàn tất quét Cmt hàng loạt (${targets.length} bài): tìm thấy ${foundCnt} link, cào xong ${scrapedCnt}, chưa thấy/lỗi ${missCnt}.`, 'success', jobId);
        }
      })();

      return sendJson(res, 200, { ok: true, count: targets.length });
    }

    const fbCmtMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/find-comment-link$/);
    if (req.method === 'POST' && fbCmtMatch) {
      const jobId = decodeURIComponent(fbCmtMatch[1]);
      const idx = Number(fbCmtMatch[2]);
      const snapJobs = loadJobs();
      const snapJob = snapJobs.find((j) => j.id === jobId);
      if (!snapJob || !snapJob.reels || !snapJob.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const snapReel = snapJob.reels[idx];
      try {
        const cmt = await extractLinkFromReelComments({
          reelUrl: snapReel.url,
          pageAuthor: snapReel.meta?.uploader || '',
          headless: true,
          onLog: (m) => pushLog(m, 'info', `CMT#${idx + 1}`),
        });
        if (!cmt.ok || !cmt.sourceUrl) {
          return sendJson(res, 404, { error: `Đã quét ${cmt.articleCount || 0} bình luận nhưng chưa thấy link truyện/báo bên ngoài.` });
        }
        const freshJobs = loadJobs();
        const freshJob = freshJobs.find((j) => j.id === jobId);
        if (freshJob && freshJob.reels && freshJob.reels[idx]) {
          const r = freshJob.reels[idx];
          r.sourceUrl = cmt.sourceUrl;
          r.sourceOrigin = cmt.authorMatched ? 'comment_author' : 'comment';
          r.scrapeError = '';
          for (const it of (freshJob.items || [])) {
            if (it.reelUrl === r.url) {
              it.sourceUrls = [cmt.sourceUrl];
              it.sourceOrigin = r.sourceOrigin;
            }
          }
          saveJobs(freshJobs, freshJob);
        }
        return sendJson(res, 200, cmt);
      } catch (err) {
        return sendJson(res, 400, { error: err?.message || String(err) });
      }
    }

    const ttcPubMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/publish-ttc$/);
    if (req.method === 'POST' && ttcPubMatch) {
      const jobId = decodeURIComponent(ttcPubMatch[1]);
      const idx = Number(ttcPubMatch[2]);
      const body = await readJsonBody(req);

      // Helper always reloads latest jobs.json so concurrent queued clicks never overwrite each other!
      const updateTtcReel = (updater) => {
        const freshJobs = loadJobs();
        const freshJob = freshJobs.find((j) => j.id === jobId);
        if (!freshJob || !freshJob.reels || !freshJob.reels[idx]) return null;
        updater(freshJob, freshJob.reels[idx]);
        saveJobs(freshJobs, freshJob);
        return freshJob;
      };

      const snapJobs = loadJobs();
      const snapJob = snapJobs.find((j) => j.id === jobId);
      if (!snapJob || !snapJob.reels || !snapJob.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const snapReel = snapJob.reels[idx];
      if (snapReel.ttcStatus === 'publishing' || snapReel.ttcStatus === 'queued') {
        return sendJson(res, 409, { error: 'Bài này đang đăng hoặc đang xếp hàng TTC Studio rồi!' });
      }
      const startUrl = unwrapRedirectUrl(String(body.sourceUrl ?? snapReel.sourceUrl ?? '').trim());
      if (!/^https?:\/\//i.test(startUrl)) return sendJson(res, 400, { error: 'Hãy dán link truyện nguồn vào ô cột 2 trước!' });
      const cms = loadSettings().cmsConfig || {};

      // Never re-publish an already-published article on the user's own site (*.zaply.live / cms domain)
      if (isOwnPublishedArticleUrl(startUrl, loadSettings())) {
        updateTtcReel((j, r) => {
          r.sourceUrl = startUrl;
          r.ttcStatus = 'done';
          r.chap1Url = startUrl;
          r.ttcError = '';
          r.reusedLink = true;
          for (const it of (j.items || [])) {
            if (it.reelUrl === r.url) it.chapUrl = startUrl;
          }
        });
        pushLog(`♻️ Link đã là bài báo xuất bản sẵn (${startUrl}) — tự gán làm Link Chap 1, không đăng trùng lên TTC!`, 'success', `TTC#${idx + 1}`);
        return sendJson(res, 200, { ok: true, chap1Url: startUrl, reused: true });
      }

      const maxCh = Math.max(1, Math.min(20, Number(body.maxChapters ?? snapJob.maxChapters ?? 2) || 20));
      const storyTitle = snapReel.scraped?.title || '';

      const qNow = getTtcQueueStatus();
      updateTtcReel((_j, r) => {
        r.sourceUrl = startUrl;
        r.ttcStatus = qNow.total > 0 ? 'queued' : 'publishing';
        r.ttcError = '';
      });

      try {
        const prep = await prepareStoryForTtc({
          startUrl,
          scraped: snapReel.scraped,
          maxChapters: maxCh,
          outDir: scrapeDirOf(snapJob),
          slug: safeFileName(snapReel.meta?.id || `reel_${idx + 1}`),
          onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
        });
        if (prep.rescraped) updateTtcReel((j, r) => applyScrapedToJob(j, r, prep.rescraped));
        const pub = await publishToTtcStudio({
          chapterUrls: prep.chapterUrls,
          skipUrlImport: prep.skipUrlImport,
          storyTitle: prep.storyTitle || storyTitle,
          scrapedJsonPath: prep.scrapedJsonPath,
          portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
          siteId: cms.siteId || '',
          targetDomain: cms.domain || '',
          cmsEmail: cms.email || '',
          cmsPassword: cms.password || '',
          maxChapters: maxCh,
          headless: true,
          onStart: () => {
            updateTtcReel((_j, r) => { r.ttcStatus = 'publishing'; });
          },
          onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
        });
        updateTtcReel((j, r) => {
          r.ttcStatus = 'done';
          r.chap1Url = pub.chap1Url || '';
          r.ttcPublishedCount = Number(pub.count || 0);
          r.ttcExpectedCount = Number(pub.expectedCount || pub.count || 0);
          r.ttcPartial = Boolean(pub.partial);
          r.ttcError = pub.partial
            ? `Cảnh báo: chỉ đăng được ${r.ttcPublishedCount}/${r.ttcExpectedCount} chương (bài chưa đủ, sẽ không tự tái sử dụng).`
            : '';
          for (const it of (j.items || [])) {
            if (it.reelUrl === r.url && pub.chap1Url) {
              it.chapUrl = pub.chap1Url;
            }
          }
        });
        return sendJson(res, 200, { ok: true, ...pub });
      } catch (err) {
        const msg = err?.message || String(err);
        updateTtcReel((_j, r) => {
          r.ttcStatus = 'error';
          r.ttcError = msg;
        });
        return sendJson(res, 400, { error: msg });
      }
    }

    const ttcRetryAllMatch = p.match(/^\/api\/jobs\/([^/]+)\/ttc-retry-failed$/);
    if (req.method === 'POST' && ttcRetryAllMatch) {
      const jobId = decodeURIComponent(ttcRetryAllMatch[1]);
      const body = await readJsonBody(req);

      const getReelSourceUrl = (job, reel) => {
        const firstIt = (job.items || []).find((it) => it.reelUrl === reel.url);
        return unwrapRedirectUrl(String(reel.sourceUrl || firstIt?.sourceUrls?.[0] || '').trim());
      };
      const getReelChapUrl = (job, reel) => {
        const matching = (job.items || []).filter((it) => it.reelUrl === reel.url);
        return String(reel.chap1Url || matching.find((it) => it.chapUrl)?.chapUrl || '').trim();
      };

      const initJobs = loadJobs();
      const initJob = initJobs.find((j) => j.id === jobId);
      if (!initJob) return sendJson(res, 404, { error: 'Không tìm thấy dự án.' });

      const targets = [];
      for (let i = 0; i < (initJob.reels || []).length; i++) {
        const r = initJob.reels[i];
        const srcUrl = getReelSourceUrl(initJob, r);
        if (!/^https?:\/\//i.test(srcUrl)) continue;
        // Skip blocked / unscraped stories (e.g. Cloudflare/CAPTCHA) so user can handle them manually!
        const isBlockedOrUnscraped = r.scrapeStatus !== 'done'
          || /cloudflare|captcha|chặn bot/i.test(String(r.scrapeError || ''));
        if (isBlockedOrUnscraped) continue;
        const existingChap = getReelChapUrl(initJob, r);
        if (/^https?:\/\//i.test(existingChap)) continue;
        if (r.ttcStatus === 'publishing' || r.ttcStatus === 'queued') continue;
        targets.push({ idx: i, sourceUrl: srcUrl });
      }

      if (targets.length === 0) {
        return sendJson(res, 400, { error: 'Không còn bài đã cào xong nào thiếu Link Chap 1 (các bài bị chặn Cloudflare/chưa cào được sẽ để bạn tự xử lý tay).' });
      }

      const maxCh = Math.max(1, Math.min(20, Number(body.maxChapters ?? initJob.maxChapters ?? 20) || 20));
      for (const t of targets) {
        const r = initJob.reels[t.idx];
        r.sourceUrl = t.sourceUrl;
        r.ttcStatus = 'queued';
        r.ttcError = '';
      }
      saveJobs(initJobs, initJob);
      pushLog(`🚀 Đã xếp hàng đăng bù TTC Studio cho ${targets.length} bài trong dự án ${jobId} (chạy tuần tự 1 phiên Chrome ấm)...`, 'info', jobId);

      // Helper always reloads latest jobs.json so concurrent updates never overwrite each other
      const updateBulkReel = (idx, updater) => {
        const freshJobs = loadJobs();
        const freshJob = freshJobs.find((j) => j.id === jobId);
        if (!freshJob || !freshJob.reels || !freshJob.reels[idx]) return null;
        updater(freshJob, freshJob.reels[idx]);
        saveJobs(freshJobs, freshJob);
        return freshJob;
      };

      // Run sequentially in background so chapters never mix across stories
      void (async () => {
        let okCount = 0;
        let failCount = 0;
        let reusedCount = 0;
        let abortReason = '';

        for (let k = 0; k < targets.length; k++) {
          const { idx, sourceUrl: fallbackUrl } = targets[k];
          const snapJob = loadJobs().find((j) => j.id === jobId);
          if (!snapJob || !snapJob.reels || !snapJob.reels[idx]) {
            pushLog(`⏹ Dự án ${jobId} đã bị xóa — dừng đăng bù TTC.`, 'warn', jobId);
            break;
          }
          const snapReel = snapJob.reels[idx];
          if (snapReel.ttcStatus !== 'queued' && snapReel.ttcStatus !== 'publishing') {
            pushLog(`⏭ Đã bỏ qua TTC Reels #${idx + 1} (người dùng đã hủy chờ / gắn link thủ công).`, 'info', jobId);
            continue;
          }
          if (abortReason) {
            updateBulkReel(idx, (_j, r) => {
              r.ttcStatus = 'error';
              r.ttcError = abortReason;
            });
            failCount++;
            continue;
          }

          const startUrl = getReelSourceUrl(snapJob, snapReel) || fallbackUrl;
          const existingChap = getReelChapUrl(snapJob, snapReel);
          if (/^https?:\/\//i.test(existingChap)) {
            updateBulkReel(idx, (_j, r) => {
              r.ttcStatus = 'done';
              r.chap1Url = existingChap;
              r.ttcError = '';
            });
            okCount++;
            continue;
          }

          const settingsNow = loadSettings();
          const cms = settingsNow.cmsConfig || {};

          if (isOwnPublishedArticleUrl(startUrl, settingsNow)) {
            updateBulkReel(idx, (j, r) => {
              r.sourceUrl = startUrl;
              r.ttcStatus = 'done';
              r.chap1Url = startUrl;
              r.ttcError = '';
              r.reusedLink = true;
              for (const it of (j.items || [])) {
                if (it.reelUrl === r.url) it.chapUrl = startUrl;
              }
            });
            pushLog(`♻️ [${k + 1}/${targets.length}] Link đã là bài báo xuất bản sẵn — tự gán làm Link Chap 1!`, 'success', `TTC#${idx + 1}`);
            okCount++;
            reusedCount++;
            continue;
          }

          updateBulkReel(idx, (_j, r) => {
            r.sourceUrl = startUrl;
            r.ttcStatus = 'publishing';
            r.ttcError = '';
          });

          try {
            pushLog(`🚀 [${k + 1}/${targets.length}] Bắt đầu đăng bù TTC Reels #${idx + 1}...`, 'info', `TTC#${idx + 1}`);
            const prep = await prepareStoryForTtc({
              startUrl,
              scraped: snapReel.scraped,
              maxChapters: maxCh,
              outDir: scrapeDirOf(snapJob),
              slug: safeFileName(snapReel.meta?.id || `reel_${idx + 1}`),
              onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
            });
            if (prep.rescraped) updateBulkReel(idx, (j, r) => applyScrapedToJob(j, r, prep.rescraped));
            const pub = await publishToTtcStudio({
              chapterUrls: prep.chapterUrls,
              skipUrlImport: prep.skipUrlImport,
              storyTitle: prep.storyTitle,
              scrapedJsonPath: prep.scrapedJsonPath,
              portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
              siteId: cms.siteId || '',
          targetDomain: cms.domain || '',
              cmsEmail: cms.email || '',
              cmsPassword: cms.password || '',
              maxChapters: maxCh,
              headless: true,
              onStart: () => {
                updateBulkReel(idx, (_j, r) => { r.ttcStatus = 'publishing'; });
              },
              onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
            });
            updateBulkReel(idx, (j, r) => {
              r.ttcStatus = 'done';
              r.chap1Url = pub.chap1Url || '';
              r.ttcPublishedCount = Number(pub.count || 0);
              r.ttcExpectedCount = Number(pub.expectedCount || pub.count || 0);
              r.ttcPartial = Boolean(pub.partial);
              r.ttcError = pub.partial
                ? `Cảnh báo: chỉ đăng được ${r.ttcPublishedCount}/${r.ttcExpectedCount} chương (bài chưa đủ, sẽ không tự tái sử dụng).`
                : '';
              for (const it of (j.items || [])) {
                if (it.reelUrl === r.url && pub.chap1Url) {
                  it.chapUrl = pub.chap1Url;
                }
              }
            });
            okCount++;
            pushLog(`✅ [${k + 1}/${targets.length}] Xong Reels #${idx + 1} — Link Chap 1: ${pub.chap1Url || '(trống)'}`, 'success', `TTC#${idx + 1}`);
          } catch (err) {
            const msg = err?.message || String(err);
            failCount++;
            updateBulkReel(idx, (_j, r) => {
              r.ttcStatus = 'error';
              r.ttcError = msg;
            });
            pushLog(`⚠️ [${k + 1}/${targets.length}] Reels #${idx + 1} lỗi: ${msg.slice(0, 260)}`, 'error', `TTC#${idx + 1}`);
            if (/Chưa đăng nhập TTC Studio|CAPTCHA|2FA|Đăng nhập tự động thất bại|Sai email hoặc mật khẩu/i.test(msg)) {
              abortReason = `Dừng hàng loạt do lỗi đăng nhập TTC: ${msg}`;
              pushLog(`⏹ ${abortReason}`, 'error', jobId);
            }
          }
        }

        const reuseNote = reusedCount ? ` (tự gán lại ${reusedCount} link có sẵn)` : '';
        pushLog(`🏁 Hoàn tất đăng bù TTC (${jobId}): ${okCount}/${targets.length} thành công, ${failCount} lỗi${reuseNote}.`, okCount > 0 && failCount === 0 ? 'success' : (okCount > 0 ? 'warn' : 'error'), jobId);
      })().catch((err) => {
        pushLog(`⚠️ Lỗi vòng lặp đăng bù TTC (${jobId}): ${err?.message || err}`, 'error', jobId);
      });

      return sendJson(res, 200, {
        ok: true,
        queuedCount: targets.length,
        indices: targets.map((t) => t.idx),
      });
    }

    const scrapeReelMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/scrape$/);
    if (req.method === 'POST' && scrapeReelMatch) {
      const jobId = decodeURIComponent(scrapeReelMatch[1]);
      const idx = Number(scrapeReelMatch[2]);
      const body = await readJsonBody(req);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job || !job.reels || !job.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const reel = job.reels[idx];
      const nextUrl = unwrapRedirectUrl(String(body.sourceUrl ?? reel.sourceUrl ?? '').trim());
      if (!/^https?:\/\//i.test(nextUrl)) return sendJson(res, 400, { error: 'Hãy dán link truyện/báo hợp lệ (http/https).' });
      reel.sourceUrl = nextUrl;
      reel.scrapeStatus = 'scraping';
      reel.scrapeError = '';
      saveJobs(jobs, job);

      const jobOutDir = job.jobOutDir || path.join(job.outputDir || OUTPUTS_DIR, jobId);
      try {
        const sc = await scrapeStoryUrl({
          url: nextUrl,
          maxChapters: Math.max(1, Math.min(20, Number(body.maxChapters ?? job.maxChapters ?? 20) || 20)),
          outDir: path.join(jobOutDir, 'scraped'),
          slug: reel.meta?.id || `reel_${idx + 1}`,
          onLog: (m) => pushLog(m, 'info', `CÀO#${idx + 1}`),
        });
        reel.scrapeStatus = 'done';
        reel.scraped = {
          title: sc.title,
          chapterCount: sc.chapterCount,
          totalChars: sc.totalChars,
          preview: sc.preview,
          jsonPath: sc.jsonPath,
          txtPath: sc.txtPath,
        };
        for (const it of (job.items || [])) {
          if (it.reelUrl === reel.url) {
            it.sourceUrls = [nextUrl, ...(it.sourceUrls || []).filter((u) => u !== nextUrl)];
            it.scrapedTitle = sc.title;
            it.chapterCount = sc.chapterCount;
            it.scrapedJsonPath = sc.jsonPath;
            it.scrapedTxtPath = sc.txtPath;
          }
        }
        saveJobs(jobs, job);
        const hasWaiting = (job.items || []).some((it) => it.reelUrl === reel.url && it.status === 'waiting_article');
        if (hasWaiting && !activeJobs.has(jobId)) {
          renderWaitingItemsForReel(jobId, idx).catch((e) => pushLog(`❌ Lỗi tự render sau cào bù: ${e?.message || e}`, 'error', jobId));
        }
        return sendJson(res, 200, { ok: true, scraped: reel.scraped, autoRendering: hasWaiting && !activeJobs.has(jobId) });
      } catch (err) {
        reel.scrapeStatus = 'needs_manual';
        reel.scrapeError = err?.message || String(err);
        saveJobs(jobs, job);
        return sendJson(res, 400, { error: reel.scrapeError });
      }
    }

    const ttcResetMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/ttc-reset$/);
    if (req.method === 'POST' && ttcResetMatch) {
      const jobId = decodeURIComponent(ttcResetMatch[1]);
      const idx = Number(ttcResetMatch[2]);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job || !job.reels || !job.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const reel = job.reels[idx];
      reel.ttcStatus = '';
      reel.ttcError = '';
      saveJobs(jobs, job);
      pushLog(`↩ Đã hủy chờ lượt TTC cho Reels #${idx + 1} — bạn có thể Cào/Đăng lại ngay!`, 'info', `TTC#${idx + 1}`);
      return sendJson(res, 200, { ok: true });
    }

    const manualTextMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/manual-text$/);
    if (req.method === 'POST' && manualTextMatch) {
      const jobId = decodeURIComponent(manualTextMatch[1]);
      const idx = Number(manualTextMatch[2]);
      const body = await readJsonBody(req);
      const rawText = String(body.text || '').replace(/\r\n/g, '\n').trim();
      if (rawText.length < 150) {
        return sendJson(res, 400, { error: 'Nội dung quá ngắn (cần tối thiểu 150 ký tự). Hãy copy đủ bài báo rồi dán vào!' });
      }
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job || !job.reels || !job.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const reel = job.reels[idx];
      const baseTitle = String(body.title || '').trim()
        || rawText.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 120)
        || String(reel.cleanCaption || '').split('\n')[0].trim().slice(0, 120)
        || `Story_${idx + 1}`;

      // Split pasted text by chapter/part headings if >= 2 headings exist, otherwise save as 1 chapter
      const headingRe = /^(?:chapter|chuong|chương|part|phần)\s*\d+\b[^\n]{0,120}$/gim;
      const matches = [...rawText.matchAll(headingRe)].filter((m) => m[0].trim().length >= 6);
      let chapters = [];
      if (matches.length >= 2) {
        for (let mi = 0; mi < matches.length && chapters.length < 20; mi++) {
          const start = matches[mi].index;
          const end = mi + 1 < matches.length ? matches[mi + 1].index : rawText.length;
          const chTitle = matches[mi][0].replace(/\s+/g, ' ').trim().slice(0, 180);
          const chBody = rawText.slice(start + matches[mi][0].length, end).trim();
          if (chBody.length >= 150) {
            chapters.push({ index: chapters.length + 1, title: chTitle, url: reel.sourceUrl || '', content: chBody });
          }
        }
      }
      if (chapters.length === 0) {
        chapters = [{ index: 1, title: baseTitle, url: reel.sourceUrl || '', content: rawText }];
      }

      const safeSlug = String(extractReelIdFromUrl(reel.url) || `manual_${idx + 1}`).replace(/[^a-zA-Z0-9_-]+/g, '_');
      const scrapedDir = path.join(job.jobOutDir || path.join(job.outputDir || OUTPUTS_DIR, job.id), 'scraped');
      fs.mkdirSync(scrapedDir, { recursive: true });
      const jsonPath = path.join(scrapedDir, `${safeSlug}.json`);
      const txtPath = path.join(scrapedDir, `${safeSlug}.txt`);
      const totalChars = chapters.reduce((s, c) => s + (c.content?.length || 0), 0);
      const scraped = {
        sourceUrl: reel.sourceUrl || '',
        finalUrl: reel.sourceUrl || '',
        title: baseTitle,
        chapterCount: chapters.length,
        totalChars,
        scrapedAt: new Date().toISOString(),
        manualPasted: true,
        preview: (chapters[0]?.content || '').slice(0, 600),
        jsonPath,
        txtPath,
        chapters,
      };
      fs.writeFileSync(jsonPath, JSON.stringify(scraped, null, 2), 'utf8');
      fs.writeFileSync(txtPath, chapters.map((c) => `# ${c.title}\n\n${c.content}`).join('\n\n---\n\n'), 'utf8');

      reel.scrapeStatus = 'done';
      reel.scrapeError = '';
      reel.scraped = {
        title: scraped.title,
        chapterCount: scraped.chapterCount,
        totalChars: scraped.totalChars,
        jsonPath,
        txtPath,
        manualPasted: true,
      };
      reel.ttcStatus = body.publishTtc ? 'queued' : '';
      reel.ttcError = '';
      let pendingCnt = 0;
      for (const it of (job.items || [])) {
        if (it.reelUrl === reel.url) {
          it.scrapedTitle = scraped.title;
          it.chapterCount = scraped.chapterCount;
          it.scrapedJsonPath = jsonPath;
          it.scrapedTxtPath = txtPath;
          if (it.status === 'waiting_article') {
            it.status = 'queued_render';
            it.error = '';
            pendingCnt++;
          }
        }
      }
      saveJobs(jobs, job);
      pushLog(`📋 Đã lưu nội dung dán tay cho Reels #${idx + 1}: "${baseTitle}" (${chapters.length} chương, ${totalChars.toLocaleString()} ký tự)!`, 'success', `REEL#${idx + 1}`);
      if (pendingCnt > 0) {
        renderWaitingItemsForReel(jobId, idx).catch((e) => pushLog(`❌ Lỗi render sau dán tay: ${e?.message || e}`, 'error', jobId));
      }

      if (body.publishTtc) {
        const updateManualTtc = (updater) => {
          const freshJobs = loadJobs();
          const freshJob = freshJobs.find((j) => j.id === jobId);
          if (!freshJob || !freshJob.reels || !freshJob.reels[idx]) return;
          updater(freshJob, freshJob.reels[idx]);
          saveJobs(freshJobs, freshJob);
        };
        const settings = loadSettings();
        const cms = settings.cmsConfig || {};
        void (async () => {
          try {
            const pub = await publishToTtcStudio({
              chapterUrls: [],
              storyTitle: baseTitle,
              scrapedJsonPath: jsonPath,
              portalUrl: cms.portalUrl || 'https://cms.ttcnetwork.site',
              siteId: cms.siteId || '',
              targetDomain: cms.domain || '',
              cmsEmail: cms.email || '',
              cmsPassword: cms.password || '',
              maxChapters: Math.max(1, Math.min(20, chapters.length)),
              headless: true,
              skipUrlImport: true,
              onStart: () => updateManualTtc((_j, r) => { r.ttcStatus = 'publishing'; }),
              onLog: (m) => pushLog(m, 'info', `TTC#${idx + 1}`),
            });
            updateManualTtc((j, r) => {
              r.ttcStatus = 'done';
              r.chap1Url = pub.chap1Url || '';
              r.ttcPublishedCount = Number(pub.count || 0);
              r.ttcExpectedCount = Number(pub.expectedCount || pub.count || 0);
              r.ttcPartial = Boolean(pub.partial);
              r.ttcError = pub.partial ? `Cảnh báo: chỉ đăng được ${r.ttcPublishedCount}/${r.ttcExpectedCount} chương.` : '';
              for (const it of (j.items || [])) {
                if (it.reelUrl === r.url && pub.chap1Url) it.chapUrl = pub.chap1Url;
              }
            });
            pushLog(`🎉 Đã tự đăng TTC bài dán tay Reels #${idx + 1} — Link Chap 1: ${pub.chap1Url || '(trống)'}`, 'success', `TTC#${idx + 1}`);
          } catch (err) {
            const msg = err?.message || String(err);
            updateManualTtc((_j, r) => { r.ttcStatus = 'error'; r.ttcError = msg; });
            pushLog(`⚠️ Đăng TTC bài dán tay Reels #${idx + 1} lỗi: ${msg}`, 'warn', `TTC#${idx + 1}`);
          }
        })();
      }
      return sendJson(res, 200, { ok: true, scraped: reel.scraped, rendering: pendingCnt });
    }

    const manualContMatch = p.match(/^\/api\/jobs\/([^/]+)\/reels\/(\d+)\/manual-continue$/);
    if (req.method === 'POST' && manualContMatch) {
      const jobId = decodeURIComponent(manualContMatch[1]);
      const idx = Number(manualContMatch[2]);
      const body = await readJsonBody(req);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job || !job.reels || !job.reels[idx]) return sendJson(res, 404, { error: 'Không tìm thấy dòng Reel.' });
      const reel = job.reels[idx];
      const chapUrl = unwrapRedirectUrl(String(body.chapUrl || body.sourceUrl || '').trim());
      if (!/^https?:\/\//i.test(chapUrl)) {
        return sendJson(res, 400, { error: 'Hãy dán link báo/truyện hợp lệ (bắt đầu bằng http:// hoặc https://).' });
      }
      reel.chap1Url = chapUrl;
      if (!reel.sourceUrl) reel.sourceUrl = chapUrl;
      reel.scrapeStatus = 'done';
      reel.ttcStatus = 'done';
      reel.manualArticle = true;
      reel.scrapeError = '';
      reel.ttcError = '';
      let pendingCnt = 0;
      for (const it of (job.items || [])) {
        if (it.reelUrl === reel.url) {
          it.chapUrl = chapUrl;
          if (!it.sourceUrls || it.sourceUrls.length === 0) it.sourceUrls = [reel.sourceUrl];
          if (it.status !== 'done') {
            it.status = 'queued_render';
            it.error = '';
            pendingCnt++;
          }
        }
      }
      saveJobs(jobs, job);
      pushLog(`✍️ Đã gắn link báo thủ công cho Reels #${idx + 1}: ${chapUrl} → bắt đầu render ${pendingCnt} video!`, 'success', `REEL#${idx + 1}`);
      if (pendingCnt > 0) {
        renderWaitingItemsForReel(jobId, idx).catch((e) => pushLog(`❌ Lỗi render sau gắn link thủ công: ${e?.message || e}`, 'error', jobId));
      }
      return sendJson(res, 200, { ok: true, chapUrl, rendering: pendingCnt });
    }

    if (req.method === 'GET' && p === '/api/scraped') {
      const filePath = url.searchParams.get('path') || '';
      if (!filePath || !filePath.toLowerCase().endsWith('.json') || !fs.existsSync(filePath)) {
        return sendJson(res, 404, { error: 'Không tìm thấy dữ liệu cào.' });
      }
      const resolved = path.resolve(filePath).toLowerCase();
      const settings = loadSettings();
      const allowed = [__dirname, settings.defaultOutputDir || OUTPUTS_DIR].map((r) => path.resolve(r).toLowerCase());
      if (!allowed.some((r) => resolved.startsWith(r))) return sendJson(res, 403, { error: 'Forbidden' });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return fs.createReadStream(filePath).pipe(res);
    }

    const jobHasIssueServer = (j) => {
      if (!j) return false;
      if (j.status === 'error' || j.status === 'partial' || j.status === 'cancelled') return true;
      if ((j.items || []).some((it) => it.status === 'error')) return true;
      if ((j.reels || []).some((r) =>
        r.status === 'error'
        || r.scrapeStatus === 'needs_manual'
        || r.scrapeStatus === 'await_review'
        || r.ttcStatus === 'error'
      )) return true;
      return false;
    };

    if (req.method === 'POST' && p === '/api/jobs/clear-done') {
      const jobs = loadJobs();
      const kept = jobs.filter((j) => j.status === 'running' || activeJobs.has(j.id) || j.status !== 'done' || jobHasIssueServer(j));
      const deletedCount = jobs.length - kept.length;
      saveJobs(kept);
      broadcast('jobs_sync', { jobs: kept });
      return sendJson(res, 200, { ok: true, deletedCount, remaining: kept.length, jobs: kept });
    }

    const delJobMatch = p.match(/^\/api\/jobs\/([^/]+)$/);
    if (req.method === 'DELETE' && delJobMatch) {
      const id = decodeURIComponent(delJobMatch[1]);
      if (activeJobs.has(id)) {
        return sendJson(res, 409, { error: 'Job đang chạy — hãy bấm Hủy Job trước khi xóa.' });
      }
      const jobs = loadJobs();
      const idx = jobs.findIndex((j) => j.id === id);
      if (idx < 0) return sendJson(res, 404, { error: 'Không tìm thấy job.' });
      jobs.splice(idx, 1);
      saveJobs(jobs);
      broadcast('jobs_sync', { jobs });
      return sendJson(res, 200, { ok: true, deletedId: id, remaining: jobs.length, jobs });
    }

    const pauseMatch = p.match(/^\/api\/jobs\/([^/]+)\/pause$/);
    if (req.method === 'POST' && pauseMatch) {
      const id = decodeURIComponent(pauseMatch[1]);
      const ctrl = activeJobs.get(id);
      if (!ctrl) return sendJson(res, 409, { error: 'Job này hiện không đang chạy.' });
      ctrl.paused = true;
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === id);
      if (job) {
        job.status = 'paused';
        job.pausedAt = new Date().toISOString();
        saveJobs(jobs, job);
      }
      pushLog(`⏸ Đã tạm dừng job ${id} — các tác vụ đang chạy dở sẽ kết thúc gọn rồi chờ bạn bấm Tiếp tục.`, 'warn', id);
      return sendJson(res, 200, { ok: true, job: job || null });
    }

    const resumeMatch = p.match(/^\/api\/jobs\/([^/]+)\/resume$/);
    if (req.method === 'POST' && resumeMatch) {
      const id = decodeURIComponent(resumeMatch[1]);
      const ctrl = activeJobs.get(id);
      if (ctrl && ctrl.paused) {
        ctrl.paused = false;
        const jobs = loadJobs();
        const job = jobs.find((j) => j.id === id);
        if (job) {
          job.status = 'running';
          delete job.pausedAt;
          saveJobs(jobs, job);
        }
        if (typeof ctrl.wakePause === 'function') ctrl.wakePause();
        pushLog(`▶ Đã tiếp tục chạy job ${id}!`, 'info', id);
        return sendJson(res, 200, { ok: true, resumed: 'live', job: job || null });
      }
      if (ctrl && !ctrl.paused) {
        return sendJson(res, 409, { error: 'Job này đang chạy bình thường rồi.' });
      }
      const body = await readJsonBody(req);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === id);
      if (!job) return sendJson(res, 404, { error: 'Không tìm thấy job.' });
      const unfinished = (job.items || []).filter((it) => it.status !== 'done' && it.status !== 'error').length;
      if (unfinished === 0) {
        return sendJson(res, 400, { error: 'Job này không còn video nào chưa hoàn thành để chạy tiếp.' });
      }
      if (body.concurrency !== undefined && body.concurrency !== '') {
        const nextConc = Math.max(1, Math.min(8, Number(body.concurrency) || 2));
        if (nextConc !== job.concurrency) {
          job.concurrency = nextConc;
          saveJobs(jobs, job);
        }
      }
      runPipelineJob(id, { isResume: true }).catch((err) => {
        activeJobs.delete(id);
        pushLog(`❌ Lỗi khi tiếp tục job ${id}: ${err?.message || err}`, 'error', id);
      });
      return sendJson(res, 200, { ok: true, resumed: 'restart', unfinished, concurrency: job.concurrency });
    }

  const cancelMatch = p.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const id = decodeURIComponent(cancelMatch[1]);
      const ctrl = activeJobs.get(id);
      if (ctrl) {
        ctrl.cancelled = true;
        if (typeof ctrl.onCancel === 'function') ctrl.onCancel();
        for (const c of ctrl.children) killProc(c);
        ctrl.children.clear();
        const droppedTtc = cancelPendingTtcTasks('Đã hủy job ngay lập tức.');
        const droppedFb = cancelPendingFbTasks('Đã hủy job ngay lập tức.');
        activeJobs.delete(id);
        pushLog(`🛑 Đã HỦY NGAY job ${id} (đã ngắt toàn bộ tiến trình con${droppedTtc ? ` + hủy ${droppedTtc} bài chờ TTC` : ''}${droppedFb ? ` + hủy ${droppedFb} bài chờ bình luận FB` : ''}).`, 'warn', id);
      } else {
        cancelPendingTtcTasks('Đã hủy job.');
        cancelPendingFbTasks('Đã hủy job.');
        pushLog(`Đã gỡ trạng thái "Đang chạy" bị treo của job ${id} — bạn có thể bấm 🗑 để xóa.`, 'warn', id);
      }
      if (ctrl) detachLiveJob(id);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === id);
      if (job) {
        job.status = 'cancelled';
        job.finishedAt = new Date().toISOString();
        for (const r of (job.reels || [])) {
          if (r.status === 'downloading') r.status = 'cancelled';
          if (r.scrapeStatus === 'scraping') r.scrapeStatus = 'needs_manual';
          if (r.ttcStatus === 'queued' || r.ttcStatus === 'publishing') r.ttcStatus = undefined;
        }
        for (const it of (job.items || [])) {
          if (['pending', 'queued_render', 'rendering', 'waiting_article'].includes(it.status)) {
            it.status = 'cancelled';
          }
        }
        saveJobs(jobs, job);
      }
      return sendJson(res, 200, { ok: true, job: job || null });
    }

    // Clone a winning video into additional Preset variants (render ONLY — keep caption, source & Link Chap 1 untouched!)
    const rerenderMatch = p.match(/^\/api\/contents\/([^/]+)\/rerender-presets$/);
    if (req.method === 'POST' && rerenderMatch) {
      const srcItemId = decodeURIComponent(rerenderMatch[1]);
      const body = await readJsonBody(req);
      const presetIds = Array.isArray(body.presetIds) ? body.presetIds.map(String).filter(Boolean) : [];
      if (presetIds.length === 0) {
        return sendJson(res, 400, { error: 'Hãy chọn ít nhất 1 Preset để nhân bản!' });
      }
      const allPresets = loadPresets();
      const chosenPresets = presetIds.map((pid) => allPresets.find((x) => x.id === pid)).filter(Boolean);
      if (chosenPresets.length === 0) {
        return sendJson(res, 400, { error: 'Không tìm thấy Preset hợp lệ.' });
      }

      const allContents = await buildAllContents({ onlyComplete: false });
      const src = allContents.find((x) => x.itemId === srcItemId);
      if (!src) return sendJson(res, 404, { error: 'Không tìm thấy video gốc.' });

      const useSource = src.sourceVideoPath && fs.existsSync(src.sourceVideoPath);
      const inputVideo = useSource ? src.sourceVideoPath : (src.outputPath && fs.existsSync(src.outputPath) ? src.outputPath : '');
      if (!inputVideo) {
        return sendJson(res, 400, { error: 'Không tìm thấy file video nguồn trên ổ đĩa để render lại.' });
      }

      const settings = loadSettings();
      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const jobId = `clone-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
      const targetProject = body.targetProject !== undefined ? String(body.targetProject || '').trim() : String(src.project || '').trim();
      const reelId = src.reelId || path.basename(inputVideo, path.extname(inputVideo));
      const reelUrl = src.reelUrl || '';
      const primarySrc = (Array.isArray(src.sourceUrls) && src.sourceUrls[0]) ? src.sourceUrls[0] : '';

      const newItems = chosenPresets.map((preset, idx) => ({
        itemId: `${jobId}-${idx + 1}`,
        id: '',
        page: '',
        reelId,
        reelUrl,
        presetId: preset.id,
        presetName: preset.name,
        rawCaption: src.rawCaption || '',
        cleanCaption: src.cleanCaption || '',
        sourceUrls: Array.isArray(src.sourceUrls) ? [...src.sourceUrls] : [],
        sourceOrigin: src.sourceOrigin || '',
        sourceVideoPath: inputVideo,
        scrapedTitle: src.scrapedTitle || '',
        chapterCount: src.chapterCount || 0,
        scrapedJsonPath: src.scrapedJsonPath || '',
        scrapedTxtPath: src.scrapedTxtPath || '',
        chapUrl: src.chapUrl || '',
        project: targetProject,
        contentStatus: 'ready',
        status: 'queued_render',
        progress: 0,
        outputPath: '',
        error: '',
        clonedFrom: src.itemId,
      }));

      const cloneJob = {
        id: jobId,
        createdAt: ts.toISOString(),
        status: 'pending',
        skipDownloadAndScrape: true,
        outputDir: settings.defaultOutputDir || OUTPUTS_DIR,
        concurrency: Math.max(1, Math.min(8, Number(body.concurrency || settings.concurrency || 2))),
        autoScrape: false,
        autoCommentLink: false,
        autoPublishTtc: false,
        pauseForReview: false,
        maxChapters: 20,
        targetProject,
        presetIds: chosenPresets.map((x) => x.id),
        reels: [{
          url: reelUrl || inputVideo,
          status: 'downloaded',
          scrapeStatus: src.scrapedJsonPath ? 'done' : 'skipped',
          ttcStatus: src.chapUrl ? 'done' : undefined,
          chap1Url: src.chapUrl || '',
          sourceUrl: primarySrc,
          sourceOrigin: src.sourceOrigin || '',
          meta: {
            id: reelId,
            videoPath: inputVideo,
            cleanCaption: src.cleanCaption || '',
            rawCaption: src.rawCaption || '',
            sourceUrls: Array.isArray(src.sourceUrls) ? [...src.sourceUrls] : [],
          },
          scraped: src.scrapedTitle ? {
            title: src.scrapedTitle,
            chapterCount: src.chapterCount || 0,
            totalChars: 0,
            jsonPath: src.scrapedJsonPath || '',
            txtPath: src.scrapedTxtPath || '',
          } : undefined,
        }],
        items: newItems,
      };

      const jobs = loadJobs();
      jobs.unshift(cloneJob);
      saveJobs(jobs, cloneJob);
      if (!useSource) {
        pushLog(`⚠️ Không thấy video gốc — đang render biến thể từ file đã xuất: ${path.basename(inputVideo)}`, 'warn', jobId);
      }
      runPipelineJob(jobId).catch((err) => {
        pushLog(`❌ Lỗi nhân bản Preset ${jobId}: ${err?.message || err}`, 'error', jobId);
      });
      return sendJson(res, 200, { ok: true, job: cloneJob, count: newItems.length, usedRenderedFallback: !useSource });
    }

    // Bulk Clone multiple selected videos into additional Preset variants (deduplicates by source Reel!)
    if (req.method === 'POST' && p === '/api/contents/bulk-rerender-presets') {
      const body = await readJsonBody(req);
      const itemIds = [...new Set((Array.isArray(body.itemIds) ? body.itemIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
      const presetIds = [...new Set((Array.isArray(body.presetIds) ? body.presetIds : []).map(String).filter(Boolean))];
      const skipExisting = body.skipExisting !== false;
      if (itemIds.length === 0) return sendJson(res, 400, { error: 'Chưa chọn video nào để nhân bản!' });
      if (presetIds.length === 0) return sendJson(res, 400, { error: 'Hãy chọn ít nhất 1 Preset để nhân bản!' });

      const allPresets = loadPresets();
      const chosenPresets = presetIds.map((pid) => allPresets.find((x) => x.id === pid)).filter(Boolean);
      if (chosenPresets.length === 0) return sendJson(res, 400, { error: 'Không tìm thấy Preset hợp lệ.' });

      const allContents = await buildAllContents({ onlyComplete: false });
      const byItemId = new Map(allContents.map((x) => [String(x.itemId), x]));

      // Track which (reelKey, presetId) already have a video on disk so we avoid duplicate renders
      const existingPairs = new Set();
      for (const x of allContents) {
        if (!x.outputPath || !fs.existsSync(x.outputPath)) continue;
        const rKey = String(x.reelId || x.reelUrl || '').trim();
        if (rKey && x.presetId) existingPairs.add(`${rKey}|${x.presetId}`);
      }

      // Deduplicate selected cards by source Reel (e.g. picking both nghiep_1 & nghiep_2 of 1 Reel yields 1 source!)
      const uniqueSources = [];
      const seenReelKeys = new Set();
      let skippedMissingVideo = 0;
      for (const id of itemIds) {
        const src = byItemId.get(id);
        if (!src) continue;
        const useSource = src.sourceVideoPath && fs.existsSync(src.sourceVideoPath);
        const inputVideo = useSource ? src.sourceVideoPath : (src.outputPath && fs.existsSync(src.outputPath) ? src.outputPath : '');
        if (!inputVideo) {
          skippedMissingVideo++;
          continue;
        }
        const reelId = src.reelId || path.basename(inputVideo, path.extname(inputVideo));
        const rKey = String(reelId || src.reelUrl || inputVideo).trim();
        if (seenReelKeys.has(rKey)) continue;
        seenReelKeys.add(rKey);
        uniqueSources.push({ src, reelId, rKey, inputVideo, useSource });
      }

      if (uniqueSources.length === 0) {
        return sendJson(res, 400, { error: 'Không tìm thấy file video nguồn hợp lệ trên ổ đĩa để nhân bản.' });
      }

      const settings = loadSettings();
      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const jobId = `clone-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
      const hasTargetProject = body.targetProject !== undefined;
      const explicitProj = String(body.targetProject || '').trim();

      const newReels = [];
      const newItems = [];
      let skippedExistingCount = 0;
      let fallbackCount = 0;
      let seq = 0;

      for (const u of uniqueSources) {
        const { src, reelId, rKey, inputVideo, useSource } = u;
        const reelUrl = src.reelUrl || inputVideo;
        const primarySrc = (Array.isArray(src.sourceUrls) && src.sourceUrls[0]) ? src.sourceUrls[0] : '';
        const itemProject = hasTargetProject ? explicitProj : String(src.project || '').trim();
        const rawCap = src.rawCaption || src.originalCaption || src.cleanCaption || '';
        const cleanCap = src.originalCaption || src.cleanCaption || src.rawCaption || '';

        const toAdd = [];
        for (const preset of chosenPresets) {
          if (skipExisting && existingPairs.has(`${rKey}|${preset.id}`)) {
            skippedExistingCount++;
            continue;
          }
          seq++;
          toAdd.push({
            itemId: `${jobId}-${seq}`,
            id: '',
            page: '',
            reelId,
            reelUrl,
            presetId: preset.id,
            presetName: preset.name,
            rawCaption: rawCap,
            cleanCaption: cleanCap,
            sourceUrls: Array.isArray(src.sourceUrls) ? [...src.sourceUrls] : [],
            sourceOrigin: src.sourceOrigin || '',
            sourceVideoPath: inputVideo,
            scrapedTitle: src.scrapedTitle || '',
            chapterCount: src.chapterCount || 0,
            scrapedJsonPath: src.scrapedJsonPath || '',
            scrapedTxtPath: src.scrapedTxtPath || '',
            chapUrl: src.chapUrl || '',
            project: itemProject,
            contentStatus: 'ready',
            status: 'queued_render',
            progress: 0,
            outputPath: '',
            error: '',
            clonedFrom: src.itemId,
          });
        }
        if (toAdd.length === 0) continue;
        if (!useSource) fallbackCount++;
        newItems.push(...toAdd);
        newReels.push({
          url: reelUrl,
          status: 'downloaded',
          scrapeStatus: src.scrapedJsonPath ? 'done' : 'skipped',
          ttcStatus: src.chapUrl ? 'done' : undefined,
          chap1Url: src.chapUrl || '',
          sourceUrl: primarySrc,
          sourceOrigin: src.sourceOrigin || '',
          meta: {
            id: reelId,
            videoPath: inputVideo,
            cleanCaption: cleanCap,
            rawCaption: rawCap,
            sourceUrls: Array.isArray(src.sourceUrls) ? [...src.sourceUrls] : [],
          },
          scraped: src.scrapedTitle ? {
            title: src.scrapedTitle,
            chapterCount: src.chapterCount || 0,
            totalChars: 0,
            jsonPath: src.scrapedJsonPath || '',
            txtPath: src.scrapedTxtPath || '',
          } : undefined,
        });
      }

      if (newItems.length === 0) {
        return sendJson(res, 400, { error: `Toàn bộ ${skippedExistingCount} biến thể đều đã có sẵn — bỏ tích "Bỏ qua Preset đã có" nếu vẫn muốn render đè thêm bản mới.` });
      }

      const cloneJob = {
        id: jobId,
        createdAt: ts.toISOString(),
        status: 'pending',
        skipDownloadAndScrape: true,
        outputDir: settings.defaultOutputDir || OUTPUTS_DIR,
        concurrency: Math.max(1, Math.min(8, Number(body.concurrency || settings.concurrency || 2))),
        autoScrape: false,
        autoCommentLink: false,
        autoPublishTtc: false,
        pauseForReview: false,
        maxChapters: 20,
        targetProject: explicitProj,
        presetIds: chosenPresets.map((x) => x.id),
        reels: newReels,
        items: newItems,
      };

      const jobs = loadJobs();
      jobs.unshift(cloneJob);
      saveJobs(jobs, cloneJob);
      pushLog(`🎨 [Nhân bản hàng loạt] Tạo job ${jobId}: ${newReels.length} video gốc → ${newItems.length} biến thể mới${skippedExistingCount ? ` (bỏ qua ${skippedExistingCount} đã có)` : ''}${fallbackCount ? ` · ${fallbackCount} lấy từ file đã xuất` : ''}!`, 'info', jobId);
      runPipelineJob(jobId).catch((err) => {
        activeJobs.delete(jobId);
        pushLog(`❌ Lỗi nhân bản hàng loạt ${jobId}: ${err?.message || err}`, 'error', jobId);
      });
      return sendJson(res, 200, {
        ok: true,
        job: cloneJob,
        count: newItems.length,
        uniqueReelsCount: newReels.length,
        skippedExistingCount,
        skippedMissingVideo,
      });
    }

    const patchItemMatch = p.match(/^\/api\/jobs\/([^/]+)\/items\/([^/]+)$/);
    if (req.method === 'PATCH' && patchItemMatch) {
      const jobId = decodeURIComponent(patchItemMatch[1]);
      const itemId = decodeURIComponent(patchItemMatch[2]);
      const body = await readJsonBody(req);
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job) return sendJson(res, 404, { error: 'Không tìm thấy job.' });
      const item = job.items.find((it) => it.itemId === itemId);
      if (!item) return sendJson(res, 404, { error: 'Không tìm thấy dòng.' });
      for (const field of ['id', 'page', 'chapUrl', 'cleanCaption']) {
        if (body[field] !== undefined) item[field] = String(body[field]);
      }
      saveJobs(jobs, job);
      return sendJson(res, 200, item);
    }

    const exportMatch = p.match(/^\/api\/jobs\/([^/]+)\/export$/);
    if (req.method === 'POST' && exportMatch) {
      const jobId = decodeURIComponent(exportMatch[1]);
      const body = await readJsonBody(req);
      const format = body.format === 'csv' ? 'csv' : 'xlsx';
      const settings = loadSettings();
      const fbPosterFormat = body.fbPosterFormat !== undefined ? Boolean(body.fbPosterFormat) : settings.fbPosterFormat;
      const jobs = loadJobs();
      const job = jobs.find((j) => j.id === jobId);
      if (!job) return sendJson(res, 404, { error: 'Không tìm thấy job.' });
      const doneItems = job.items.filter((it) => it.status === 'done');
      if (doneItems.length === 0) return sendJson(res, 400, { error: 'Job này chưa có video hoàn thành nào để xuất.' });
      const outDir = job.jobOutDir || path.join(job.outputDir || OUTPUTS_DIR, jobId);
      const outPath = path.join(outDir, `${jobId}.${format}`);
      if (format === 'xlsx') await exportExcel({ items: doneItems, outputPath: outPath, fbPosterFormat });
      else exportCsv({ items: doneItems, outputPath: outPath, fbPosterFormat });
      return sendJson(res, 200, { ok: true, path: outPath, downloadUrl: `/api/file?path=${encodeURIComponent(outPath)}&dl=1` });
    }

    // Unified Kho Content Hub APIs
    if (req.method === 'GET' && p === '/api/contents') {
      const settings = loadSettings();
      const storageDir = settings.defaultOutputDir || OUTPUTS_DIR;
      const items = await buildAllContents();
      return sendJson(res, 200, {
        items,
        projects: loadProjects(),
        storageDir,
        diskFreeGb: getDiskFreeGb(storageDir),
      });
    }

    // Recover deleted projects from outputs/job-* — STRICTLY only videos that passed ALL 3 steps:
    // (1) valid rendered .mp4 (> 50 KB), (2) scraped/<reelId>.json with content, (3) valid Link Chap 1 in job-*.csv
    if (req.method === 'POST' && p === '/api/contents/rescan-outputs') {
      const settings = loadSettings();
      const rootDir = settings.defaultOutputDir || OUTPUTS_DIR;
      if (!fs.existsSync(rootDir)) {
        return sendJson(res, 404, { error: `Không tìm thấy thư mục lưu: ${rootDir}` });
      }
      const parseCsvText = (text) => {
        const rows = []; let row = []; let field = ''; let inQ = false;
        const clean = String(text || '').replace(/^\uFEFF/, '');
        for (let i = 0; i < clean.length; i++) {
          const ch = clean[i];
          if (inQ) {
            if (ch === '"') {
              if (clean[i + 1] === '"') { field += '"'; i++; }
              else inQ = false;
            } else field += ch;
          } else {
            if (ch === '"') inQ = true;
            else if (ch === ',') { row.push(field); field = ''; }
            else if (ch === '\r') { if (clean[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; }
            else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
            else field += ch;
          }
        }
        if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
        return rows;
      };

      const jobs = loadJobs();
      const manual = loadManualContents();
      const normPathKey = (fp) => String(fp || '').replace(/\//g, '\\').toLowerCase().trim();
      const existingPaths = new Set();
      for (const j of jobs) {
        for (const it of (j.items || [])) {
          if (it.outputPath) existingPaths.add(normPathKey(it.outputPath));
        }
      }
      for (const m of manual) {
        if (m.outputPath) existingPaths.add(normPathKey(m.outputPath));
      }

      const dirents = fs.readdirSync(rootDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^job-/i.test(d.name))
        .sort((a, b) => a.name.localeCompare(b.name));

      let scannedFolders = 0;
      let addedJobs = 0;
      let addedItems = 0;
      let skippedExisting = 0;
      let skippedIncomplete = 0;

      for (const d of dirents) {
        scannedFolders++;
        const folderPath = path.join(rootDir, d.name);
        const mp4Files = fs.readdirSync(folderPath).filter((f) => f.toLowerCase().endsWith('.mp4'));
        if (mp4Files.length === 0) continue;

        const csvCandidates = [
          path.join(folderPath, `${d.name}.csv`),
          ...fs.readdirSync(folderPath).filter((f) => f.toLowerCase().endsWith('.csv')).map((f) => path.join(folderPath, f)),
        ];
        const csvFile = csvCandidates.find((fp) => fs.existsSync(fp)) || '';
        const csvRows = csvFile ? parseCsvText(fs.readFileSync(csvFile, 'utf8')) : [];
        let hdrIdx = csvRows.findIndex((r) => r.some((c) => /link file/i.test(String(c || ''))));
        if (hdrIdx < 0) hdrIdx = 0;
        const headers = (csvRows[hdrIdx] || []).map((h) => String(h || '').trim().toLowerCase());
        const findCol = (cands, fb) => {
          const i = headers.findIndex((h) => cands.some((c) => h.includes(c)));
          return i >= 0 ? i : fb;
        };
        const colFile = findCol(['link file', 'file'], 2);
        const colConten = findCol(['conten', 'content', 'caption'], 3);
        const colChap = findCol(['chap'], 4);
        const colReel = findCol(['link reels', 'reel'], 5);
        const colSrc = findCol(['link truyện', 'truyện', 'source'], 6);
        const colPreset = findCol(['preset'], 7);

        const dataRows = csvRows.slice(hdrIdx + 1);
        const recoveredItems = [];
        const recoveredReels = [];

        for (const mp4 of mp4Files) {
          const fullMp4 = path.join(folderPath, mp4);
          if (existingPaths.has(normPathKey(fullMp4))) {
            skippedExisting++;
            continue;
          }
          let st;
          try { st = fs.statSync(fullMp4); } catch { skippedIncomplete++; continue; }
          if (!st || st.size < 50 * 1024) { skippedIncomplete++; continue; }

          // Step 2 check: scraped/<reelId>.json must exist with real content
          const mId = mp4.match(/^(\d+)_/);
          const reelId = mId ? mId[1] : path.basename(mp4, '.mp4');
          const scrapedJsonPath = path.join(folderPath, 'scraped', `${reelId}.json`);
          const scrapedTxtPath = path.join(folderPath, 'scraped', `${reelId}.txt`);
          if (!fs.existsSync(scrapedJsonPath)) {
            skippedIncomplete++;
            continue;
          }
          let sc = null;
          try {
            sc = JSON.parse(fs.readFileSync(scrapedJsonPath, 'utf8').replace(/^\uFEFF/, ''));
          } catch { skippedIncomplete++; continue; }
          const chCount = Number(sc?.chapterCount || sc?.chapters?.length || 0);
          const totalChars = Number(sc?.totalChars || 0);
          if (chCount < 1 || totalChars < 200) {
            skippedIncomplete++;
            continue;
          }

          // Step 3 check: CSV row with valid Link Chap 1
          const row = dataRows.find((r) => path.basename(String(r[colFile] || '').replace(/\//g, '\\')).toLowerCase() === mp4.toLowerCase());
          const chapUrl = row ? String(row[colChap] || '').trim() : '';
          if (!/^https?:\/\//i.test(chapUrl)) {
            skippedIncomplete++;
            continue;
          }

          const cleanCaption = row ? String(row[colConten] || '').replace(/\r\n/g, '\n').trim() : '';
          const reelUrl = row ? String(row[colReel] || '').trim() : (mId ? `https://www.facebook.com/reel/${mId[1]}` : '');
          const srcRaw = row ? String(row[colSrc] || '').trim() : String(sc?.sourceUrl || '').trim();
          const sourceUrls = srcRaw ? srcRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
          const presetName = (row && String(row[colPreset] || '').trim()) || 'Đã khôi phục';
          const itemId = `rec_${d.name}_${crypto.createHash('md5').update(mp4).digest('hex').slice(0, 6)}`;

          recoveredReels.push({
            url: reelUrl || `local://${mp4}`,
            id: reelId,
            title: sc?.title || reelId,
            status: 'downloaded',
            sourceUrl: sourceUrls[0] || sc?.sourceUrl || '',
            sourceUrls,
            rawCaption: cleanCaption,
            cleanCaption,
            scrapeStatus: 'done',
            scrapeError: '',
            scraped: {
              title: sc?.title || reelId,
              chapterCount: chCount,
              totalChars,
              jsonPath: scrapedJsonPath,
              txtPath: fs.existsSync(scrapedTxtPath) ? scrapedTxtPath : '',
            },
            ttcStatus: 'done',
            ttcError: '',
            chap1Url: chapUrl,
          });
          recoveredItems.push({
            itemId,
            reelUrl: reelUrl || `local://${mp4}`,
            presetName,
            outputPath: fullMp4,
            sourceVideoPath: '',
            rawCaption: cleanCaption,
            cleanCaption,
            sourceUrls,
            chapUrl,
            scrapedTitle: sc?.title || reelId,
            chapterCount: chCount,
            scrapedJsonPath,
            scrapedTxtPath: fs.existsSync(scrapedTxtPath) ? scrapedTxtPath : '',
            status: 'done',
            contentStatus: 'ready',
            project: '',
          });
          existingPaths.add(normPathKey(fullMp4));
          addedItems++;
        }

        if (recoveredItems.length > 0) {
          let existingJob = jobs.find((j) => j.id === d.name);
          if (existingJob) {
            existingJob.reels = [...(existingJob.reels || []), ...recoveredReels];
            existingJob.items = [...(existingJob.items || []), ...recoveredItems];
          } else {
            let folderMtime = new Date().toISOString();
            try { folderMtime = fs.statSync(folderPath).mtime.toISOString(); } catch {}
            jobs.push({
              id: d.name,
              createdAt: folderMtime,
              status: 'done',
              recovered: true,
              autoScrape: true,
              autoPublishTtc: true,
              outputDir: folderPath,
              reels: recoveredReels,
              items: recoveredItems,
            });
            addedJobs++;
          }
        }
      }

      if (addedItems > 0) {
        jobs.sort((a, b) => (Date.parse(b.createdAt || 0) || 0) - (Date.parse(a.createdAt || 0) || 0));
        saveJobs(jobs);
        pushLog(`🔎 Đã khôi phục ${addedItems} video đủ 3 bước từ ${addedJobs} lô trong ${rootDir} (bỏ qua ${skippedIncomplete} thiếu bước, ${skippedExisting} đã có).`, 'success', 'RESCAN');
      }
      return sendJson(res, 200, {
        ok: true,
        rootDir,
        scannedFolders,
        addedJobs,
        addedItems,
        skippedExisting,
        skippedIncomplete,
      });
    }

    if (req.method === 'POST' && p === '/api/contents') {
      const body = await readJsonBody(req);
      const item = {
        itemId: `man_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        title: String(body.title || 'Content mới').trim(),
        presetName: String(body.presetName || 'Thủ công').trim(),
        project: String(body.project || '').trim(),
        cleanCaption: String(body.cleanCaption || ''),
        chapUrl: String(body.chapUrl || '').trim(),
        sourceUrls: body.sourceUrl ? [String(body.sourceUrl).trim()] : [],
        outputPath: String(body.outputPath || '').trim(),
        reelUrl: String(body.reelUrl || '').trim(),
        page: String(body.page || '').trim(),
        status: body.outputPath ? 'done' : 'pending',
        contentStatus: body.outputPath ? 'ready' : 'no_video',
        createdAt: new Date().toISOString(),
      };
      const manual = loadManualContents();
      manual.unshift(item);
      saveJson(MANUAL_FILE, manual);
      return sendJson(res, 200, await enrichContentItem(item, 'Thủ công', item.createdAt));
    }

    if (req.method === 'POST' && p === '/api/contents/export') {
      const body = await readJsonBody(req);
      const format = body.format === 'csv' ? 'csv' : 'xlsx';
      const ids = Array.isArray(body.itemIds) && body.itemIds.length > 0 ? new Set(body.itemIds) : null;
      const all = await buildAllContents();
      const picked = ids ? all.filter((it) => ids.has(it.itemId)) : all;
      if (picked.length === 0) return sendJson(res, 400, { error: 'Chưa có content nào để xuất.' });
      const settings = loadSettings();
      const baseDir = settings.defaultOutputDir || OUTPUTS_DIR;
      fs.mkdirSync(baseDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.T-]/g, '').slice(0, 14);
      const outPath = path.join(baseDir, `kho_content_${ts}.${format}`);
      if (format === 'xlsx') await exportExcel({ items: picked, outputPath: outPath, fbPosterFormat: settings.fbPosterFormat });
      else exportCsv({ items: picked, outputPath: outPath, fbPosterFormat: settings.fbPosterFormat });
      return sendJson(res, 200, { ok: true, count: picked.length, path: outPath, downloadUrl: `/api/file?path=${encodeURIComponent(outPath)}&dl=1` });
    }

    if (req.method === 'POST' && p === '/api/contents/export-bundle') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.itemIds) && body.itemIds.length > 0 ? new Set(body.itemIds) : null;
      const all = await buildAllContents();
      const picked = ids ? all.filter((it) => ids.has(it.itemId)) : all;
      if (picked.length === 0) return sendJson(res, 400, { error: 'Chưa có content nào để đóng gói.' });
      const settings = loadSettings();
      const baseDir = settings.defaultOutputDir || OUTPUTS_DIR;
      const ts = new Date().toISOString().replace(/[:.T-]/g, '').slice(0, 14);
      const bundleDir = path.join(baseDir, `goi_content_${ts}`);
      fs.mkdirSync(bundleDir, { recursive: true });
      const mapped = [];
      let copied = 0;
      for (let i = 0; i < picked.length; i++) {
        const it = picked[i];
        let destVid = '';
        if (it.outputPath && fs.existsSync(it.outputPath)) {
          const fn = `${String(i + 1).padStart(3, '0')}_${safeFileName(it.title || 'video')}${path.extname(it.outputPath) || '.mp4'}`;
          destVid = path.join(bundleDir, fn);
          try { fs.copyFileSync(it.outputPath, destVid); copied++; } catch { destVid = it.outputPath; }
        }
        mapped.push({ ...it, outputPath: destVid || it.outputPath });
      }
      const xlsxPath = path.join(bundleDir, `danh_sach_${ts}.xlsx`);
      const csvPath = path.join(bundleDir, `danh_sach_${ts}.csv`);
      await exportExcel({ items: mapped, outputPath: xlsxPath, fbPosterFormat: settings.fbPosterFormat });
      exportCsv({ items: mapped, outputPath: csvPath, fbPosterFormat: settings.fbPosterFormat });
      openFolderOnTop(bundleDir);
      return sendJson(res, 200, { ok: true, count: picked.length, copied, bundleDir });
    }

    if (req.method === 'POST' && p === '/api/contents/bulk-delete') {
      const body = await readJsonBody(req);
      const idSet = new Set((Array.isArray(body.itemIds) ? body.itemIds : []).map((x) => String(x || '').trim()).filter(Boolean));
      if (idSet.size === 0) return sendJson(res, 400, { error: 'Chưa chọn mục nào để xóa.' });

      let deletedCount = 0;
      const manual = loadManualContents();
      const keptManual = manual.filter((m) => {
        if (idSet.has(String(m.itemId))) { deletedCount++; return false; }
        return true;
      });
      if (keptManual.length !== manual.length) {
        saveJson(MANUAL_FILE, keptManual);
      }

      const jobs = loadJobs();
      let jobsChanged = false;
      for (const j of jobs) {
        if (!Array.isArray(j.items)) continue;
        const before = j.items.length;
        j.items = j.items.filter((it) => {
          if (idSet.has(String(it.itemId))) { deletedCount++; return false; }
          return true;
        });
        if (j.items.length !== before) jobsChanged = true;
      }
      if (jobsChanged) {
        saveJobs(jobs);
        broadcast('jobs_sync', { jobs });
      }
      return sendJson(res, 200, { ok: true, deletedCount });
    }

    const contentMatch = p.match(/^\/api\/contents\/([^/]+)$/);
    if (req.method === 'PATCH' && contentMatch) {
      const itemId = decodeURIComponent(contentMatch[1]);
      const body = await readJsonBody(req);
      const hit = findAndUpdateItem(itemId, (item) => {
        for (const f of ['title', 'cleanCaption', 'chapUrl', 'page', 'project', 'outputPath', 'reelUrl', 'presetName']) {
          if (body[f] !== undefined) item[f] = String(body[f]);
        }
        if (body.contentStatus && ['ready', 'queued', 'used', 'archived', 'no_video'].includes(body.contentStatus)) {
          item.contentStatus = body.contentStatus;
        }
        return item;
      });
      if (!hit) return sendJson(res, 404, { error: 'Không tìm thấy content.' });
      return sendJson(res, 200, { ok: true, item: hit.result });
    }
    if (req.method === 'DELETE' && contentMatch) {
      const itemId = decodeURIComponent(contentMatch[1]);
      const hit = findAndUpdateItem(itemId, (_item, arr, idx) => {
        arr.splice(idx, 1);
        return true;
      });
      if (!hit) return sendJson(res, 404, { error: 'Không tìm thấy content.' });
      return sendJson(res, 200, { ok: true });
    }

    // Projects CRUD
    if (req.method === 'GET' && p === '/api/projects') return sendJson(res, 200, loadProjects());
    if (req.method === 'POST' && p === '/api/projects') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 40);
      if (!name) return sendJson(res, 400, { error: 'Tên dự án không được trống.' });
      const list = loadProjects();
      if (!list.includes(name)) {
        list.push(name);
        saveJson(PROJECTS_FILE, list);
      }
      return sendJson(res, 200, list);
    }
    const delProj = p.match(/^\/api\/projects\/([^/]+)$/);
    if (req.method === 'DELETE' && delProj) {
      const name = decodeURIComponent(delProj[1]);
      const next = loadProjects().filter((x) => x !== name);
      saveJson(PROJECTS_FILE, next);
      return sendJson(res, 200, next);
    }

    // Cached video thumbnail extractor (for Kho Content cards)
    if (req.method === 'GET' && p === '/api/video-thumb') {
      const filePath = url.searchParams.get('path') || '';
      if (!isAllowedMediaPath(filePath)) return sendJson(res, 404, { error: 'Video not found' });
      const stat = fs.statSync(filePath);
      const hash = crypto.createHash('md5').update(`${filePath}|${stat.mtimeMs}`).digest('hex');
      const thumbPath = path.join(THUMBS_DIR, `${hash}.jpg`);
      if (!fs.existsSync(thumbPath)) {
        const ff = resolveBinary('ffmpeg');
        if (ff) {
          await new Promise((resolve) => {
            const c = spawn(ff, ['-y', '-ss', '0.5', '-i', filePath, '-frames:v', '1', '-vf', 'scale=260:-1', '-q:v', '4', thumbPath], { windowsHide: true });
            c.on('close', resolve);
            c.on('error', resolve);
          });
        }
      }
      if (!fs.existsSync(thumbPath)) return sendJson(res, 404, { error: 'Thumb failed' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(thumbPath).pipe(res);
    }

    // Upload picked file (image / video / lut / cookies) directly from browser's native file picker!
    if (req.method === 'POST' && p === '/api/upload-asset') {
      const kind = String(url.searchParams.get('kind') || 'file').replace(/[^a-z0-9_-]/gi, '');
      const rawName = String(url.searchParams.get('name') || 'file.bin');
      const ext = path.extname(rawName).toLowerCase();
      const allowed = ['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.mkv', '.cube', '.txt', '.ttf', '.otf'];
      if (!allowed.includes(ext)) {
        return sendJson(res, 400, { error: `Định dạng file không hỗ trợ: "${ext}"` });
      }
      const base = safeFileName(path.basename(rawName, ext));
      const destName = `${kind}_${Date.now()}_${base}${ext}`;
      const destPath = path.join(ASSETS_DIR, destName);
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(destPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
      return sendJson(res, 200, { ok: true, path: destPath, name: path.basename(rawName) });
    }

    // Native Windows pickers
    if (req.method === 'POST' && p === '/api/pick-folder') {
      const body = await readJsonBody(req).catch(() => ({}));
      const picked = await pickDialogWin('folder', 'All Files|*.*', body.initialDir || loadSettings().defaultOutputDir || OUTPUTS_DIR);
      return sendJson(res, 200, { path: picked });
    }
    if (req.method === 'POST' && p === '/api/pick-file') {
      const body = await readJsonBody(req);
      const kind = body.kind || 'all';
      const filter = kind === 'video'
        ? 'Video MP4 (*.mp4;*.mov;*.mkv)|*.mp4;*.mov;*.mkv|All Files|*.*'
        : kind === 'image'
          ? 'Ảnh (*.png;*.jpg;*.jpeg;*.webp)|*.png;*.jpg;*.jpeg;*.webp|All Files|*.*'
          : kind === 'cookies'
          ? 'Cookies (*.txt)|*.txt|All Files|*.*'
          : kind === 'lut'
            ? 'LUT Cube (*.cube)|*.cube|All Files|*.*'
            : 'All Files|*.*';
      const picked = await pickDialogWin('file', filter);
      return sendJson(res, 200, { path: picked });
    }
    if (req.method === 'POST' && p === '/api/open-folder') {
      const body = await readJsonBody(req);
      const target = body.path && fs.existsSync(body.path) ? body.path : __dirname;
      openFolderOnTop(target);
      return sendJson(res, 200, { ok: true });
    }

    // Open URL in our built-in native WebView2 mini browser popup (single-instance, always on top, toolbar + Sao chép link!)
    if (req.method === 'POST' && p === '/api/open-browser') {
      const body = await readJsonBody(req);
      const targetUrl = unwrapRedirectUrl(String(body.url || '').trim());
      if (!/^https?:\/\//i.test(targetUrl)) {
        return sendJson(res, 400, { error: 'Link không hợp lệ (chỉ hỗ trợ http/https).' });
      }
      const miniExe = path.join(__dirname, 'tools', 'minibrowser', 'ReelMiniBrowser.exe');
      const profDir = path.join(__dirname, 'webview-profile');
      fs.mkdirSync(profDir, { recursive: true });
      if (fs.existsSync(miniExe)) {
        const child = spawn(miniExe, [targetUrl, profDir], { detached: true, stdio: 'ignore' });
        const launchedPid = child.pid || 0;
        child.unref();
        focusWindowAsync(launchedPid, 'ReelMiniBrowser', '');
        return sendJson(res, 200, { ok: true, pid: launchedPid, browser: 'ReelMiniBrowser.exe' });
      }
      // Fallback: Chrome/Edge --app
      const candidates = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ];
      const browserExe = candidates.find((c) => fs.existsSync(c));
      if (!browserExe) {
        return sendJson(res, 500, { error: 'Không tìm thấy trình duyệt nội bộ hoặc Chrome/Edge.' });
      }
      const child = spawn(browserExe, [
        `--user-data-dir=${path.join(__dirname, 'browser-profile')}`,
        '--new-window',
        `--app=${targetUrl}`,
        '--window-size=1040,760',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
      ], { detached: true, stdio: 'ignore' });
      const launchedPid = child.pid || 0;
      child.unref();
      focusWindowAsync(launchedPid, browserExe.toLowerCase().includes('msedge') ? 'msedge' : 'chrome', '');
      return sendJson(res, 200, { ok: true, pid: launchedPid, browser: path.basename(browserExe) });
    }

    // Serve font file (.ttf/.otf) for exact @font-face live Canvas preview!
    if (req.method === 'GET' && p === '/api/font-file') {
      const filePath = url.searchParams.get('path') || '';
      const ext = path.extname(filePath).toLowerCase();
      if (!filePath || !['.ttf', '.otf'].includes(ext) || !fs.existsSync(filePath)) {
        return sendJson(res, 404, { error: 'Font not found' });
      }
      const resolved = path.resolve(filePath).toLowerCase();
      const allowed = [FONTS_DIR, ASSETS_DIR, 'C:\\Windows\\Fonts'].map((r) => path.resolve(r).toLowerCase());
      if (!allowed.some((r) => resolved.startsWith(r))) {
        return sendJson(res, 403, { error: 'Forbidden font path' });
      }
      res.writeHead(200, { 'Content-Type': ext === '.otf' ? 'font/otf' : 'font/ttf' });
      return fs.createReadStream(filePath).pipe(res);
    }

    // Lightweight image thumbnail preview for picked overlay PNG/JPG/WEBP
    if (req.method === 'GET' && p === '/api/thumb') {
      const filePath = url.searchParams.get('path') || '';
      const ext = path.extname(filePath).toLowerCase();
      if (!filePath || !['.png', '.jpg', '.jpeg', '.webp'].includes(ext) || !fs.existsSync(filePath)) {
        return sendJson(res, 404, { error: 'Not found' });
      }
      const mime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    // Stream video or download exported Excel/CSV (restricted safely!)
    if (req.method === 'GET' && p === '/api/file') {
      const filePath = url.searchParams.get('path') || '';
      if (!isAllowedMediaPath(filePath)) {
        return sendJson(res, 403, { error: 'Không được phép truy cập đường dẫn này.' });
      }
      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = ext === '.mp4' ? 'video/mp4'
        : ext === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : ext === '.csv' ? 'text/csv; charset=utf-8'
            : ext === '.png' ? 'image/png'
              : 'application/octet-stream';
      const headers = { 'Content-Type': mime };
      if (url.searchParams.get('dl') === '1') {
        headers['Content-Disposition'] = `attachment; filename="${path.basename(filePath)}"`;
      }
      const range = req.headers.range;
      if (range && ext === '.mp4') {
        const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
        const start = parseInt(startStr, 10) || 0;
        const end = endStr ? parseInt(endStr, 10) : stat.size - 1;
        res.writeHead(206, {
          ...headers,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...headers, 'Content-Length': stat.size });
      return fs.createReadStream(filePath).pipe(res);
    }

    sendJson(res, 404, { error: 'API not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// Recover any stale "running" jobs left behind after a server restart/update
try {
  const bootJobs = loadJobs();
  let fixedStale = 0;
  for (const bj of bootJobs) {
    if (bj && bj.status === 'running') {
      bj.status = 'cancelled';
      bj.finishedAt = bj.finishedAt || new Date().toISOString();
      for (const it of (bj.items || [])) {
        if (it.status === 'rendering' || it.status === 'queued_render' || it.status === 'pending') {
          it.status = 'cancelled';
        }
      }
      fixedStale++;
    }
  }
  // Dọn các link chết còn sót lại trong job cũ (chỉ những dòng chưa có video, truyện hay link nào).
  let swept = 0;
  for (const bj of bootJobs) {
    let n = 0;
    for (const r of (bj.reels || [])) {
      if (r.status !== 'error' || !isVideoGone(r.error)) continue;
      if (r.meta?.videoPath || r.sourceUrl || r.chap1Url || r.scraped) continue;
      dropDeadReel(bj, r);
      n++;
    }
    if (n > 0 && bj.status === 'partial' && bj.items.length > 0 && bj.items.every((it) => it.status === 'done')) bj.status = 'done';
    swept += n;
  }
  if (swept > 0) console.log(`[Reel Studio] Đã tự bỏ ${swept} link không tải được khỏi các job cũ.`);
  if (fixedStale > 0 || swept > 0) {
    saveJobs(bootJobs);
    console.log(`[Reel Studio] Đã tự gỡ trạng thái treo cho ${fixedStale} job cũ.`);
  }
} catch {}

let _bgAutoUpdateRunning = false;
async function runBackgroundAutoUpdate() {
  if (_bgAutoUpdateRunning) return;
  const s = loadSettings();
  if (s.autoUpdate === false) return;
  if (activeJobs.size > 0) return;
  const ttcQ = getTtcQueueStatus();
  const fbQ = getFbStatus().queue;
  if (ttcQ.active || ttcQ.total > 0 || fbQ.active || fbQ.total > 0) return;
  if (listPosterAccounts().some((a) => a.running)) return;

  _bgAutoUpdateRunning = true;
  try {
    const local = loadLocalVersion();
    const { baseUrl, remote } = await fetchRemoteVersion();
    if (compareVersions(remote.version, local.version) <= 0) return;
    // Re-check busy state right before downloading/writing files
    if (activeJobs.size > 0 || listPosterAccounts().some((a) => a.running)) return;

    const filesToUpdate = (Array.isArray(remote.files) ? remote.files : ALLOWED_UPDATE_FILES)
      .filter((f) => ALLOWED_UPDATE_FILES.includes(f));
    if (filesToUpdate.length === 0) return;

    const tmpDir = path.join(__dirname, 'backup', `.autotmp_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      for (const rel of filesToUpdate) {
        const resFile = await fetch(`${baseUrl}/${rel}?t=${Date.now()}`, { cache: 'no-store' });
        if (!resFile.ok) return;
        const content = await resFile.text();
        if (content.length < 100) return;
        const tmpPath = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
        fs.writeFileSync(tmpPath, content, 'utf8');
        if (rel.endsWith('.mjs')) await checkJsSyntax(tmpPath);
      }
      // One more safety check right before replacing live files
      if (activeJobs.size > 0 || listPosterAccounts().some((a) => a.running)) return;

      const backupDir = path.join(__dirname, 'backup', `v${local.version}_${Date.now()}`);
      fs.mkdirSync(backupDir, { recursive: true });
      for (const rel of [...filesToUpdate, 'version.json']) {
        const oldPath = rel === 'version.json' ? VERSION_FILE : resolveUpdateTarget(rel);
        if (fs.existsSync(oldPath)) {
          const bakPath = path.join(backupDir, rel);
          fs.mkdirSync(path.dirname(bakPath), { recursive: true });
          fs.copyFileSync(oldPath, bakPath);
        }
      }
      const updatedFiles = [];
      for (const rel of filesToUpdate) {
        const tmpPath = path.join(tmpDir, rel);
        const dstPath = resolveUpdateTarget(rel);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.copyFileSync(tmpPath, dstPath);
        updatedFiles.push(rel);
      }
      fs.writeFileSync(VERSION_FILE, JSON.stringify({
        version: remote.version,
        note: remote.note || '',
        files: updatedFiles,
      }, null, 2), 'utf8');

      const payload = {
        ok: true,
        auto: true,
        fromVersion: local.version,
        toVersion: remote.version,
        note: remote.note || '',
        updatedCount: updatedFiles.length,
        restartRequired: true,
      };
      console.log(`[AUTO-UPDATE] Đã tự cập nhật từ v${local.version} -> v${remote.version} (${updatedFiles.length} file) — đang tự khởi động lại server.`);
      pushLog(`🚀 Đã TỰ ĐỘNG cập nhật từ v${local.version} lên v${remote.version} (${updatedFiles.length} file) — đang tự khởi động lại server!`, 'success', 'UPDATE');
      broadcast('auto_updated', { ...payload, autoRestarting: true });
      setTimeout(() => {
        try { server.close(() => {}); } catch {}
        try {
          if (process.platform === 'win32') {
            const exeEsc = process.execPath.replace(/'/g, "''");
            const dirEsc = __dirname.replace(/'/g, "''");
            const child = spawn(
              'powershell.exe',
              ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Sleep -Milliseconds 1000; Start-Process -FilePath '${exeEsc}' -ArgumentList 'server.mjs' -WorkingDirectory '${dirEsc}' -WindowStyle Hidden`],
              { detached: true, stdio: 'ignore', windowsHide: true }
            );
            child.unref();
          } else {
            const child = spawn(process.execPath, ['server.mjs'], {
              cwd: __dirname,
              detached: true,
              stdio: 'ignore',
            });
            child.unref();
          }
        } catch {}
        process.exit(0);
      }, 900).unref();
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  } catch (err) {
    console.warn('[AUTO-UPDATE] Bỏ qua lượt này:', err?.message || err);
  } finally {
    _bgAutoUpdateRunning = false;
  }
}

// Global crash guards so a single stray Playwright/network rejection never kills the hidden Node server (prevents ERR_CONNECTION_REFUSED!)
const SERVER_ERR_LOG = path.join(__dirname, 'server_error.log');
function logServerFatal(kind, err) {
  try {
    const line = `[${new Date().toISOString()}] ${kind}: ${err?.stack || err?.message || String(err)}\n`;
    fs.appendFileSync(SERVER_ERR_LOG, line, 'utf8');
  } catch {}
  try { console.error(`[${kind}]`, err?.message || err); } catch {}
}
process.on('unhandledRejection', (reason) => logServerFatal('UNHANDLED_REJECTION', reason));
process.on('uncaughtException', (err) => logServerFatal('UNCAUGHT_EXCEPTION', err));

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    // Reel Studio đã chạy sẵn: bản này thoát và không ghi gì vào dữ liệu job.
    console.log(`[Reel Studio] Cổng ${PORT} đang được dùng — tool đã chạy sẵn, bỏ qua lần mở này.`);
    process.exit(0);
  }
  logServerFatal('SERVER_ERROR', err);
});

server.listen(PORT, '127.0.0.1', () => {
  jobStore.writable = true;
  runJobTick();
  console.log(`\n================================================`);
  console.log(`  Reel Studio đang chạy tại:`);
  console.log(`  http://127.0.0.1:${PORT}`);
  console.log(`  (Giữ cửa sổ này mở trong lúc dùng tool)`);
  console.log(`================================================\n`);
  // Check for updates automatically 12s after startup, then every 30 minutes when idle
  setTimeout(runBackgroundAutoUpdate, 12000).unref();
  setInterval(runBackgroundAutoUpdate, 30 * 60 * 1000).unref();
});
