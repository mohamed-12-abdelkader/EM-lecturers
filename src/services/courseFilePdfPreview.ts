import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { FileStorageService } from '../modules/myFiles/services/fileStorage.service';
import { HttpError, logger } from '../utils';
import { renderPdfPages } from './ocrPageRaster';
import type { CourseFileRow } from './courseFiles';

const PREVIEW_DPI = 160;
/** bump to invalidate old clipped/low-quality cached page images */
const PREVIEW_CACHE_VERSION = 'v2';
const PREVIEW_ROOT = path.join(process.cwd(), 'uploads', 'course-pdf-previews');

type PreviewMeta = {
  pageCount: number;
  dpi: number;
  sourceKey: string;
  updatedAt: string;
};

function previewDir(fileId: number): string {
  return path.join(PREVIEW_ROOT, String(fileId));
}

function pagePath(fileId: number, page1Based: number): string {
  return path.join(previewDir(fileId), `${PREVIEW_CACHE_VERSION}-p-${page1Based}.jpg`);
}

function metaPath(fileId: number): string {
  return path.join(previewDir(fileId), 'meta.json');
}

function sourceKeyOf(file: CourseFileRow): string {
  return `${PREVIEW_CACHE_VERSION}|${file.file_key || ''}|${file.file_url || ''}|${file.updated_at || ''}|${file.file_size || ''}|dpi:${PREVIEW_DPI}`;
}

async function readMeta(fileId: number): Promise<PreviewMeta | null> {
  try {
    const raw = await fs.readFile(metaPath(fileId), 'utf8');
    return JSON.parse(raw) as PreviewMeta;
  } catch {
    return null;
  }
}

async function writeMeta(fileId: number, meta: PreviewMeta): Promise<void> {
  await fs.mkdir(previewDir(fileId), { recursive: true });
  await fs.writeFile(metaPath(fileId), JSON.stringify(meta), 'utf8');
}

async function loadPdfBuffer(file: CourseFileRow): Promise<Buffer> {
  try {
    return await FileStorageService.readBuffer(file.file_key || '', file.file_url || '');
  } catch (error) {
    logger.warn({ err: error, fileId: file.id }, 'course PDF preview: readBuffer failed');
    throw new HttpError(404, 'تعذّر قراءة ملف PDF');
  }
}

async function ensureMeta(file: CourseFileRow): Promise<PreviewMeta> {
  const sourceKey = sourceKeyOf(file);
  const existing = await readMeta(file.id);
  if (existing && existing.sourceKey === sourceKey && existing.pageCount > 0) {
    return existing;
  }

  // مصدر تغيّر — امسح الكاش القديم
  await clearCourseFilePdfPreviewCache(file.id);

  const pdf = await loadPdfBuffer(file);
  // render page 0 فقط للحصول على عدد الصفحات عبر MuPDF داخل renderPdfPages
  // (نحتاج count أدق — نفتح المستند مباشرة)
  const pageCount = await countPdfPages(pdf);
  if (pageCount < 1) {
    throw new HttpError(422, 'ملف PDF فارغ أو غير صالح');
  }

  const meta: PreviewMeta = {
    pageCount,
    dpi: PREVIEW_DPI,
    sourceKey,
    updatedAt: new Date().toISOString(),
  };
  await writeMeta(file.id, meta);
  return meta;
}

async function countPdfPages(pdf: Buffer): Promise<number> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
    return doc.getPageCount();
  } catch (error) {
    logger.warn({ err: error }, 'pdf-lib page count failed');
    return 0;
  }
}

export async function getCourseFilePdfPreviewMeta(file: CourseFileRow): Promise<{
  pageCount: number;
  dpi: number;
}> {
  const meta = await ensureMeta(file);
  return { pageCount: meta.pageCount, dpi: meta.dpi };
}

export async function getCourseFilePdfPreviewPage(
  file: CourseFileRow,
  page1Based: number,
): Promise<{ buffer: Buffer; contentType: string }> {
  const meta = await ensureMeta(file);
  if (!Number.isInteger(page1Based) || page1Based < 1 || page1Based > meta.pageCount) {
    throw new HttpError(400, 'رقم الصفحة غير صالح');
  }

  const cached = pagePath(file.id, page1Based);
  try {
    const buffer = await fs.readFile(cached);
    if (buffer.length > 0) {
      return { buffer, contentType: 'image/jpeg' };
    }
  } catch {
    // cache miss
  }

  const pdf = await loadPdfBuffer(file);
  const rendered = await renderPdfPages(pdf, [page1Based - 1], PREVIEW_DPI);
  const page = rendered.get(page1Based - 1);
  if (!page?.buffer?.length) {
    throw new HttpError(500, 'تعذّر رسم صفحة PDF');
  }

  const jpeg = await sharp(page.buffer)
    .rotate() // احترام orientation إن وُجد
    .jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toBuffer();

  await fs.mkdir(previewDir(file.id), { recursive: true });
  await fs.writeFile(cached, jpeg).catch((err) => {
    logger.warn({ err, fileId: file.id, page: page1Based }, 'failed to cache PDF preview page');
  });

  return { buffer: jpeg, contentType: 'image/jpeg' };
}

export async function clearCourseFilePdfPreviewCache(fileId: number): Promise<void> {
  const dir = previewDir(fileId);
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch (error) {
    logger.warn({ err: error, fileId }, 'failed to clear PDF preview cache');
  }
}
