import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

export const DEFAULT_CAPTION_CTA = '';

const FB_STATS_UNIT = '(?:views?|reactions?|likes?|shares?|comments?|lượt xem|cảm xúc|lượt thích|lượt chia sẻ|bình luận)';
const FB_STATS_PREFIX = `\\d[\\d.,]*\\s*[KMBN]?\\s*${FB_STATS_UNIT}(?:\\s*[·•|]\\s*\\d[\\d.,]*\\s*[KMBN]?\\s*${FB_STATS_UNIT})*`;
const FB_STATS_LINE_RE = new RegExp(`^\\s*(?:${FB_STATS_PREFIX}(?:\\s*\\|\\s*[^|\\n]{1,140})?|[^|\\n]{1,80}\\s+(?:on Reels|trên Reels)|Facebook|Instagram|Watch)\\s*$`, 'i');
const FB_STATS_SUFFIX_RE = new RegExp(`\\s*${FB_STATS_PREFIX}\\s*\\|\\s*[^|\\n]{1,140}?\\s*(?:on Reels|trên Reels)\\s*$`, 'i');

export function formatCaptionWithCta(caption, _chapUrl = '') {
  let s = String(caption ?? '').replace(/\r\n/g, '\n');
  // 1. Remove any previously auto-prepended CTA + Chap link header (even if original caption continues on the same line!)
  const ctaPrefixRe = /^\s*📖\s*Don[’']t\s+miss\s+the\s+next\s+part\s+of\s+the\s+story\s*:\s*Click\s+the\s+PINNED\s+LINK\s+to\s+read\s+the\s+full\s+story\s*👇(?:\s+(?:https?:\/\/|www\.)[^\s"'<>)]+)?[ \t]*\n?/i;
  while (ctaPrefixRe.test(s)) {
    s = s.replace(ctaPrefixRe, '');
  }
  // 2. Strip ALL URLs (http/https, www., and bare domain/path links like example.com/abc)
  s = s.replace(/https?:\/\/[^\s"'<>)]+/gi, '');
  s = s.replace(/\bwww\.[^\s"'<>)]+/gi, '');
  s = s.replace(/\b(?:l\.facebook\.com|fb\.watch|bit\.ly|tinyurl\.com|t\.co)\/[^\s"'<>)]+/gi, '');
  s = s.replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s"'<>)]+/gi, (m) => (
    /\.(com|net|org|live|site|biz|info|io|vn|xyz|me|co|link|app|shop|online|blog|club|tv|top|pro|cc|ly|gg|us|uk)\//i.test(m) ? '' : m
  ));
  // 3. Remove Facebook yt-dlp fallback stats <title> lines (e.g. "284K views · 9.9K reactions | Page Name on Reels")
  s = s
    .split('\n')
    .filter((line) => !FB_STATS_LINE_RE.test(line))
    .map((line) => line.replace(FB_STATS_SUFFIX_RE, ''))
    .join('\n');
  // 4. Clean orphaned spaces/blank lines without adding any character when empty
  s = s
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s;
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export async function exportExcel({ items, outputPath, fbPosterFormat = true }) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Trang tính1');

  const headers = ['ID', 'Page', 'Link File', 'Conten', 'Chap', 'Link Reels gốc', 'Link truyện gốc', 'Preset'];
  if (fbPosterFormat) {
    ws.addRow(['REEL STUDIO EXPORT', '', '', '', '', '', '', '']);
  }
  const headerRow = ws.addRow(headers);
  headerRow.font = { bold: true };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };

  for (const item of items) {
    ws.addRow([
      item.id || '',
      item.page || '',
      item.outputPath || '',
      formatCaptionWithCta(item.cleanCaption ?? item.rawCaption ?? ''),
      item.chapUrl || '',
      item.reelUrl || '',
      (item.sourceUrls || []).join('\n'),
      item.presetName || '',
    ]);
  }

  ws.columns = [
    { width: 20 },
    { width: 38 },
    { width: 52 },
    { width: 50 },
    { width: 42 },
    { width: 38 },
    { width: 38 },
    { width: 22 },
  ];
  ws.eachRow((row, rowNumber) => {
    const startHeader = fbPosterFormat ? 2 : 1;
    if (rowNumber > startHeader) {
      row.alignment = { vertical: 'top', wrapText: true };
    }
  });

  await wb.xlsx.writeFile(outputPath);
  return outputPath;
}

export function exportCsv({ items, outputPath, fbPosterFormat = true }) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const headers = ['ID', 'Page', 'Link File', 'Conten', 'Chap', 'Link Reels gốc', 'Link truyện gốc', 'Preset'];
  const lines = [];
  if (fbPosterFormat) {
    lines.push(['REEL STUDIO EXPORT', '', '', '', '', '', '', ''].map(csvEscape).join(','));
  }
  lines.push(headers.map(csvEscape).join(','));
  for (const item of items) {
    lines.push([
      item.id || '',
      item.page || '',
      item.outputPath || '',
      formatCaptionWithCta(item.cleanCaption ?? item.rawCaption ?? ''),
      item.chapUrl || '',
      item.reelUrl || '',
      (item.sourceUrls || []).join('\n'),
      item.presetName || '',
    ].map(csvEscape).join(','));
  }
  fs.writeFileSync(outputPath, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return outputPath;
}
