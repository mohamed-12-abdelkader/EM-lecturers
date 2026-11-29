import sharp from 'sharp';
import { logger } from '../utils';

/** DPI for figure crops: sharp enough for diagrams, small enough to stay fast. */
export const FIGURE_RASTER_DPI = 200;

export type PageRaster = {
  /** PNG/JPEG buffer of the full page. */
  buffer: Buffer;
  /** PDF page with no extractable text (scanned / photographed). Always true for images. */
  scanned: boolean;
};

type MupdfModule = typeof import('mupdf');

let mupdfPromise: Promise<MupdfModule | null> | null = null;

function loadMupdf(): Promise<MupdfModule | null> {
  mupdfPromise ??= import('mupdf').catch((error: unknown) => {
    logger.warn({ err: error }, 'mupdf unavailable — falling back to pdf-to-img for page rasters');
    return null;
  });
  return mupdfPromise;
}

/**
 * Renders the given 0-based PDF pages.
 * MuPDF draws Arabic text with non-embedded fonts correctly; pdf.js (pdf-to-img) drops
 * those glyphs, so it is only a fallback.
 */
export async function renderPdfPages(
  pdf: Buffer,
  pageIndices: number[],
  dpi = FIGURE_RASTER_DPI,
): Promise<Map<number, PageRaster>> {
  const out = new Map<number, PageRaster>();
  const wanted = [...new Set(pageIndices)].filter((i) => i >= 0).sort((a, b) => a - b);
  if (wanted.length === 0) return out;

  const mupdf = await loadMupdf();
  if (mupdf) {
    try {
      const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
      const total = doc.countPages();
      const scale = dpi / 72;
      for (const index of wanted) {
        if (index >= total) continue;
        const page = doc.loadPage(index);
        const pixmap = page.toPixmap(
          mupdf.Matrix.scale(scale, scale),
          mupdf.ColorSpace.DeviceRGB,
          false,
          true,
        );
        const text = page.toStructuredText('preserve-whitespace').asText().replace(/\s+/g, '');
        out.set(index, { buffer: Buffer.from(pixmap.asPNG()), scanned: text.length < 20 });
        pixmap.destroy();
        page.destroy();
      }
      doc.destroy();
      return out;
    } catch (error) {
      logger.warn({ err: error }, 'mupdf render failed — falling back to pdf-to-img');
      out.clear();
    }
  }

  try {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore — pdf-to-img has no bundled types in this project
    const pdfModule = await import('pdf-to-img');
    const doc = await pdfModule.pdf(pdf, { scale: dpi / 72 });
    const last = wanted[wanted.length - 1];
    let index = 0;
    for await (const image of doc) {
      if (wanted.includes(index)) out.set(index, { buffer: image as Buffer, scanned: false });
      if (index >= last) break;
      index++;
    }
  } catch (error) {
    logger.warn({ err: error }, 'Failed to rasterize PDF pages for figure crops');
  }
  return out;
}

/** 0-based PDF pages that have no extractable text (scanned pages). Empty if unknown. */
export async function pdfPagesWithoutText(
  pdf: Buffer,
  pageIndices: number[],
): Promise<Set<number>> {
  const out = new Set<number>();
  const mupdf = await loadMupdf();
  if (!mupdf) return out;
  try {
    const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
    const total = doc.countPages();
    for (const index of new Set(pageIndices)) {
      if (index < 0 || index >= total) continue;
      const page = doc.loadPage(index);
      const text = page.toStructuredText('preserve-whitespace').asText().replace(/\s+/g, '');
      if (text.length < 20) out.add(index);
      page.destroy();
    }
    doc.destroy();
  } catch (error) {
    logger.warn({ err: error }, 'could not read PDF text layer');
  }
  return out;
}

/**
 * Raster for an uploaded photo/scan, oriented like the page OCR saw. When the stored
 * pixels are rotated by EXIF and only the auto-rotated size matches OCR, rotate it.
 */
export async function imageRaster(
  buffer: Buffer,
  ocrDims?: { width?: number; height?: number } | null,
): Promise<PageRaster | null> {
  try {
    const meta = await sharp(buffer).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) return null;
    const ow = ocrDims?.width ?? 0;
    const oh = ocrDims?.height ?? 0;
    const sameRatio = (a: number, b: number) => Math.abs(a - b) < 0.02;
    if (
      ow &&
      oh &&
      (meta.orientation ?? 1) >= 5 &&
      !sameRatio(w / h, ow / oh) &&
      sameRatio(h / w, ow / oh)
    ) {
      return { buffer: await sharp(buffer).rotate().png().toBuffer(), scanned: true };
    }
    return { buffer, scanned: true };
  } catch {
    return null;
  }
}
