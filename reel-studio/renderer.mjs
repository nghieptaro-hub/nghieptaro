import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveBinary } from './downloader.mjs';
import { transcribeVideo, buildAssFile, resolveWhisper } from './subtitles.mjs';

function escapeFfmpegFilterPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

function escapeDrawtext(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, '\\n');
}

function buildAtempoChain(speed) {
  const s = Math.max(0.25, Math.min(4.0, Number(speed) || 1));
  if (Math.abs(s - 1) < 0.001) return null;
  const parts = [];
  let rem = s;
  while (rem > 2.0) {
    parts.push('atempo=2.0');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    parts.push('atempo=0.5');
    rem /= 0.5;
  }
  if (Math.abs(rem - 1) >= 0.001) parts.push(`atempo=${rem.toFixed(4)}`);
  return parts.join(',');
}

export function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    const ffprobe = resolveBinary('ffprobe');
    if (!ffprobe) return reject(new Error('Chưa tìm thấy ffprobe trên máy.'));
    const args = [
      '-v', 'error',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      filePath,
    ];
    const child = spawn(ffprobe, args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe lỗi: ${err.trim()}`));
      try {
        const data = JSON.parse(out);
        const vStream = (data.streams || []).find((s) => s.codec_type === 'video') || {};
        const aStream = (data.streams || []).find((s) => s.codec_type === 'audio');
        const duration = Number(data.format?.duration || vStream.duration || 0);
        let fps = 30;
        const fr = String(vStream.avg_frame_rate || vStream.r_frame_rate || '');
        if (fr.includes('/')) {
          const [num, den] = fr.split('/').map(Number);
          if (num > 0 && den > 0) fps = num / den;
        } else if (Number(fr) > 0) {
          fps = Number(fr);
        }
        resolve({
          duration,
          fps: fps > 1 && fps < 240 ? fps : 30,
          width: Number(vStream.width || 1080),
          height: Number(vStream.height || 1920),
          hasAudio: Boolean(aStream),
        });
      } catch (e) {
        reject(e);
      }
    });
  });
}

function getDefaultFontPath() {
  const candidates = [
    'C:\\Windows\\Fonts\\arialbd.ttf',
    'C:\\Windows\\Fonts\\segoeuib.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

function resolveTextY(pos, marginPx = 80) {
  switch (pos) {
    case 'top': return `${marginPx}`;
    case 'upper': return `(h*0.18)-(text_h/2)`;
    case 'center': return `(h-text_h)/2`;
    case 'lower': return `(h*0.76)-(text_h/2)`;
    case 'bottom': return `h-text_h-${marginPx}`;
    default: return `(h*0.18)-(text_h/2)`;
  }
}

function resolveOverlayXY(xPos, yPos) {
  let x = '(W-w)/2';
  if (xPos === 'left') x = '0';
  else if (xPos === 'right') x = 'W-w';
  let y = 'H-h';
  if (yPos === 'top') y = '0';
  else if (yPos === 'center') y = '(H-h)/2';
  else if (yPos === 'upper') y = 'H*0.12';
  else if (yPos === 'lower') y = 'H*0.72';
  return { x, y };
}

export function resolveEsrgan() {
  const localDir = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')), 'tools', 'realesrgan');
  const localExe = path.join(localDir, 'realesrgan-ncnn-vulkan.exe');
  if (fs.existsSync(localExe)) {
    const modelsDir = path.join(localDir, 'models');
    const hasAnime2x = fs.existsSync(path.join(modelsDir, 'realesr-animevideov3-x2.bin'));
    return {
      ready: true,
      exePath: localExe,
      modelsDir,
      modelName: hasAnime2x ? 'realesr-animevideov3-x2' : 'realesrgan-x4plus',
      scale: hasAnime2x ? 2 : 4,
    };
  }
  return { ready: false, exePath: '', modelsDir: '', modelName: '', scale: 2 };
}

function runEsrganUpscale({ ffmpeg, esr, inputPath, outVideoPath, previewSeconds, trimStart, trimEnd, meta, onLog }) {
  return new Promise((resolve, reject) => {
    const workDir = `${outVideoPath}_esr_${Date.now()}`;
    const inDir = path.join(workDir, 'in');
    const outDir = path.join(workDir, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {} };

    const fps = Math.max(15, Math.min(60, Math.round(meta.fps || 24)));
    const extArgs = ['-y'];
    if (trimStart > 0 && !previewSeconds) extArgs.push('-ss', trimStart.toFixed(2));
    if (previewSeconds > 0) extArgs.push('-t', String(previewSeconds));
    else if (trimEnd > 0 && meta.duration > trimStart + trimEnd + 0.5) extArgs.push('-t', (meta.duration - trimStart - trimEnd).toFixed(2));
    extArgs.push('-i', inputPath, '-vf', `fps=${fps}`, '-q:v', '2', path.join(inDir, 'frame_%06d.jpg'));

    onLog('✨ Real-ESRGAN GPU: Đang tách khung hình...');
    const ex = spawn(ffmpeg, extArgs, { windowsHide: true });
    ex.on('error', (e) => { cleanup(); reject(e); });
    ex.on('close', (code) => {
      if (code !== 0) { cleanup(); return reject(new Error(`Tách frame cho Real-ESRGAN thất bại (exit ${code})`)); }
      onLog(`✨ Real-ESRGAN GPU (${esr.modelName}): Đang phóng nét 2x bằng Vulkan...`);
      const up = spawn(esr.exePath, [
        '-i', inDir,
        '-o', outDir,
        '-n', esr.modelName,
        '-s', String(esr.scale),
        '-m', esr.modelsDir,
        '-f', 'jpg',
      ], { windowsHide: true });
      let errTail = '';
      up.stderr.on('data', (c) => { errTail = (errTail + c.toString('utf8')).slice(-1500); });
      up.on('error', (e) => { cleanup(); reject(e); });
      up.on('close', (ucode) => {
        if (ucode !== 0) {
          cleanup();
          return reject(new Error(`Real-ESRGAN Vulkan lỗi (exit ${ucode}): ${errTail.split('\n').slice(-3).join(' | ')}`));
        }
        onLog('✨ Real-ESRGAN GPU: Đang ghép lại video...');
        const reArgs = [
          '-y',
          '-framerate', String(fps),
          '-i', path.join(outDir, 'frame_%06d.jpg'),
        ];
        if (meta.hasAudio) {
          if (trimStart > 0 && !previewSeconds) reArgs.push('-ss', trimStart.toFixed(2));
          if (previewSeconds > 0) reArgs.push('-t', String(previewSeconds));
          else if (trimEnd > 0 && meta.duration > trimStart + trimEnd + 0.5) reArgs.push('-t', (meta.duration - trimStart - trimEnd).toFixed(2));
          reArgs.push('-i', inputPath, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-shortest');
        }
        reArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', outVideoPath);
        const re = spawn(ffmpeg, reArgs, { windowsHide: true });
        re.on('error', (e) => { cleanup(); reject(e); });
        re.on('close', (rcode) => {
          cleanup();
          if (rcode !== 0) return reject(new Error(`Ghép video Real-ESRGAN thất bại (exit ${rcode})`));
          resolve(outVideoPath);
        });
      });
    });
  });
}

export async function renderWithPreset({
  inputPath,
  outputPath,
  preset = {},
  previewSeconds = 0,
  precomputedWords = null,
  onProgress = () => {},
  onChild = () => {},
  onLog = () => {},
}) {
  const ffmpeg = resolveBinary('ffmpeg');
  if (!ffmpeg) throw new Error('Chưa tìm thấy ffmpeg trên máy. Hãy cài đặt Gyan.FFmpeg.');
  if (!fs.existsSync(inputPath)) throw new Error(`Không tìm thấy video nguồn: ${inputPath}`);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const meta = await probeVideo(inputPath);
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);

  // Export settings: FPS, target resolution, CRF, clean metadata, sharpen/upscale mode
  const exportFps = [0, 24, 30, 60].includes(Number(preset.exportFps)) ? Number(preset.exportFps) : 30;
  const exportRes = ['keep', '1080x1920', '720x1280'].includes(preset.exportRes) ? preset.exportRes : 'keep';
  const exportCrf = Math.max(14, Math.min(32, Number(preset.exportCrf ?? 20)));
  const cleanMetadata = preset.cleanMetadata !== false;
  const enhanceMode = ['none', 'cas', 'esrgan'].includes(preset.enhanceMode) ? preset.enhanceMode : 'none';
  const targetFps = exportFps > 0 ? exportFps : (meta.fps && meta.fps > 1 ? Math.round(meta.fps) : 30);

  // Target output size
  let outW = even(preset.outputWidth || meta.width || 1080);
  let outH = even(preset.outputHeight || meta.height || 1920);
  if (exportRes === '1080x1920') {
    outW = 1080;
    outH = 1920;
  } else if (exportRes === '720x1280') {
    outW = 720;
    outH = 1280;
  } else if (!preset.outputWidth && !preset.outputHeight) {
    if (meta.height > meta.width && meta.height > 1920) {
      outW = even(meta.width * (1920 / meta.height));
      outH = 1920;
    } else if (meta.width > meta.height && meta.width > 1920) {
      outW = 1920;
      outH = even(meta.height * (1920 / meta.width));
    }
  }

  const zoomPct = Math.max(30, Math.min(300, Number(preset.zoomPercent ?? 100)));
  const videoXPct = Math.max(-100, Math.min(200, Number(preset.videoXPercent ?? 50)));
  const videoYPct = Math.max(-100, Math.min(200, Number(preset.videoYPercent ?? 50)));
  const speed = Math.max(0.5, Math.min(2.5, Number(preset.speed ?? 1)));
  const brightness = Number(preset.brightness ?? 0); // -1..1 (typical -0.15..0.15)
  const contrast = Number(preset.contrast ?? 1);     // 0.5..2
  const saturation = Number(preset.saturation ?? 1); // 0..3
  const gamma = Number(preset.gamma ?? 1);           // 0.5..2
  const sharpness = Number(preset.sharpness ?? 0);   // 0..2
  const flipH = Boolean(preset.flipH);
  const kenBurns = String(preset.kenBurns || 'none'); // 'none' | 'zoom_in' | 'zoom_out'
  const trimStart = Math.max(0, Number(preset.trimStart ?? 0));
  const trimEnd = Math.max(0, Number(preset.trimEnd ?? 0));
  const fadeInSec = Math.max(0, Number(preset.fadeInSec ?? 0));
  const fadeOutSec = Math.max(0, Number(preset.fadeOutSec ?? 0));
  const audioVolumePct = Math.max(0, Math.min(200, Number(preset.audioVolumePct ?? 100)));
  const audioLoudnorm = Boolean(preset.audioLoudnorm);
  const audioVoiceClarity = Boolean(preset.audioVoiceClarity);

  const lutPath = String(preset.lutPath || '').trim();
  const lutStrength = Math.max(0, Math.min(100, Number(preset.lutStrength ?? 80)));
  const hasLut = Boolean(lutPath && lutStrength > 0 && fs.existsSync(lutPath));

  // Build ordered layers list (top-to-bottom: index 0 drawn LAST on top)
  const mapOldX = (v) => (v === 'left' ? 0 : (v === 'right' ? 100 : 50));
  const mapOldY = (v) => (v === 'top' ? 0 : (v === 'upper' ? 15 : (v === 'center' ? 50 : (v === 'lower' ? 75 : 100))));
  const mapOldTextY = (v) => (v === 'top' ? 6 : (v === 'upper' ? 18 : (v === 'center' ? 50 : (v === 'lower' ? 76 : 90))));

  let layers = [];
  if (Array.isArray(preset.layers)) {
    layers = preset.layers.slice(0, 20);
  } else {
    // Legacy single-image + single-text fallback
    if (String(preset.text || '').trim()) {
      layers.push({
        id: 'legacy_text',
        type: 'text',
        text: String(preset.text || ''),
        fontPath: String(preset.textFontPath || '').trim(),
        size: Number(preset.textSize ?? 46),
        color: String(preset.textColor || '#FFFFFF'),
        strokeColor: String(preset.textStrokeColor || '#000000'),
        strokeWidth: Number(preset.textStrokeWidth ?? 3),
        bg: Boolean(preset.textBg),
        bgColor: String(preset.textBgColor || '#000000'),
        bgOpacity: Number(preset.textBgOpacity ?? 55),
        xPct: preset.textXPercent !== undefined && preset.textXPercent !== null ? Number(preset.textXPercent) : 50,
        yPct: preset.textYPercent !== undefined && preset.textYPercent !== null ? Number(preset.textYPercent) : mapOldTextY(preset.textPosition),
        anim: String(preset.textAnim || 'none'),
        animSpeed: Number(preset.textAnimSpeed ?? 5.0),
        start: '',
        end: '',
      });
    }
    const legacyImg = String(preset.overlayImagePath || '').trim();
    if (legacyImg && fs.existsSync(legacyImg)) {
      layers.push({
        id: 'legacy_img',
        type: 'image',
        sourceType: 'image',
        path: legacyImg,
        widthPct: Number(preset.overlayWidthPct ?? 100),
        heightPct: Number(preset.overlayHeightPct ?? 0),
        fit: String(preset.overlayFit || 'contain'),
        opacity: Number(preset.overlayOpacity ?? 100),
        blur: Number(preset.overlayBlur ?? 0),
        radius: Number(preset.overlayRadius ?? 0),
        xPct: preset.overlayXPercent !== undefined && preset.overlayXPercent !== null ? Number(preset.overlayXPercent) : mapOldX(preset.overlayX),
        yPct: preset.overlayYPercent !== undefined && preset.overlayYPercent !== null ? Number(preset.overlayYPercent) : mapOldY(preset.overlayY),
        start: preset.overlayStart ?? '',
        end: preset.overlayEnd ?? '',
      });
    }
  }

  const outroPath = String(preset.outroPath || '').trim();
  const hasOutro = Boolean(outroPath && fs.existsSync(outroPath) && !previewSeconds);
  const outroMeta = hasOutro ? await probeVideo(outroPath) : null;

  const subEnabled = Boolean(preset.subEnabled && meta.hasAudio);
  const tempTextFiles = [];
  let assFilePath = null;
  if (subEnabled) {
    const wInfo = resolveWhisper();
    if (!wInfo.ready) {
      throw new Error('Chưa sẵn sàng Whisper offline để tạo phụ đề.');
    }
    let words = precomputedWords;
    if (!Array.isArray(words)) {
      const tr = await transcribeVideo({
        videoPath: inputPath,
        language: preset.subLang || 'auto',
        modelId: preset.subModel || 'small.en',
        speed,
        previewSeconds,
        onLog,
      });
      words = tr.words;
    }
    if (words && words.length > 0) {
      assFilePath = `${outputPath}_sub_${Date.now()}.ass`;
      buildAssFile({ words, outputAssPath: assFilePath, width: outW, height: outH, preset });
      tempTextFiles.push(assFilePath);
    }
  }

  // If any image layer requests 'video_frame', extract 1 clean frame once from source video
  let extractedFramePath = '';
  const needsFrame = layers.some((l) => l && l.type === 'image' && l.sourceType === 'video_frame');
  if (needsFrame) {
    extractedFramePath = `${outputPath}_vframe_${Date.now()}.jpg`;
    const grabSec = Math.max(0, Math.min(0.5, (meta.duration || 1) * 0.2));
    await new Promise((resolve) => {
      const ex = spawn(ffmpeg, ['-y', '-ss', grabSec.toFixed(2), '-i', inputPath, '-frames:v', '1', '-q:v', '2', extractedFramePath], { windowsHide: true });
      ex.on('close', () => resolve());
      ex.on('error', () => resolve());
    });
    if (fs.existsSync(extractedFramePath)) tempTextFiles.push(extractedFramePath);
    else extractedFramePath = '';
  }

  const effectiveSrcDur = Math.max(0.5, (meta.duration || 5) - (previewSeconds ? 0 : (trimStart + trimEnd)));

  // Optional Real-ESRGAN Vulkan GPU 2x upscale pre-pass
  let effectiveInputPath = inputPath;
  let usedEsrganPreTrim = false;
  if (enhanceMode === 'esrgan') {
    const esr = resolveEsrgan();
    if (esr.ready) {
      const esrTempVid = `${outputPath}_esr_up_${Date.now()}.mp4`;
      try {
        await runEsrganUpscale({ ffmpeg, esr, inputPath, outVideoPath: esrTempVid, previewSeconds, trimStart, trimEnd, meta, onLog });
        effectiveInputPath = esrTempVid;
        usedEsrganPreTrim = true;
        tempTextFiles.push(esrTempVid);
      } catch (e) {
        onLog(`⚠️ Real-ESRGAN lỗi, tự chuyển về HD Nhanh CAS: ${e?.message || e}`);
      }
    } else {
      onLog('⚠️ Chưa có Real-ESRGAN GPU trên máy — tự chuyển về HD Nhanh CAS.');
    }
  }

  const inputs = [];
  if (!usedEsrganPreTrim) {
    if (trimStart > 0 && !previewSeconds) inputs.push('-ss', trimStart.toFixed(2));
    if (previewSeconds > 0) inputs.push('-t', String(previewSeconds));
    else if (trimEnd > 0 && meta.duration > trimStart + trimEnd + 0.5) inputs.push('-t', effectiveSrcDur.toFixed(2));
  }
  inputs.push('-i', effectiveInputPath);
  let nextIdx = 1;

  // Map image layers (bottom-to-top) to FFmpeg input indices
  const imgInputIdxMap = new Map();
  const drawOrder = [...layers].reverse(); // bottom first, top (index 0) last!
  const rawMainLayerIdx = (preset.videoLayerIndex !== undefined && preset.videoLayerIndex !== null && preset.videoLayerIndex !== '')
    ? Number(preset.videoLayerIndex)
    : layers.length;
  const videoLayerIndex = Math.max(0, Math.min(layers.length, Math.round(Number.isFinite(rawMainLayerIdx) ? rawMainLayerIdx : layers.length)));
  const mainInsertBefore = layers.length - videoLayerIndex;
  const mainHasLayersBelow = mainInsertBefore > 0;
  for (let di = 0; di < drawOrder.length; di++) {
    const l = drawOrder[di];
    if (!l || l.type !== 'image') continue;
    const srcFile = l.sourceType === 'video_frame'
      ? extractedFramePath
      : (String(l.path || '').trim());
    if (srcFile && fs.existsSync(srcFile)) {
      inputs.push('-i', srcFile);
      imgInputIdxMap.set(di, nextIdx++);
    }
  }

  let outroIdx = -1;
  if (hasOutro) {
    inputs.push('-i', outroPath);
    outroIdx = nextIdx++;
  }

  const filterParts = [];
  const vChain = [];

  // 1. Scale / Zoom & crop to exact target resolution (with optional HD Nhanh denoise + Lanczos + AMD FidelityFX CAS!)
  const useCas = enhanceMode === 'cas' || (enhanceMode === 'esrgan' && !usedEsrganPreTrim);
  if (useCas) {
    vChain.push('hqdn3d=1.2:1.2:3:3');
  }
  const scaleFlags = useCas ? ':flags=lanczos' : '';
  const z = zoomPct / 100;
  const customMainLayout = zoomPct < 99.9 || Math.abs(videoXPct - 50) > 0.1 || Math.abs(videoYPct - 50) > 0.1;
  const mainW = customMainLayout ? even(outW * z) : outW;
  const mainH = customMainLayout ? even(outH * z) : outH;
  if (customMainLayout) {
    vChain.push(`scale=${mainW}:${mainH}:force_original_aspect_ratio=increase${scaleFlags}`);
    vChain.push(`crop=${mainW}:${mainH}`);
  } else if (z > 1.001) {
    vChain.push(`scale=${even(outW * z)}:${even(outH * z)}:force_original_aspect_ratio=increase${scaleFlags}`);
    vChain.push(`crop=${outW}:${outH}`);
  } else {
    vChain.push(`scale=${outW}:${outH}:force_original_aspect_ratio=decrease${scaleFlags}`);
    vChain.push(`pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`);
  }
  if (useCas) {
    vChain.push('cas=strength=0.45');
  }

  if (flipH) vChain.push('hflip');

  // 2. Basic color grading
  if (
    Math.abs(brightness) > 0.001
    || Math.abs(contrast - 1) > 0.001
    || Math.abs(saturation - 1) > 0.001
    || Math.abs(gamma - 1) > 0.001
  ) {
    vChain.push(`eq=brightness=${brightness.toFixed(3)}:contrast=${contrast.toFixed(3)}:saturation=${saturation.toFixed(3)}:gamma=${gamma.toFixed(3)}`);
  }

  if (sharpness > 0.001) {
    const amt = Math.min(2.5, sharpness).toFixed(2);
    vChain.push(`unsharp=5:5:${amt}:5:5:0`);
  }

  // 3. Speed & Ken Burns gentle zoom motion
  if (Math.abs(speed - 1) > 0.001) {
    vChain.push(`setpts=PTS/${speed.toFixed(4)}`);
  }

  // Normalize CFR fps & pixel format for safe LUT/overlay/concat
  vChain.push(`fps=${targetFps}`, 'setsar=1');

  const mainClipEstDur = Math.max(0.5, (previewSeconds > 0 ? Math.min(meta.duration || previewSeconds, previewSeconds) : effectiveSrcDur) / speed);
  if (kenBurns === 'zoom_in' || kenBurns === 'zoom_out') {
    const totalFrames = Math.max(targetFps, Math.round(mainClipEstDur * targetFps));
    const zExpr = kenBurns === 'zoom_in'
      ? `min(1.12,1+0.12*on/${totalFrames})`
      : `max(1.0,1.12-0.12*on/${totalFrames})`;
    vChain.push(`zoompan=z='${zExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${mainW}x${mainH}:fps=${targetFps}`);
  }

  // Video Fade In / Fade Out
  if (fadeInSec > 0.05) {
    vChain.push(`fade=t=in:st=0:d=${fadeInSec.toFixed(2)}`);
  }
  if (fadeOutSec > 0.05 && mainClipEstDur > fadeOutSec + 0.1) {
    const foStart = Math.max(0, mainClipEstDur - fadeOutSec).toFixed(2);
    vChain.push(`fade=t=out:st=${foStart}:d=${fadeOutSec.toFixed(2)}`);
  }

  vChain.push('format=yuv420p');
  const baseDur = (mainClipEstDur + 0.5).toFixed(3);
  const vxExpr = `(${(videoXPct / 100).toFixed(4)}*W-w/2)`;
  const vyExpr = `(${(videoYPct / 100).toFixed(4)}*H-h/2)`;
  let mainVLabel = 'vmain_pos';
  let curV = 'vpre';

  if (mainHasLayersBelow) {
    // Video chính sits ABOVE some overlay layers -> grade Video chính first, then composite at exact z-order!
    filterParts.push(`[0:v]${vChain.join(',')}[vmain_pos]`);
    if (hasLut) {
      const escapedLut = escapeFfmpegFilterPath(lutPath);
      if (lutStrength >= 99.5) {
        filterParts.push(`[vmain_pos]format=gbrp,lut3d=file='${escapedLut}':interp=trilinear,format=yuv420p[vlut]`);
      } else {
        const k = (lutStrength / 100).toFixed(2);
        filterParts.push(`[vmain_pos]format=gbrp,split=2[vlut_orig][vlut_in]`);
        filterParts.push(`[vlut_in]lut3d=file='${escapedLut}':interp=trilinear[vlut_fx]`);
        filterParts.push(`[vlut_fx][vlut_orig]blend=all_mode=normal:all_opacity=${k},format=yuv420p[vlut]`);
      }
      mainVLabel = 'vlut';
    }
    filterParts.push(`color=c=black:s=${outW}x${outH}:r=${targetFps}:d=${baseDur},setsar=1,format=yuv420p[vcanvas]`);
    curV = 'vcanvas';
  } else {
    if (customMainLayout) {
      filterParts.push(`[0:v]${vChain.join(',')}[vmain_pos]`);
      filterParts.push(`color=c=black:s=${outW}x${outH}:r=${targetFps}:d=${baseDur},setsar=1,format=yuv420p[vcanvas]`);
      filterParts.push(`[vcanvas][vmain_pos]overlay=${vxExpr}:${vyExpr}:shortest=1,format=yuv420p[vpre]`);
    } else {
      filterParts.push(`[0:v]${vChain.join(',')}[vpre]`);
    }

    // 3b. 3D LUT color grading (.cube) with optional intensity blending
    if (hasLut) {
      const escapedLut = escapeFfmpegFilterPath(lutPath);
      if (lutStrength >= 99.5) {
        filterParts.push(`[${curV}]format=gbrp,lut3d=file='${escapedLut}':interp=trilinear,format=yuv420p[vlut]`);
      } else {
        const k = (lutStrength / 100).toFixed(2);
        filterParts.push(`[${curV}]format=gbrp,split=2[vlut_orig][vlut_in]`);
        filterParts.push(`[vlut_in]lut3d=file='${escapedLut}':interp=trilinear[vlut_fx]`);
        filterParts.push(`[vlut_fx][vlut_orig]blend=all_mode=normal:all_opacity=${k},format=yuv420p[vlut]`);
      }
      curV = 'vlut';
    }
  }

  // 4 & 5. Multi-layer overlays (rendered bottom-to-top so index 0 is on top!)
  const buildEnableCond = (sVal, eVal) => {
    const hasS = sVal !== '' && sVal !== null && sVal !== undefined && !Number.isNaN(Number(sVal));
    const hasE = eVal !== '' && eVal !== null && eVal !== undefined && !Number.isNaN(Number(eVal));
    const s = hasS ? Math.max(0, Number(sVal)) : null;
    const e = hasE ? Math.max(0, Number(eVal)) : null;
    if (s !== null && e !== null && e > s) return `between(t,${s.toFixed(2)},${e.toFixed(2)})`;
    if (s !== null && s > 0) return `gte(t,${s.toFixed(2)})`;
    if (e !== null && e > 0) return `lte(t,${e.toFixed(2)})`;
    return '';
  };

  let mainComposited = !mainHasLayersBelow;
  for (let di = 0; di < drawOrder.length; di++) {
    if (!mainComposited && di === mainInsertBefore) {
      filterParts.push(`[${curV}][${mainVLabel}]overlay=${vxExpr}:${vyExpr}:shortest=1,format=yuv420p[vmain_comp]`);
      curV = 'vmain_comp';
      mainComposited = true;
    }
    const l = drawOrder[di];
    if (!l) continue;

    if (l.type === 'image') {
      const ovIdx = imgInputIdxMap.get(di);
      if (ovIdx === undefined) continue;
      const ovWPct = Math.max(5, Math.min(300, Number(l.widthPct ?? 100)));
      const ovHPct = Math.max(0, Math.min(300, Number(l.heightPct ?? 0)));
      const ovFit = String(l.fit || 'cover');
      const ovOp = Math.max(0, Math.min(100, Number(l.opacity ?? 100)));
      const ovBlur = Math.max(0, Math.min(50, Number(l.blur ?? 0)));
      const ovRad = Math.max(0, Math.min(150, Number(l.radius ?? 0)));
      const useFreePos = Boolean(l.freePos) || (l.leftPct !== undefined && l.leftPct !== null && l.leftPct !== '');
      const ovXPct = Math.max(-200, Math.min(300, Number(l.xPct ?? 50)));
      const ovYPct = Math.max(-200, Math.min(300, Number(l.yPct ?? 100)));
      const ovLeftPct = Math.max(-250, Math.min(350, Number(l.leftPct ?? 0)));
      const ovTopPct = Math.max(-250, Math.min(350, Number(l.topPct ?? 0)));

      const ovW = even((outW * ovWPct) / 100);
      const ovH = ovHPct > 0 ? even((outH * ovHPct) / 100) : 0;
      const ovChain = [];
      if (ovH <= 0) {
        ovChain.push(`scale=${ovW}:-2`);
      } else if (ovFit === 'cover') {
        ovChain.push(`scale=${ovW}:${ovH}:force_original_aspect_ratio=increase`, `crop=${ovW}:${ovH}`);
      } else if (ovFit === 'stretch') {
        ovChain.push(`scale=${ovW}:${ovH}`);
      } else {
        ovChain.push(`scale=${ovW}:${ovH}:force_original_aspect_ratio=decrease`);
      }
      if (l.flipH) ovChain.push('hflip');
      if (l.flipV) ovChain.push('vflip');
      ovChain.push('format=rgba');
      if (ovBlur > 0.1) ovChain.push(`gblur=sigma=${(ovBlur * 1.2).toFixed(1)}:planes=7`);
      if (ovRad > 0) {
        const r = Math.round(ovRad);
        ovChain.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(max(0,${r}-min(X,W-1-X)),max(0,${r}-min(Y,H-1-Y))),${r}),alpha(X,Y),0)'`);
      }
      if (ovOp < 99.5) ovChain.push(`colorchannelmixer=aa=${(ovOp / 100).toFixed(3)}`);

      const xExpr = useFreePos
        ? `W*${(ovLeftPct / 100).toFixed(4)}`
        : `(W-w)*${(ovXPct / 100).toFixed(3)}`;
      const yExpr = useFreePos
        ? `H*${(ovTopPct / 100).toFixed(4)}`
        : `(H-h)*${(ovYPct / 100).toFixed(3)}`;
      const cond = buildEnableCond(l.start, l.end);
      const enableExpr = cond ? `:enable='${cond}'` : '';
      const ovLabel = `ovimg_${di}`;
      const outLabel = `vly_${di}`;
      filterParts.push(`[${ovIdx}:v]${ovChain.join(',')}[${ovLabel}]`);
      filterParts.push(`[${curV}][${ovLabel}]overlay=${xExpr}:${yExpr}${enableExpr}[${outLabel}]`);
      curV = outLabel;
    } else if (l.type === 'text') {
      const txt = String(l.text || '').trim();
      if (!txt) continue;
      const tSize = Math.max(12, Math.min(160, Number(l.size ?? 46)));
      const tColor = String(l.color || '#FFFFFF').replace(/^#/, '0x');
      const tStrokeColor = String(l.strokeColor || '#000000').replace(/^#/, '0x');
      const tStrokeW = Math.max(0, Math.min(24, Number(l.strokeWidth ?? 3)));
      const tBg = Boolean(l.bg);
      const tBgColor = String(l.bgColor || '#000000').replace(/^#/, '0x');
      const tBgOp = Math.max(0, Math.min(100, Number(l.bgOpacity ?? 55))) / 100;
      const tFontPath = String(l.fontPath || '').trim();
      const tAnim = String(l.anim || 'none');
      const tAnimSpd = Math.max(0.5, Math.min(10, Number(l.animSpeed ?? 5.0)));
      const tXPct = Math.max(0, Math.min(100, Number(l.xPct ?? 50)));
      const tYPct = Math.max(0, Math.min(100, Number(l.yPct ?? 18)));
      const timeCond = buildEnableCond(l.start, l.end);

      const resolvedFont = tFontPath && fs.existsSync(tFontPath) ? tFontPath : getDefaultFontPath();
      const fontFile = escapeFfmpegFilterPath(resolvedFont);
      const baseX = `(w-text_w)*${(tXPct / 100).toFixed(3)}`;
      const baseY = `(h-text_h)*${(tYPct / 100).toFixed(3)}`;
      const D = tAnimSpd.toFixed(2);
      const boxOpts = tBg ? `:box=1:boxcolor=${tBgColor}@${tBgOp.toFixed(2)}:boxborderw=14` : '';
      const borderOpts = tStrokeW > 0 ? `:borderw=${tStrokeW}:bordercolor=${tStrokeColor}@0.95` : '';

      if (tAnim === 'typewriter') {
        const normalized = txt.replace(/\r\n/g, '\n');
        const totalLines = normalized.split('\n').length;
        const steps = [];
        let acc = '';
        for (let i = 0; i < normalized.length; i++) {
          const ch = normalized[i];
          acc += ch;
          if (ch === ' ' || ch === '\n') continue;
          const curLines = acc.split('\n').length;
          let padded = acc;
          for (let k = curLines; k < totalLines; k++) padded += '\n ';
          steps.push(padded);
        }
        if (steps.length === 0) steps.push(normalized);
        const dNum = Number(D);
        const stepDur = (dNum * 0.60) / steps.length;
        const tmpPrefix = `${outputPath}_tw_${di}_${Date.now()}`;
        for (let i = 0; i < steps.length; i++) {
          const tf = `${tmpPrefix}_${i}.txt`;
          fs.writeFileSync(tf, steps[i], 'utf8');
          tempTextFiles.push(tf);
          const escapedTf = escapeFfmpegFilterPath(tf);
          const t0 = (i * stepDur).toFixed(3);
          const t1 = (i === steps.length - 1 ? dNum : (i + 1) * stepDur).toFixed(3);
          const enExpr = timeCond
            ? `(${timeCond})*between(mod(t,${D}),${t0},${t1})`
            : `between(mod(t,${D}),${t0},${t1})`;
          const outLabel = i === steps.length - 1 ? `vly_${di}` : `vtw_${di}_${i}`;
          filterParts.push(
            `[${curV}]drawtext=fontfile='${fontFile}':textfile='${escapedTf}':text_align=C:line_spacing=10:fontsize=${tSize}:fontcolor=${tColor}:x='${baseX}':y='${baseY}'${borderOpts}${boxOpts}:enable='${enExpr}'[${outLabel}]`
          );
          curV = outLabel;
        }
      } else {
        const tf = `${outputPath}_txt_${di}_${Date.now()}.txt`;
        fs.writeFileSync(tf, txt.replace(/\r\n/g, '\n'), 'utf8');
        tempTextFiles.push(tf);
        const escapedTextFile = escapeFfmpegFilterPath(tf);
        let xExpr = baseX;
        let yExpr = baseY;
        let alphaExpr = '';
        if (tAnim === 'drop') {
          yExpr = `if(lt(mod(t,${D})/${D},0.22),${baseY}-(1-mod(t,${D})/(${D}*0.22))*(1-mod(t,${D})/(${D}*0.22))*200,${baseY})`;
          alphaExpr = `:alpha='if(lt(mod(t,${D})/${D},0.12),mod(t,${D})/(${D}*0.12),1)'`;
        } else if (tAnim === 'bounce') {
          yExpr = `${baseY}+sin(2*PI*t/${D})*22`;
        } else if (tAnim === 'wiggle') {
          xExpr = `${baseX}+sin(2*PI*t/${D})*20`;
        } else if (tAnim === 'blink') {
          alphaExpr = `:alpha='0.22+0.78*abs(sin(PI*t/${D}))'`;
        } else if (tAnim === 'pulse') {
          yExpr = `${baseY}-abs(sin(PI*t/${D}))*14`;
          alphaExpr = `:alpha='0.68+0.32*abs(sin(PI*t/${D}))'`;
        } else if (tAnim === 'slide') {
          xExpr = `w-mod(t*(w+text_w)/${D},w+text_w)`;
        }
        const enableOpt = timeCond ? `:enable='${timeCond}'` : '';
        const outLabel = `vly_${di}`;
        filterParts.push(
          `[${curV}]drawtext=fontfile='${fontFile}':textfile='${escapedTextFile}':text_align=C:line_spacing=10:fontsize=${tSize}:fontcolor=${tColor}:x='${xExpr}':y='${yExpr}'${alphaExpr}${borderOpts}${boxOpts}${enableOpt}[${outLabel}]`
        );
        curV = outLabel;
      }
    }
  }
  if (!mainComposited) {
    filterParts.push(`[${curV}][${mainVLabel}]overlay=${vxExpr}:${vyExpr}:shortest=1,format=yuv420p[vmain_comp]`);
    curV = 'vmain_comp';
  }

  // 5b. Auto-synced Whisper ASS subtitles (burned onto main video before Outro concat!)
  if (assFilePath && fs.existsSync(assFilePath)) {
    const escapedAss = escapeFfmpegFilterPath(assFilePath);
    const fontsDir = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')), 'fonts');
    const fontsOpt = fs.existsSync(fontsDir) ? `:fontsdir='${escapeFfmpegFilterPath(fontsDir)}'` : '';
    filterParts.push(`[${curV}]ass=filename='${escapedAss}'${fontsOpt}[vsub]`);
    curV = 'vsub';
  }

  // 6. Audio chain for main clip (volume, voice clarity, loudnorm -14 LUFS, fade in/out!)
  const mainDur = mainClipEstDur;
  const atempo = buildAtempoChain(speed);
  let curA = 'amain';
  if (meta.hasAudio) {
    const aParts = [];
    if (atempo) aParts.push(atempo);
    if (audioVolumePct <= 0) {
      aParts.push('volume=0');
    } else {
      if (audioVoiceClarity) {
        aParts.push('highpass=f=80', 'acompressor=threshold=-20dB:ratio=3:attack=5:release=80');
      }
      if (audioLoudnorm) {
        aParts.push('loudnorm=I=-14:TP=-1.5:LRA=11');
      }
      if (Math.abs(audioVolumePct - 100) > 0.5) {
        aParts.push(`volume=${(audioVolumePct / 100).toFixed(2)}`);
      }
    }
    if (fadeInSec > 0.05) aParts.push(`afade=t=in:st=0:d=${fadeInSec.toFixed(2)}`);
    if (fadeOutSec > 0.05 && mainDur > fadeOutSec + 0.1) {
      aParts.push(`afade=t=out:st=${Math.max(0, mainDur - fadeOutSec).toFixed(2)}:d=${fadeOutSec.toFixed(2)}`);
    }
    aParts.push('aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo');
    filterParts.push(`[0:a]${aParts.join(',')}[${curA}]`);
  } else {
    const d = Math.max(0.5, mainDur || 1).toFixed(2);
    filterParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${d}[${curA}]`);
  }

  let finalV = curV;
  let finalA = curA;

  // 7. Concat Outro .mp4
  if (hasOutro && outroMeta) {
    filterParts.push(
      `[${outroIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,fps=${targetFps},setsar=1,format=yuv420p[voutro]`
    );
    if (outroMeta.hasAudio) {
      filterParts.push(`[${outroIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[aoutro]`);
    } else {
      const od = Math.max(0.5, outroMeta.duration || 3).toFixed(2);
      filterParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${od}[aoutro]`);
    }
    filterParts.push(`[${curV}][${curA}][voutro][aoutro]concat=n=2:v=1:a=1[vfinal][afinal]`);
    finalV = 'vfinal';
    finalA = 'afinal';
  }

  const totalEstSec = Math.max(0.5, mainDur + (hasOutro && outroMeta ? (outroMeta.duration || 0) : 0));

  const filterScriptPath = `${outputPath}_fc_${Date.now()}.txt`;
  fs.writeFileSync(filterScriptPath, filterParts.join(';'), 'utf8');
  tempTextFiles.push(filterScriptPath);

  const metaArgs = cleanMetadata ? [
    '-map_metadata', '-1',
    '-map_metadata:s:v', '-1',
    '-map_metadata:s:a', '-1',
    '-map_chapters', '-1',
    '-metadata', 'encoder=',
    '-metadata:s:v', 'encoder=',
    '-metadata:s:a', 'encoder=',
    '-fflags', '+bitexact',
    '-flags:v', '+bitexact',
    '-flags:a', '+bitexact',
  ] : [];
  const args = [
    '-y',
    ...inputs,
    '-/filter_complex', filterScriptPath,
    '-map', `[${finalV}]`,
    '-map', `[${finalA}]`,
    ...metaArgs,
    '-c:v', 'libx264',
    '-preset', previewSeconds > 0 ? 'ultrafast' : 'veryfast',
    '-crf', String(previewSeconds > 0 ? Math.max(exportCrf, 24) : exportCrf),
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-nostats',
    outputPath,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { windowsHide: true });
    onChild(child);
    let errTail = '';
    child.stdout.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      const m = txt.match(/out_time_ms=(\d+)/);
      if (m) {
        const curSec = Number(m[1]) / 1000000;
        const pct = Math.min(99, Math.max(1, Math.round((curSec / totalEstSec) * 100)));
        onProgress(pct);
      }
    });
    child.stderr.on('data', (chunk) => {
      errTail += chunk.toString('utf8');
      if (errTail.length > 4000) errTail = errTail.slice(-4000);
    });
    const cleanupTemps = () => {
      for (const tf of tempTextFiles) {
        if (fs.existsSync(tf)) { try { fs.unlinkSync(tf); } catch {} }
      }
    };
    child.on('error', (e) => {
      cleanupTemps();
      reject(e);
    });
    child.on('close', (code) => {
      cleanupTemps();
      if (code !== 0) {
        return reject(new Error(`FFmpeg render lỗi (exit ${code}): ${errTail.split('\n').slice(-4).join(' | ')}`));
      }
      onProgress(100);
      if (cleanMetadata) {
        onLog(`🛡 Đã xóa sạch Metadata lần 2 (container + stream + encoder): ${path.basename(outputPath)}`);
      }
      resolve({ outputPath, width: outW, height: outH, duration: totalEstSec, metadataCleaned: cleanMetadata });
    });
  });
}
