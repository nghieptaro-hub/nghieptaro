import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveBinary } from './downloader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WHISPER_DIR = path.join(__dirname, 'whisper');

const MODEL_DEFS = [
  { id: 'small.en', file: 'ggml-small.en.bin', label: 'small.en (Chuẩn tiếng Anh cao — khuyên dùng)', langLock: 'en' },
  { id: 'base.en', file: 'ggml-base.en.bin', label: 'base.en (Nhanh hơn, nhẹ hơn)', langLock: 'en' },
  { id: 'base', file: 'ggml-base.bin', label: 'base (Đa ngôn ngữ — Việt / Anh / TBN)', langLock: null },
];

export function listWhisperModels() {
  return MODEL_DEFS.map((m) => {
    const full = path.join(WHISPER_DIR, m.file);
    return { ...m, path: full, installed: fs.existsSync(full) };
  });
}

export function resolveWhisper(preferredModel = '') {
  const cliCandidates = [
    path.join(WHISPER_DIR, 'bin', 'Release', 'whisper-cli.exe'),
    path.join(WHISPER_DIR, 'bin', 'Release', 'main.exe'),
    path.join(WHISPER_DIR, 'bin', 'whisper-cli.exe'),
  ];
  const cli = cliCandidates.find((p) => fs.existsSync(p)) || null;
  const models = listWhisperModels().filter((m) => m.installed);
  let chosen = preferredModel ? models.find((m) => m.id === preferredModel) : null;
  if (!chosen) chosen = models[0] || null;
  return {
    cli,
    model: chosen ? chosen.path : null,
    modelId: chosen ? chosen.id : null,
    langLock: chosen ? chosen.langLock : null,
    ready: Boolean(cli && chosen),
  };
}

function hexToAssColor(hex, alpha = 0) {
  // CSS #RRGGBB -> ASS &HAABBGGRR (alpha 00=opaque, FF=transparent)
  const h = String(hex || '#FFFFFF').replace('#', '').padStart(6, '0');
  const r = h.slice(0, 2).toUpperCase();
  const g = h.slice(2, 4).toUpperCase();
  const b = h.slice(4, 6).toUpperCase();
  const a = Math.max(0, Math.min(255, Math.round(alpha))).toString(16).padStart(2, '0').toUpperCase();
  return `&H${a}${b}${g}${r}`;
}

function formatAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.floor((s - Math.floor(s)) * 100);
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}').replace(/\r?\n/g, '\\N');
}

function extractWav16k(videoPath, wavPath, previewSeconds = 0, onChild = () => {}) {
  return new Promise((resolve, reject) => {
    const ffmpeg = resolveBinary('ffmpeg');
    if (!ffmpeg) return reject(new Error('Không tìm thấy ffmpeg.'));
    const args = ['-y'];
    if (previewSeconds > 0) args.push('-t', String(previewSeconds));
    args.push('-i', videoPath, '-vn', '-af', 'highpass=f=80,lowpass=f=7500,loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath);
    const child = spawn(ffmpeg, args, { windowsHide: true });
    try { onChild(child); } catch {}
    let err = '';
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 || !fs.existsSync(wavPath)) {
        return reject(new Error(`Không tách được âm thanh để tạo phụ đề: ${err.split('\n').slice(-2).join(' | ')}`));
      }
      resolve(wavPath);
    });
  });
}

function parseTimestampMs(str) {
  // "00:00:01,234" or "00:00:01.234"
  const m = String(str || '').match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export async function transcribeVideo({
  videoPath,
  language = 'auto',
  modelId = 'small.en',
  speed = 1,
  previewSeconds = 0,
  onLog = () => {},
  onChild = () => {},
}) {
  const { cli, model, modelId: usedModelId, langLock, ready } = resolveWhisper(modelId);
  if (!ready) {
    throw new Error('Chưa có Whisper offline (whisper-cli.exe / model).');
  }
  const effectiveLang = langLock || language || 'auto';
  const tmpBase = `${videoPath}_w_${Date.now()}`;
  const wavPath = `${tmpBase}.wav`;
  const jsonPath = `${tmpBase}.json`;

  try {
    onLog('Đang tách & lọc tạp âm 16kHz để nhận diện lời thoại chuẩn hơn...');
    await extractWav16k(videoPath, wavPath, previewSeconds, onChild);

    onLog(`Đang chạy Whisper offline (model: ${usedModelId}, ngôn ngữ: ${effectiveLang})...`);
    const args = [
      '-m', model,
      '-f', wavPath,
      '-l', effectiveLang,
      '-t', '4',
      '-bs', '5',
      '-ml', '1',
      '-sow',
      '-oj',
      '-of', tmpBase,
      '-np',
    ];
    await new Promise((resolve, reject) => {
      const child = spawn(cli, args, { windowsHide: true });
      try { onChild(child); } catch {}
      let err = '';
      child.stderr.on('data', (c) => { err += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0 || !fs.existsSync(jsonPath)) {
          return reject(new Error(`Whisper lỗi (exit ${code}): ${err.split('\n').slice(-3).join(' | ')}`));
        }
        resolve();
      });
    });

    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const rawSegs = Array.isArray(data.transcription) ? data.transcription : [];
    const spd = Math.max(0.5, Math.min(2.5, Number(speed) || 1));

    // Build clean word list scaled accurately by 1 / speed!
    const words = [];
    for (const seg of rawSegs) {
      const txt = String(seg.text || '').trim();
      if (!txt || /^\[.*\]$|^\(.*\)$/.test(txt)) continue;
      const start = (seg.offsets?.from !== undefined ? seg.offsets.from / 1000 : parseTimestampMs(seg.timestamps?.from)) / spd;
      const end = (seg.offsets?.to !== undefined ? seg.offsets.to / 1000 : parseTimestampMs(seg.timestamps?.to)) / spd;
      if (end <= start) continue;

      const parts = txt.split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        words.push({ text: parts[0], start, end });
      } else {
        const dur = (end - start) / parts.length;
        parts.forEach((w, idx) => {
          words.push({ text: w, start: start + idx * dur, end: start + (idx + 1) * dur });
        });
      }
    }

    onLog(`✅ Đã nhận diện ${words.length} từ (${data.result?.language || language}).`);
    return { language: data.result?.language || language, words };
  } finally {
    if (fs.existsSync(wavPath)) { try { fs.unlinkSync(wavPath); } catch {} }
    if (fs.existsSync(jsonPath)) { try { fs.unlinkSync(jsonPath); } catch {} }
  }
}

export function buildAssFile({
  words,
  outputAssPath,
  width = 1080,
  height = 1920,
  preset = {},
}) {
  const fontFamily = String(preset.subFontFamily || 'Arial').trim();
  const fontSize = Math.max(18, Math.min(140, Number(preset.subFontSize ?? 70)));
  const primaryColor = hexToAssColor(preset.subColor || '#FFFFFF', 0);
  const highlightColor = hexToAssColor(preset.subHighlightColor || '#FFE066', 0);
  const outlineColor = hexToAssColor(preset.subOutlineColor || '#000000', 0);
  const outlineW = Math.max(0, Math.min(16, Number(preset.subOutlineWidth ?? 6)));
  const bgOpacityPct = preset.subBgOpacity !== undefined && preset.subBgOpacity !== null
    ? Math.max(0, Math.min(100, Number(preset.subBgOpacity)))
    : (preset.subBg ? 55 : 0);
  const useBox = bgOpacityPct > 0;
  const borderStyle = useBox ? 3 : 1; // 3 = opaque/semi-transparent box, 1 = outline + shadow
  const boxAlpha = useBox ? Math.round((1 - bgOpacityPct / 100) * 255) : 180;
  const backColor = hexToAssColor(preset.subBgColor || '#000000', boxAlpha);
  const wordsPerGroup = Math.max(1, Math.min(10, Number(preset.subWordsPerLine ?? 4)));
  const uppercase = Boolean(preset.subUppercase);
  const karaoke = (preset.subMode || 'karaoke') === 'karaoke';
  const xPct = Math.max(5, Math.min(95, Number(preset.subXPercent ?? 50)));
  const yPct = Math.max(5, Math.min(95, Number(preset.subYPercent ?? 62)));
  const posY = Math.round((height * yPct) / 100);
  const posX = Math.round((width * xPct) / 100);

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Cap,${fontFamily},${fontSize},${primaryColor},${highlightColor},${outlineColor},${backColor},-1,0,0,0,100,100,1,0,${borderStyle},${outlineW},2,5,40,40,40,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  // Chunk words into punchy Reel captions
  const groups = [];
  for (let i = 0; i < words.length; i += wordsPerGroup) {
    groups.push(words.slice(i, i + wordsPerGroup));
  }

  for (const grp of groups) {
    if (grp.length === 0) continue;
    const gStart = grp[0].start;
    const gEnd = grp[grp.length - 1].end;
    const cleanWords = grp.map((w) => uppercase ? w.text.toUpperCase() : w.text);

    if (!karaoke) {
      const txt = escapeAssText(cleanWords.join(' '));
      lines.push(`Dialogue: 0,${formatAssTime(gStart)},${formatAssTime(gEnd)},Cap,,0,0,0,,{\\pos(${posX},${posY})}${txt}`);
    } else {
      // Emit active-word highlight frame for each word in the group!
      for (let activeIdx = 0; activeIdx < grp.length; activeIdx++) {
        const wStart = grp[activeIdx].start;
        const wEnd = activeIdx === grp.length - 1 ? gEnd : grp[activeIdx + 1].start;
        if (wEnd <= wStart) continue;
        const styled = cleanWords.map((w, idx) => {
          const ew = escapeAssText(w);
          if (idx === activeIdx) {
            // Subtle pop + bright highlight color for currently spoken word
            return `{\\c${highlightColor}\\fscx108\\fscy108}${ew}{\\c${primaryColor}\\fscx100\\fscy100}`;
          }
          return ew;
        }).join(' ');
        lines.push(`Dialogue: 0,${formatAssTime(wStart)},${formatAssTime(wEnd)},Cap,,0,0,0,,{\\pos(${posX},${posY})}${styled}`);
      }
    }
  }

  fs.writeFileSync(outputAssPath, '\uFEFF' + lines.join('\r\n'), 'utf8');
  return outputAssPath;
}
