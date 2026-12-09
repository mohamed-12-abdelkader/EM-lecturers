/**
 * Detects the answer a teacher marked on a printed page: a pen blob over the option's
 * circle (أ ب ج د), a filled bubble, a scribble. The language model is unreliable on these
 * small marks (it invents them or picks the wrong option), so the marks are measured
 * from the page pixels next to each option instead.
 *
 * Only a clear, single outlier counts: one option whose label zone holds a solid dark
 * blob while no other option's zone does. Anything ambiguous leaves the answer alone.
 */
import sharp from 'sharp';
import { logger } from '../utils';
import type { MistralExtractedQuestion } from '../types/mistralQuestionExtraction';
import { labelAt, detectLabelScheme } from '../utils/optionLabels';
import type { MistralOcrPage, MistralOcrResult } from './mistralOcr';
import { locateQuestionOptionBoxes } from './ocrOptionLayout';
import type { PageRaster } from './ocrPageRaster';

type Box = { x0: number; y0: number; x1: number; y1: number };
type FigurePosition = { page: number; box: Box };

/** Pixels darker than this are pen ink (printed anti-aliased strokes stay lighter). */
const DARK_LEVEL = 90;
/** Coloured pen ink (red / blue / green): saturated and not light. */
const COLOR_SPREAD = 90;
const COLOR_LEVEL = 150;
/** A mark must hold at least this much thick ink, in text-height² (printed strokes hold none). */
const MIN_BLOB = 0.02;
/** Runner-up must score at most this share of the winner. */
const MAX_RUNNER_UP = 0.5;

/** 1 = ink. `dark` is black/dark-blue pen; `colored` adds saturated pen colours. */
type Mask = { data: Uint8Array; width: number; height: number };
type PageInk = { dark: Mask; colored: Mask };

/**
 * Ink thick enough to be a pen mark, in pixels: ink pixels whose whole (2r+1)² square is
 * ink. Printed strokes (letters, circle outlines) are thinner than that and vanish.
 */
export function thickInkArea(
  mask: Mask,
  rect: { x0: number; y0: number; x1: number; y1: number },
  radius: number,
): number {
  const x0 = Math.max(0, Math.floor(rect.x0));
  const y0 = Math.max(0, Math.floor(rect.y0));
  const x1 = Math.min(mask.width, Math.ceil(rect.x1));
  const y1 = Math.min(mask.height, Math.ceil(rect.y1));
  const w = x1 - x0;
  const h = y1 - y0;
  const side = 2 * radius + 1;
  if (w < side || h < side) return 0;
  // Integral image of ink pixels.
  const stride = w + 1;
  const integral = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += mask.data[(y0 + y) * mask.width + x0 + x];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row;
    }
  }
  let count = 0;
  for (let y = 0; y + side <= h; y++) {
    for (let x = 0; x + side <= w; x++) {
      const sum =
        integral[(y + side) * stride + x + side] -
        integral[y * stride + x + side] -
        integral[(y + side) * stride + x] +
        integral[y * stride + x];
      if (sum === side * side) count++;
    }
  }
  return count;
}

/** Index of the single option whose score clearly stands out, else null. */
export function pickMarkedOption(scores: number[]): number | null {
  if (scores.length < 2) return null;
  let top = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[top]) top = i;
  if (scores[top] < MIN_BLOB) return null;
  const runnerUp = Math.max(...scores.filter((_, i) => i !== top));
  if (runnerUp > scores[top] * MAX_RUNNER_UP) return null;
  return top;
}

async function loadInk(raster: Buffer): Promise<PageInk | null> {
  try {
    const { data, info } = await sharp(raster)
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { width, height, channels } = info;
    const dark = new Uint8Array(width * height);
    const colored = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const r = data[i * channels];
      const g = data[i * channels + 1];
      const b = data[i * channels + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (luma < DARK_LEVEL) {
        dark[i] = 1;
        colored[i] = 1;
      } else if (luma < COLOR_LEVEL && Math.max(r, g, b) - Math.min(r, g, b) >= COLOR_SPREAD) {
        colored[i] = 1;
      }
    }
    return { dark: { data: dark, width, height }, colored: { data: colored, width, height } };
  } catch {
    return null;
  }
}

/**
 * Where an option's label (circle / tick) is printed or drawn: the end of its text box on the
 * label side, plus a margin outside it where a hand-drawn tick usually lands.
 */
function labelZone(box: Box, lineH: number, rtl: boolean): Box {
  const h = Math.max(lineH, box.y1 - box.y0);
  return rtl
    ? { x0: box.x1 - h * 1.4, x1: box.x1 + h * 1.0, y0: box.y0 - h * 0.2, y1: box.y1 + h * 0.2 }
    : { x0: box.x0 - h * 1.0, x1: box.x0 + h * 1.4, y0: box.y0 - h * 0.2, y1: box.y1 + h * 0.2 };
}

/** Band under a picture option, where its number/letter is printed. */
function belowFigureZone(box: Box, lineH: number): Box {
  return { x0: box.x0, x1: box.x1, y0: box.y1 - lineH * 2.4, y1: box.y1 + lineH * 0.5 };
}

function scoreZone(mask: Mask, page: MistralOcrPage, zone: Box, lineH: number): number {
  const sx = mask.width / (page.dimensions?.width || mask.width);
  const sy = mask.height / (page.dimensions?.height || mask.height);
  const hPx = lineH * sy;
  // Pen strokes are about 0.2 line-heights thick; printed strokes about 0.1.
  const area = thickInkArea(
    mask,
    { x0: zone.x0 * sx, x1: zone.x1 * sx, y0: zone.y0 * sy, y1: zone.y1 * sy },
    Math.max(1, Math.round(hPx * 0.06)),
  );
  return hPx > 0 ? area / (hPx * hPx) : 0;
}

function medianLineHeight(page: MistralOcrPage): number {
  const hs = (page.blocks ?? [])
    .filter((b) => b.type === 'text' && !String(b.content ?? '').includes('\n'))
    .map((b) => (b.bottom_right_y ?? 0) - (b.top_left_y ?? 0))
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 18;
}
const ARABIC_LETTER = /[ء-غف-ي]/;

/**
 * Sets each question's correct answer from the pen mark printed next to one of its
 * options. Questions without a clear mark keep whatever answer they had — except that a
 * model-guessed answer is never invented here.
 */
export async function applyMarkedAnswers(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  rasters: Map<number, PageRaster> | undefined,
  positions: Map<string, FigurePosition>,
): Promise<MistralExtractedQuestion[]> {
  if (!rasters || rasters.size === 0) return questions;
  const scanned = ocr.pages.filter((p) => p.scanned && rasters.has(p.index));
  if (scanned.length === 0) return questions;

  const located = locateQuestionOptionBoxes(questions, ocr);
  const inks = new Map<number, PageInk | null>();
  const inkOf = async (pageIndex: number) => {
    if (!inks.has(pageIndex)) inks.set(pageIndex, await loadInk(rasters.get(pageIndex)!.buffer));
    return inks.get(pageIndex) ?? null;
  };
  const pageOf = (index: number) => scanned.find((p) => p.index === index) ?? null;

  const out: MistralExtractedQuestion[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const options = q.options ?? [];
    if (options.length < 2) {
      out.push(q);
      continue;
    }
    try {
      let scores: number[] | null = null;

      const found = located[i];
      if (found) {
        const page = pageOf(found.page);
        const ink = page ? await inkOf(page.index) : null;
        if (page && ink) {
          const lineH = medianLineHeight(page);
          const rtl = ARABIC_LETTER.test(q.question_text ?? '');
          scores = found.boxes.map((box) => scoreZone(ink.colored, page, labelZone(box, lineH, rtl), lineH));
        }
      } else if (options.every((o) => o.image_id && positions.has(o.image_id))) {
        const pages = new Set(options.map((o) => positions.get(o.image_id!)!.page));
        const page = pages.size === 1 ? pageOf([...pages][0]) : null;
        const ink = page ? await inkOf(page.index) : null;
        if (page && ink) {
          const lineH = medianLineHeight(page);
          scores = options.map((o) =>
            scoreZone(ink.dark, page, belowFigureZone(positions.get(o.image_id!)!.box, lineH), lineH),
          );
        }
      }
      const marked = scores ? pickMarkedOption(scores) : null;
      if (marked == null) {
        out.push(q);
        continue;
      }
      const scheme = detectLabelScheme(options.map((o) => o.label)) ?? 'arabic';
      out.push({
        ...q,
        correct_answer_index: marked,
        correct_answer: options[marked]?.label || labelAt(marked, scheme),
        correct_answer_inferred: false,
      });
    } catch (error) {
      logger.warn({ err: error, source_number: q.source_number }, 'marked answer detection failed');
      out.push(q);
    }
  }
  return out;
}
