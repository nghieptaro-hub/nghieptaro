import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function searchFileRecursive(root, targetName, maxDepth = 4) {
  if (!root || !fs.existsSync(root) || maxDepth < 0) return null;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isFile() && e.name.toLowerCase() === targetName.toLowerCase()) return full;
    if (e.isDirectory() && maxDepth > 0) {
      const found = searchFileRecursive(full, targetName, maxDepth - 1);
      if (found) return found;
    }
  }
  return null;
}

export function resolveBinary(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  // 0. Bundled portable binaries (tools/bin/) for employee machines
  const bundled = path.join(__dirname, 'tools', 'bin', exe);
  if (fs.existsSync(bundled)) return bundled;
  // 1. PATH
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    const candidate = path.join(d, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  // 2. WinGet Links & Packages
  const localApp = process.env.LOCALAPPDATA || '';
  const wingetLink = path.join(localApp, 'Microsoft', 'WinGet', 'Links', exe);
  if (fs.existsSync(wingetLink)) return wingetLink;
  const wingetPkgs = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
  const fromPkgs = searchFileRecursive(wingetPkgs, exe, 5);
  if (fromPkgs) return fromPkgs;
  return null;
}

export function unwrapRedirectUrl(rawUrl) {
  let cur = String(rawUrl || '').trim().replace(/&amp;/gi, '&').replace(/[.,;:!?]+$/, '');
  if (!/^https?:\/\//i.test(cur)) return cur;

  for (let depth = 0; depth < 3; depth++) {
    let u;
    try {
      u = new URL(cur);
    } catch {
      const m = cur.match(/[?&]u=(https?(?::\/\/|%3a%2f%2f)[^&#]+)/i);
      if (m) {
        try { cur = decodeURIComponent(m[1]).replace(/[.,;:!?]+$/, ''); continue; } catch {}
      }
      break;
    }
    const host = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    const isMetaRedirect = (
      (/(^|\.)facebook\.com$/.test(host) && (p.startsWith('/l.php') || p.startsWith('/flx/warn')))
      || host === 'l.instagram.com'
      || host === 'l.threads.net'
      || host === 'l.messenger.com'
    );
    if (isMetaRedirect) {
      const target = u.searchParams.get('u') || '';
      if (target && /^https?:\/\//i.test(target)) {
        cur = target.trim().replace(/[.,;:!?]+$/, '');
        continue;
      }
    }
    // Strip fbclid tracking param if present so scraper & TTC get clean URLs
    if (u.searchParams.has('fbclid')) {
      u.searchParams.delete('fbclid');
      cur = u.href;
    }
    break;
  }
  return cur;
}

export function extractUrls(text) {
  const matches = String(text || '').match(/https?:\/\/[^\s"'<>)]+/gi) || [];
  const cleaned = matches
    .map((u) => unwrapRedirectUrl(u.replace(/[.,;:!?]+$/, '')))
    .filter((u) => /^https?:\/\//i.test(u));
  return [...new Set(cleaned)];
}

const FB_STATS_UNIT = '(?:views?|reactions?|likes?|shares?|comments?|lượt xem|cảm xúc|lượt thích|lượt chia sẻ|bình luận)';
const FB_STATS_PREFIX = `\\d[\\d.,]*\\s*[KMBN]?\\s*${FB_STATS_UNIT}(?:\\s*[·•|]\\s*\\d[\\d.,]*\\s*[KMBN]?\\s*${FB_STATS_UNIT})*`;
const FB_STATS_LINE_RE = new RegExp(`^\\s*(?:${FB_STATS_PREFIX}(?:\\s*\\|\\s*[^|\\n]{1,140})?|[^|\\n]{1,80}\\s+(?:on Reels|trên Reels)|Facebook|Instagram|Watch)\\s*$`, 'i');
const FB_STATS_SUFFIX_RE = new RegExp(`\\s*${FB_STATS_PREFIX}\\s*\\|\\s*[^|\\n]{1,140}?\\s*(?:on Reels|trên Reels)\\s*$`, 'i');

export function cleanCaptionText(raw, stripUrls = true) {
  let s = String(raw || '').replace(/\r\n/g, '\n');
  if (stripUrls) {
    s = s.replace(/https?:\/\/[^\s"'<>)]+/gi, '');
    s = s.replace(/\bwww\.[^\s"'<>)]+/gi, '');
    s = s.replace(/\b(?:l\.facebook\.com|fb\.watch|bit\.ly|tinyurl\.com|t\.co)\/[^\s"'<>)]+/gi, '');
    s = s.replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s"'<>)]+/gi, (m) => (
      /\.(com|net|org|live|site|biz|info|io|vn|xyz|me|co|link|app|shop|online|blog|club|tv|top|pro|cc|ly|gg|us|uk)\//i.test(m) ? '' : m
    ));
  }
  // Remove Facebook yt-dlp fallback stats <title> lines (e.g. "284K views · 9.9K reactions | Page Name on Reels")
  s = s
    .split('\n')
    .filter((line) => !FB_STATS_LINE_RE.test(line))
    .map((line) => line.replace(FB_STATS_SUFFIX_RE, ''))
    .join('\n');
  s = s
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

export function stripVideoMetadata(filePath, ffmpegBin = '') {
  return new Promise((resolve) => {
    const ff = ffmpegBin || resolveBinary('ffmpeg');
    if (!ff || !filePath || !fs.existsSync(filePath)) return resolve({ ok: false, skipped: true });
    const ext = path.extname(filePath) || '.mp4';
    const tmpPath = `${filePath}.clean${ext}`;
    const args = [
      '-y',
      '-i', filePath,
      '-map', '0:v',
      '-map', '0:a?',
      '-map_metadata', '-1',
      '-map_metadata:s:v', '-1',
      '-map_metadata:s:a', '-1',
      '-map_chapters', '-1',
      '-fflags', '+bitexact',
      '-c', 'copy',
      '-movflags', '+faststart',
      tmpPath,
    ];
    const c = spawn(ff, args, { windowsHide: true });
    c.on('error', () => {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      resolve({ ok: false });
    });
    c.on('close', (code) => {
      if (code === 0 && fs.existsSync(tmpPath)) {
        try {
          const stat = fs.statSync(tmpPath);
          if (stat.size > 1024) {
            fs.renameSync(tmpPath, filePath);
            return resolve({ ok: true });
          }
        } catch {}
      }
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      resolve({ ok: false });
    });
  });
}

export function downloadReel({ url, outDir, cookiesPath = '', onLog = () => {}, onChild = () => {} }) {
  return new Promise((resolve, reject) => {
    const ytdlp = resolveBinary('yt-dlp');
    if (!ytdlp) {
      return reject(new Error('Chưa tìm thấy yt-dlp trên máy. Hãy cài đặt yt-dlp (winget install yt-dlp.yt-dlp).'));
    }
    const ffmpegBin = resolveBinary('ffmpeg');
    fs.mkdirSync(outDir, { recursive: true });

    const args = [
      '--no-playlist',
      '--no-warnings',
      '--write-info-json',
      '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b',
      '--merge-output-format', 'mp4',
      '-o', path.join(outDir, '%(id)s.%(ext)s'),
      '--print', 'after_move:filepath',
    ];
    if (ffmpegBin) args.push('--ffmpeg-location', path.dirname(ffmpegBin));
    if (cookiesPath && fs.existsSync(cookiesPath)) args.push('--cookies', cookiesPath);
    args.push(url);

    onLog(`Đang tải Reels: ${url}`);
    const child = spawn(ytdlp, args, { windowsHide: true });
    try { onChild(child); } catch {}
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', async (code) => {
      if (code !== 0) {
        return reject(new Error(`Tải video thất bại (yt-dlp exit ${code}): ${stderr.trim().split('\n').slice(-2).join(' | ')}`));
      }
      const lines = stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const videoPath = lines.reverse().find((l) => fs.existsSync(l) && /\.(mp4|mkv|webm|mov)$/i.test(l));
      if (!videoPath) {
        return reject(new Error('yt-dlp chạy xong nhưng không tìm thấy file video đầu ra.'));
      }

      const infoPath = videoPath.replace(/\.[^.]+$/, '.info.json');
      let info = {};
      if (fs.existsSync(infoPath)) {
        try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch { info = {}; }
      }

      const rawDesc = String(info.description || '').trim();
      const rawTitle = String(info.title || '').trim();
      const rawCaption = rawDesc || (cleanCaptionText(rawTitle, true) ? rawTitle : '');
      const sourceUrls = extractUrls(rawDesc || rawTitle);
      const cleanCaption = cleanCaptionText(rawCaption, true);

      // Immediately strip all container & stream metadata from the downloaded source video (lossless -c copy)
      let metadataStripped = false;
      if (ffmpegBin) {
        const st = await stripVideoMetadata(videoPath, ffmpegBin);
        metadataStripped = Boolean(st.ok);
        if (metadataStripped) {
          onLog(`🛡 Đã xóa sạch Metadata gốc khỏi file tải về: ${path.basename(videoPath)}`);
        } else {
          onLog(`⚠️ Không thể xóa metadata trước khi render (sẽ vẫn xóa sạch ở bước render).`);
        }
      }

      onLog(`✅ Đã tải: ${path.basename(videoPath)} (${Math.round(Number(info.duration || 0))}s, caption ${cleanCaption.length} ký tự)`);
      resolve({
        id: String(info.id || path.basename(videoPath, path.extname(videoPath))),
        videoPath,
        infoPath: fs.existsSync(infoPath) ? infoPath : null,
        title: String(info.title || '').trim(),
        uploader: String(info.uploader || info.channel || info.creator || '').trim(),
        rawCaption,
        cleanCaption,
        sourceUrls,
        metadataStripped,
        duration: Number(info.duration || 0),
        width: Number(info.width || 0),
        height: Number(info.height || 0),
      });
    });
  });
}
