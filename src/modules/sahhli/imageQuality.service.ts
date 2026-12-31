import crypto from 'crypto';
import fs from 'fs';
import sharp from 'sharp';

export type ImageQualityMetrics = {
  width: number;
  height: number;
  paper: number;
  textContrast: number;
  blur: number;
  inkRatio: number;
};

export type ImageQualityResult = {
  ok: boolean;
  reasons: string[];
  metrics: ImageQualityMetrics | null;
};

// Must stay in sync with src/pages/sahhli/imageQuality.js in the frontend.
export const QUALITY_LIMITS = {
  minShortSide: 600,
  minPaper: 90,
  minTextContrast: 80,
  maxBlur: 0.42,
  minInkRatio: 0.0015,
  analyzeLongSide: 1400,
};

/**
 * No-reference blur score (Crete et al.): 0 = sharp, 1 = fully blurred.
 * Compares local variation of the image with a re-blurred copy of itself.
 */
function blurScore(gray: Uint8Array, w: number, h: number): number {
  const k = 9;
  const half = Math.floor(k / 2);
  let sFv = 0;
  let sVv = 0;
  let sFh = 0;
  let sVh = 0;

  const blurH = new Float32Array(w * h);
  const blurV = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -half; x <= half; x++) acc += gray[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      blurH[y * w + x] = acc / k;
      const out = Math.max(0, x - half);
      const inn = Math.min(w - 1, x + half + 1);
      acc += gray[y * w + inn] - gray[y * w + out];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -half; y <= half; y++) acc += gray[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      blurV[y * w + x] = acc / k;
      const out = Math.max(0, y - half);
      const inn = Math.min(h - 1, y + half + 1);
      acc += gray[inn * w + x] - gray[out * w + x];
    }
  }

  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = y * w + x;
      const dFv = Math.abs(gray[i] - gray[i - w]);
      const dFh = Math.abs(gray[i] - gray[i - 1]);
      const dBv = Math.abs(blurV[i] - blurV[i - w]);
      const dBh = Math.abs(blurH[i] - blurH[i - 1]);
      sFv += dFv;
      sFh += dFh;
      sVv += Math.max(0, dFv - dBv);
      sVh += Math.max(0, dFh - dBh);
    }
  }
  const bv = sFv > 0 ? (sFv - sVv) / sFv : 1;
  const bh = sFh > 0 ? (sFh - sVh) / sFh : 1;
  return Math.max(bv, bh);
}

/** Paper level (median), text contrast (paper vs darkest 0.1%) and share of ink pixels. */
function grayStats(gray: Uint8Array): { paper: number; textContrast: number; inkRatio: number } {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const percentile = (p: number) => {
    const target = gray.length * p;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const paper = percentile(0.5);
  const textContrast = paper - percentile(0.001);
  const inkLevel = paper - Math.max(50, textContrast * 0.5);
  let ink = 0;
  for (let v = 0; v < Math.max(0, Math.floor(inkLevel)); v++) ink += hist[v];
  return { paper, textContrast, inkRatio: Number((ink / gray.length).toFixed(4)) };
}

export function evaluateMetrics(m: ImageQualityMetrics): string[] {
  const reasons: string[] = [];
  if (Math.min(m.width, m.height) < QUALITY_LIMITS.minShortSide) {
    reasons.push('دقة الصورة ضعيفة جدًا، صوّر الورقة من مسافة أقرب أو بكاميرا أوضح');
  }
  if (m.paper < QUALITY_LIMITS.minPaper) {
    reasons.push('الصورة مظلمة جدًا، صوّرها في إضاءة أفضل');
  }
  if (m.inkRatio < QUALITY_LIMITS.minInkRatio) {
    reasons.push('لا تظهر في الصورة كتابة، تأكد أنك صوّرت الورقة الصحيحة');
    return reasons;
  }
  if (m.textContrast < QUALITY_LIMITS.minTextContrast) {
    reasons.push('الكتابة باهتة وغير ظاهرة، قلل الإضاءة الزائدة أو ابعد الفلاش');
  }
  if (m.blur > QUALITY_LIMITS.maxBlur) {
    reasons.push('الصورة مهزوزة أو غير واضحة، ثبّت الموبايل وأعد التصوير');
  }
  return reasons;
}

export async function analyzeImage(filePath: string): Promise<ImageQualityResult> {
  try {
    const base = sharp(filePath, { failOn: 'error' }).rotate();
    const meta = await base.metadata();
    const width = meta.autoOrient?.width || meta.width || 0;
    const height = meta.autoOrient?.height || meta.height || 0;
    if (!width || !height) {
      return { ok: false, reasons: ['تعذر قراءة الصورة، تأكد أنها صورة سليمة'], metrics: null };
    }

    const { data, info } = await sharp(filePath, { failOn: 'error' })
      .rotate()
      .resize({
        width: QUALITY_LIMITS.analyzeLongSide,
        height: QUALITY_LIMITS.analyzeLongSide,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const gray = new Uint8Array(data.buffer, data.byteOffset, info.width * info.height);
    const metrics: ImageQualityMetrics = {
      width,
      height,
      ...grayStats(gray),
      blur: Number(blurScore(gray, info.width, info.height).toFixed(3)),
    };
    const reasons = evaluateMetrics(metrics);
    return { ok: reasons.length === 0, reasons, metrics };
  } catch {
    return {
      ok: false,
      reasons: ['الملف تالف أو صيغته غير مدعومة، ارفع صورة JPG أو PNG'],
      metrics: null,
    };
  }
}

export type RejectedImage = { index: number; name: string; reasons: string[] };

export async function validateUploadedImages(
  files: Array<{ path: string; originalname: string }>,
): Promise<RejectedImage[]> {
  const rejected: RejectedImage[] = [];
  const seen = new Map<string, number>();
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const reasons: string[] = [];
    try {
      const hash = crypto.createHash('sha1').update(await fs.promises.readFile(file.path)).digest('hex');
      const dup = seen.get(hash);
      if (dup != null) reasons.push(`الصورة مكررة (نفس الصورة رقم ${dup + 1})`);
      else seen.set(hash, i);
    } catch {
      // the quality check below reports unreadable files
    }
    const quality = await analyzeImage(file.path);
    reasons.push(...quality.reasons);
    if (reasons.length) rejected.push({ index: i, name: file.originalname, reasons });
  }
  return rejected;
}
