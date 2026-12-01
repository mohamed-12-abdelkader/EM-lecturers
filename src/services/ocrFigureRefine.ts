import { logger } from '../utils';
import {
  type Box,
  type PageInk,
  type TextBox,
  bodyTextBoxes,
  boxArea,
  boxFromOcr,
  boxIntersection,
  buildPageInk,
  contentBounds,
  cropRasterToJpegDataUri,
  drawFigureMarks,
  expandBoxOverInk,
  pageStripsJpeg,
  findUncoveredFigures,
  ocrBoxToWork,
  padIntoWhitespace,
  workBoxToOcr,
  workBoxToRaster,
} from './ocrFigureCrop';
import type { MistralOcrImage, MistralOcrPage, MistralOcrResult } from './mistralOcr';
import type { PageRaster } from './ocrPageRaster';

export type MarkedPagePreview = {
  pageIndex: number;
  mime: string;
  base64: string;
  /**
   * 'strip' = enlarged horizontal strip of a photo/scan (top → bottom, for reading the
   * small print); 'marked' = whole page with figure ids drawn.
   */
  kind: 'strip' | 'marked';
};

type Seed = {
  id: string;
  box: Box;
  kind: 'image' | 'table';
  image?: MistralOcrImage;
  tableContent?: string;
};

const FIGURE_SUFFIX = /\.(jpe?g|png|webp|html?)$/i;

/** Inserts a figure placeholder before the first text block that starts below it. */
function insertFigurePlaceholder(page: MistralOcrPage, id: string, figureTop: number): void {
  const placeholder = `![${id}](${id})`;
  const ordered = (page.blocks ?? [])
    .filter((b) => b.type !== 'image' && b.type !== 'table' && b.content && b.top_left_y != null)
    .sort((a, b) => (a.top_left_y ?? 0) - (b.top_left_y ?? 0));
  for (const block of ordered) {
    if ((block.top_left_y ?? 0) < figureTop) continue;
    const head = String(block.content).split('\n')[0].trim().slice(0, 40);
    const pos = head ? page.markdown.indexOf(head) : -1;
    if (pos >= 0) {
      page.markdown = `${page.markdown.slice(0, pos)}${placeholder}\n\n${page.markdown.slice(pos)}`;
      return;
    }
  }
  page.markdown = `${page.markdown.trim()}\n\n${placeholder}`;
}

/** Final crop box in raster px: a small white margin, only over blank paper. */
function cropBox(ink: PageInk, workBox: Box): Box {
  const pad = Math.max(2, Math.round(Math.min(ink.width, ink.height) * 0.006));
  return workBoxToRaster(padIntoWhitespace(ink, workBox, pad), ink);
}

/**
 * Re-crops OCR figures and tables from a high-resolution page raster with label-aware
 * margins, adds figures OCR missed on scanned/photographed pages, and returns a marked
 * preview per page for the vision model.
 *
 * Mutates and returns `ocr`. Pages without a raster are left untouched.
 */
export async function refineOcrFigures(
  ocr: MistralOcrResult,
  rasters: Map<number, PageRaster>,
): Promise<{ ocr: MistralOcrResult; previews: MarkedPagePreview[] }> {
  const previews: MarkedPagePreview[] = [];

  for (const page of ocr.pages) {
    const raster = rasters.get(page.index);
    if (!raster) continue;
    page.scanned = raster.scanned;

    try {
      const ink = await buildPageInk(raster.buffer);
      const toWork = (b: Parameters<typeof boxFromOcr>[0]) => {
        const box = boxFromOcr(b);
        return box ? ocrBoxToWork(box, ink, page.dimensions) : null;
      };

      const blocks = page.blocks ?? [];
      const textBoxes: TextBox[] = [];
      const bodyBlocks: Box[] = [];
      for (const block of blocks) {
        if (block.type === 'image' || block.type === 'table') continue;
        const box = toWork(block);
        if (!box) continue;
        textBoxes.push({ ...box, text: String(block.content ?? '') });
        if (block.type !== 'header' && block.type !== 'footer') bodyBlocks.push(box);
      }

      const seeds: Seed[] = [];
      for (const image of page.images) {
        const box = toWork(image);
        if (box) seeds.push({ id: image.id, box, kind: 'image', image });
      }
      const imageIds = new Set(page.images.map((image) => image.id));
      for (const table of page.tables ?? []) {
        if (imageIds.has(table.id)) continue;
        const box = toWork(table);
        if (box) seeds.push({ id: table.id, box, kind: 'table', tableContent: table.content });
      }

      const bounds = contentBounds(
        ink,
        bodyBlocks,
        seeds.map((s) => s.box),
      );

      const finalBoxes = seeds.map((seed) =>
        expandBoxOverInk(ink, seed.box, {
          blockers: seeds.filter((o) => o !== seed).map((o) => o.box),
          bounds,
          bodyText: bodyTextBoxes(textBoxes, seed.box),
        }),
      );

      const marks: Array<{ id: string; box: Box }> = [];

      for (let i = 0; i < seeds.length; i++) {
        const seed = seeds[i];
        const rasterBox = cropBox(ink, finalBoxes[i]);
        const crop = await cropRasterToJpegDataUri(raster.buffer, rasterBox);
        const ocrBox = workBoxToOcr(finalBoxes[i], ink, page.dimensions);
        marks.push({ id: seed.id, box: rasterBox });
        const coords = {
          top_left_x: Math.round(ocrBox.x0),
          top_left_y: Math.round(ocrBox.y0),
          bottom_right_x: Math.round(ocrBox.x1),
          bottom_right_y: Math.round(ocrBox.y1),
        };

        if (seed.kind === 'image' && seed.image) {
          seed.image.ocr_box = {
            top_left_x: seed.image.top_left_x,
            top_left_y: seed.image.top_left_y,
            bottom_right_x: seed.image.bottom_right_x,
            bottom_right_y: seed.image.bottom_right_y,
          };
          Object.assign(seed.image, coords);
          if (crop) seed.image.image_base64 = crop;
          continue;
        }

        if (!crop) continue;
        page.images.push({
          id: seed.id,
          page_index: page.index,
          ...coords,
          image_base64: crop,
          detected_by: 'table',
          annotation: {
            image_type: 'table',
            short_description: 'جدول من صفحة السؤال',
            summary: seed.tableContent?.slice(0, 500) || 'جدول مرتبط بالسؤال',
            educational_relevance: 'بيانات الجدول لازمة لحل السؤال أو لاختياراته',
            contains_text: true,
            extracted_text: seed.tableContent || null,
          },
        });
      }

      // Figures OCR missed — only where there is no text layer to trust (photos, scans).
      if (raster.scanned) {
        const found = findUncoveredFigures(ink, textBoxes, finalBoxes, bounds);
        let n = 0;
        for (const candidate of found) {
          const grown = expandBoxOverInk(ink, candidate, {
            blockers: finalBoxes,
            bounds,
            bodyText: bodyTextBoxes(textBoxes, candidate),
          });
          if (finalBoxes.some((f) => boxIntersection(f, grown) > boxArea(grown) * 0.3)) continue;
          const rasterBox = cropBox(ink, grown);
          const crop = await cropRasterToJpegDataUri(raster.buffer, rasterBox);
          if (!crop) continue;
          const ocrBox = workBoxToOcr(grown, ink, page.dimensions);
          const id = `p${page.index}-fig-${n++}.jpeg`;
          page.images.push({
            id,
            page_index: page.index,
            top_left_x: Math.round(ocrBox.x0),
            top_left_y: Math.round(ocrBox.y0),
            bottom_right_x: Math.round(ocrBox.x1),
            bottom_right_y: Math.round(ocrBox.y1),
            image_base64: crop,
            detected_by: 'layout',
            annotation: {
              image_type: 'question_figure',
              short_description: 'شكل/رسم في الصفحة لم يحدده OCR — راجع صورة الصفحة المعلّمة',
            },
          });
          insertFigurePlaceholder(page, id, ocrBox.y0);
          marks.push({ id, box: rasterBox });
        }
      }

      // Photos/scans: enlarged strips for reading (option letters in circles, number
      // badges); the marked page for figure ids.
      if (raster.scanned) {
        for (const strip of await pageStripsJpeg(raster.buffer)) {
          previews.push({ pageIndex: page.index, mime: 'image/jpeg', base64: strip.toString('base64'), kind: 'strip' });
        }
      }
      if (marks.length > 0) {
        const preview = await drawFigureMarks(
          raster.buffer,
          marks.map((m) => ({ id: m.id.replace(FIGURE_SUFFIX, ''), box: m.box })),
        );
        previews.push({
          pageIndex: page.index,
          mime: 'image/jpeg',
          base64: preview.toString('base64'),
          kind: 'marked',
        });
      }
    } catch (error) {
      logger.warn(
        { err: error, page: page.index },
        'figure refinement failed for page — keeping OCR crops',
      );
    }
  }

  return { ocr, previews };
}
