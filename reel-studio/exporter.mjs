import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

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
      item.cleanCaption || item.rawCaption || '',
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
      item.cleanCaption || item.rawCaption || '',
      item.chapUrl || '',
      item.reelUrl || '',
      (item.sourceUrls || []).join('\n'),
      item.presetName || '',
    ].map(csvEscape).join(','));
  }
  fs.writeFileSync(outputPath, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return outputPath;
}
