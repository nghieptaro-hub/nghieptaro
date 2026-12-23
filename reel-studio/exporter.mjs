import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

export const DEFAULT_CAPTION_CTA = '📖 Don’t miss the next part of the story:Click the PINNED LINK to read the full story👇';

export function formatCaptionWithCta(caption, chapUrl = '') {
  const cap = String(caption ?? '').replace(/\r\n/g, '\n').trim();
  const link = String(chapUrl ?? '').trim();
  const hasValidLink = /^https?:\/\//i.test(link);
  if (!hasValidLink) return cap;

  const ctaLineRe = /^\s*📖\s*Don[’']t\s+miss\s+the\s+next\s+part\s+of\s+the\s+story\s*:\s*Click\s+the\s+PINNED\s+LINK\s+to\s+read\s+the\s+full\s+story\s*👇[^\n]*/i;
  if (ctaLineRe.test(cap)) {
    const m = cap.match(ctaLineRe);
    if (m && m[0].includes(link)) return cap;
    const rest = cap.slice(m ? m[0].length : 0).trim();
    const head = `${DEFAULT_CAPTION_CTA} ${link}`;
    return rest ? `${head}\n${rest}` : head;
  }

  const head = `${DEFAULT_CAPTION_CTA} ${link}`;
  return cap ? `${head}\n${cap}` : head;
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
      formatCaptionWithCta(item.cleanCaption || item.rawCaption || '', item.chapUrl || ''),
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
      formatCaptionWithCta(item.cleanCaption || item.rawCaption || '', item.chapUrl || ''),
      item.chapUrl || '',
      item.reelUrl || '',
      (item.sourceUrls || []).join('\n'),
      item.presetName || '',
    ].map(csvEscape).join(','));
  }
  fs.writeFileSync(outputPath, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return outputPath;
}
