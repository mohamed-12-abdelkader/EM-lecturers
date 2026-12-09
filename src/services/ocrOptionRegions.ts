/**
 * Re-reads short / symbolic MCQ options from an enlarged crop of their area.
 *
 * Options like «X», «(Y)، (Z)», «(١) ← (٢) ← (٤)», «٢ن ← ن ← ن» printed right-to-left in
 * a row or 2×2 grid, with circled labels, come out of page-level OCR in the wrong order
 * and the model cannot fix them. OCR of just that area, enlarged, returns one cell per
 * option in visual (left-to-right) order — a markdown table, a LaTeX row split by
 * \quad, or plain lines — which is enough to rebuild the printed order: rows top →
 * bottom, cells right → left, and each cell's atoms reversed into reading order.
 *
 * Runs only on photographed/scanned pages and only for questions with such options; any
 * doubt (cell count ≠ option count, no stem found) leaves the question as it was.
 */
import sharp from 'sharp';
import { getMistralConfig } from '../config/mistral';
import type { MistralExtractedQuestion } from '../types/mistralQuestionExtraction';
import { logger } from '../utils';
import { fetchWithRetry } from '../utils/fetchWithRetry';
import { cleanOptionLabel, detectLabelScheme, labelAt } from '../utils/optionLabels';
import type { MistralOcrPage, MistralOcrResult } from './mistralOcr';
import {
  fixOptionReadingOrder,
  isParentheticalChoice,
  isRtlSymbolSequence,
  normalizeForMatch,
  optionSimilarity,
  optionsArePositioned,
} from './ocrOptionLayout';
import type { PageRaster } from './ocrPageRaster';
import { cropRasterToJpegDataUri } from './ocrFigureCrop';

type Box = { x0: number; y0: number; x1: number; y1: number };

const ARABIC_WORD = /[ء-غف-ي]{2,}/;
/** Garbled circled-letter labels OCR leaves next to options. */
const LABEL_JUNK = /[Ⓐ-Ⓩⓐ-ⓩ①-⑳⓪⊕⊖⊗⊙⬇⬆●○◯⬜▢□■]|\((?:[a-z]|J)\)/g;

/** Short option that is symbols, not words: «X», «(٢)», «Z، X», «(١) فقط», «٢ن ← ن». */
export function isShortSymbolOption(text: string): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (/^\(?\s*(?:[A-Za-z]|[0-9٠-٩]{1,2})\s*\)?$/.test(t)) return true;
  if (/^(?:\(?[A-Za-z0-9٠-٩]\)?\s*فقط|فقط\s*\(?[A-Za-z0-9٠-٩]\)?)$/.test(t)) return true;
  if (/[←]/.test(t) || /(?:^|\s)[٠-٩0-9]?\s?ن(?:\s|$)/.test(t)) return true;
  if (isParentheticalChoice(t)) return true;
  return isRtlSymbolSequence(t.replace(/→/g, '←'), true);
}

function blockBox(b: {
  top_left_x?: number;
  top_left_y?: number;
  bottom_right_x?: number;
  bottom_right_y?: number;
}): Box | null {
  if (
    b.top_left_x == null ||
    b.top_left_y == null ||
    b.bottom_right_x == null ||
    b.bottom_right_y == null
  ) {
    return null;
  }
  return { x0: b.top_left_x, y0: b.top_left_y, x1: b.bottom_right_x, y1: b.bottom_right_y };
}

/** OCR block that starts this question (best match of its opening words). */
export function findStemBlock(page: MistralOcrPage, q: MistralExtractedQuestion): Box | null {
  const stem = [q.prompt_text, q.question_text].filter(Boolean).join(' ');
  const words = normalizeForMatch(stem)
    .split(' ')
    .filter((w) => w.length > 1);
  if (words.length < 2) return null;
  // The last sentence is the actual question line of a multi-part stem («(٢) أي …»).
  const tail = words.slice(-8).join(' ');
  let best: Box | null = null;
  let bestScore = 0;
  for (const block of page.blocks ?? []) {
    if (block.type === 'image' || block.type === 'table') continue;
    const box = blockBox(block);
    if (!box) continue;
    const score = optionSimilarity(tail, String(block.content ?? ''));
    if (score > bestScore) {
      best = box;
      bestScore = score;
    }
  }
  return bestScore >= 0.55 ? best : null;
}

/**
 * One option cell of a re-read. `labelAtEnd` / `labelAtStart`: where OCR left the
 * garbled circled label. A label at the end means the cell was transcribed left-to-right
 * (visual order) and must be reversed; at the start, or missing, it is in reading order.
 */
export type RegionCell = { text: string; labelAtEnd: boolean; labelAtStart: boolean };

const LABEL_MARK =
  /\\textcircled\s*(?:\{[^}]*\}|\S)|[Ⓐ-Ⓩⓐ-ⓩ①-⑳⓪⊕⊖⊗⊙⬇⬆●○◯⬜▢□■]|\\text\s*\{\s*\((?:[A-Za-z]|⊕|⊖)\)\s*\}|\((?:[a-z]|J)\)/g;

function labelPosition(raw: string): { end: boolean; start: boolean } {
  const s = raw.trim();
  let end = false;
  let start = false;
  for (const m of s.matchAll(LABEL_MARK)) {
    const at = m.index ?? 0;
    if (at + m[0].length >= s.length * 0.7) end = true;
    if (at <= s.length * 0.3) start = true;
  }
  // «ن2ن» / «ن21» as last atom: the label was read as an extra «ن» or digit.
  const atoms = s.split(/←|\\leftarrow/).map((a) => a.replace(/\s+/g, ''));
  const last = atoms[atoms.length - 1] ?? '';
  const first = atoms[0] ?? '';
  if (/^ن[0-9٠-٩]ن$|^ن[0-9٠-٩][0-9٠-٩]$/.test(last)) end = true;
  if (atoms.length > 1 && /^ن[0-9٠-٩]ن$|^[0-9٠-٩]ن[0-9٠-٩]$/.test(first)) start = true;
  return { end: end && !start, start: start && !end };
}

/** Cells of OCR output, row by row, each row in visual (left → right) order. */
export function parseRegionCells(markdown: string): RegionCell[][] {
  const rows: RegionCell[][] = [];
  const clean = (s: string) =>
    s
      .replace(/\\[[\]()]/g, ' ')
      .replace(/\\textcircled\s*(?:\{[^}]*\}|\S)/g, ' ')
      // «\text{ (I) }» next to an option is its circled label, not content.
      .replace(/\\text\s*\{\s*\((?:[A-Za-z]|⊕|⊖)\)\s*\}/g, ' ')
      .replace(/\\(?:text|mathrm|textbf)\s*\{([^}]*)\}/g, '$1')
      .replace(/\\text\s+/g, ' ')
      .replace(/\\(?:cdot|cdotp)/g, '،')
      .replace(/\\(?:leftarrow|longleftarrow|gets)/g, '←')
      .replace(/\\(?:rightarrow|longrightarrow|to)/g, '→')
      .replace(/\\[,;!:]|\\(?:left|right)|\\ /g, ' ')
      .replace(/[{}$]/g, ' ')
      .replace(LABEL_JUNK, ' ')
      .replace(/\(\s*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const cell = (raw: string): RegionCell | null => {
    const text = clean(raw);
    if (!text) return null;
    const pos = labelPosition(raw);
    return { text, labelAtEnd: pos.end, labelAtStart: pos.start };
  };
  const push = (raws: string[]) => {
    const cells = raws.map(cell).filter((c): c is RegionCell => !!c);
    // «فقط» on its own belongs to the option on its right (visual order).
    const merged: RegionCell[] = [];
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].text === 'فقط' && i + 1 < cells.length) {
        merged.push({ ...cells[i + 1], text: `فقط ${cells[i + 1].text}` });
        i++;
      } else {
        merged.push(cells[i]);
      }
    }
    if (merged.length) rows.push(merged);
  };

  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('|')) {
      if (/^\|[\s|:-]+\|?$/.test(line)) continue;
      push(line.split('|').slice(1, -1));
      continue;
    }
    if (/\\begin\{array\}/.test(line)) {
      const body = line.replace(/.*\\begin\{array\}\{[^}]*\}/, '').replace(/\\end\{array\}.*/, '');
      for (const r of body.split('\\\\')) push(r.split('&'));
      continue;
    }
    if (/\\q?quad/.test(line)) {
      push(line.split(/\\q?quad/));
      continue;
    }
    push(line.split(/\s{3,}/));
  }
  return rows;
}

/**
 * Reading-order text of one cell: «ن ٢ ن» → «٢ن», «·» → «،», «١)» → «(١)», atoms
 * reversed when the cell was transcribed left-to-right.
 */
export function cellReadingText(cell: string, visual = true): string {
  let t = cell
    .replace(/[·•]/g, '،')
    .replace(/\s*،\s*/g, '، ')
    .replace(/\s*←\s*/g, ' ← ')
    .replace(/\s*→\s*/g, ' ← ')
    .trim();
  const arabicDigit = (d: string) =>
    '٠١٢٣٤٥٦٧٨٩'[Number(d.replace(/[٠-٩]/g, (x) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(x))))];
  // «ن ٢ ن», «ن2ن» → «٢ن» (OCR splits the circled «٢ن» around its digit).
  t = t.replace(/(?:ن\s*)?([0-9٠-٩])\s*ن/g, (_m, d: string) => `${arabicDigit(d)}ن`);
  // In a «ن» sequence a bare digit is the option's circled label, not content.
  if (/ن/.test(t) && /←/.test(t)) {
    t = t
      .replace(/(?:^|\s)[0-9٠-٩](?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  t = t
    .split(' ')
    .map((tok) => {
      if (/^[0-9٠-٩]{1,2}\)$/.test(tok)) return `(${tok}`;
      if (/^\([0-9٠-٩]{1,2}$/.test(tok)) return `${tok})`;
      if (/^[ن0-9٠-٩]+$/.test(tok) && /ن/.test(tok)) {
        const digit = tok.match(/[0-9٠-٩]/)?.[0];
        return digit ? `${arabicDigit(digit)}ن` : 'ن';
      }
      return tok;
    })
    .join(' ');
  if (visual) return fixOptionReadingOrder(t, null, true);
  // Reading order already: only an option starting with «فقط» was mis-ordered.
  const onlyFirst = t.match(/^فقط\s+(.+)$/u);
  return onlyFirst ? `${onlyFirst[1].trim()} فقط` : t;
}

type Shape = { arrow: boolean };

function shapeOf(text: string): Shape {
  return { arrow: /[←→]/.test(text) };
}

/**
 * Options rebuilt from cells, in printed order (rows top → bottom, right → left). Cells
 * must have the same shape as the options being replaced (arrow chains ↔ arrow chains),
 * which drops figure captions and headings caught in the crop.
 */
export function optionsFromCells(
  rows: RegionCell[][],
  expected: number,
  like: string[] = [],
): string[] | null {
  const shapes = like.map(shapeOf);
  const wantArrow = shapes.length > 0 && shapes.filter((x) => x.arrow).length > shapes.length / 2;
  const symbolRows = rows
    .map((r) =>
      r.filter(
        (c) =>
          !ARABIC_WORD.test(c.text.replace(/فقط/g, '')) &&
          normalizeForMatch(c.text) &&
          (shapes.length === 0 || shapeOf(c.text).arrow === wantArrow),
      ),
    )
    .filter((r) => r.length > 0);
  const reading = (c: RegionCell) =>
    cellReadingText(c.text, c.labelAtEnd || (!c.labelAtStart && !/[←]/.test(c.text)));
  let texts = symbolRows.flatMap((r) => [...r].reverse().map(reading));
  if (texts.length > expected) {
    // OCR repeated options (a wide table repeats a cell in visual and reading order):
    // keep the first of each, in visual row order, then read each row right to left.
    const seen = new Set<string>();
    texts = symbolRows.flatMap((r) => {
      const kept = r.filter((c) => {
        const key = normalizeForMatch(reading(c));
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return [...kept].reverse().map(reading);
    });
  }
  if (texts.length !== expected) return null;
  // A read that makes options identical lost information — do not trust it.
  if (new Set(texts.map((t) => normalizeForMatch(t))).size < texts.length - 1) return null;
  return texts;
}

type RegionRead = {
  markdown: string;
  /** Image boxes OCR found in the crop, in crop pixels. */
  images: Map<string, Box>;
};

/** Close-up reads fire many small OCR calls: at most a few at once (provider rate limit). */
const MAX_REGION_CALLS = 6;
let activeRegionCalls = 0;
const regionQueue: Array<() => void> = [];
async function withRegionSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeRegionCalls >= MAX_REGION_CALLS) {
    await new Promise<void>((resolve) => regionQueue.push(resolve));
  }
  activeRegionCalls++;
  try {
    return await run();
  } finally {
    activeRegionCalls--;
    regionQueue.shift()?.();
  }
}

function ocrImage(jpeg: Buffer): Promise<RegionRead | null> {
  return withRegionSlot(() => ocrImageNow(jpeg));
}

async function ocrImageNow(jpeg: Buffer): Promise<RegionRead | null> {
  const { apiKey, apiBaseUrl, ocrModel } = getMistralConfig();
  if (!apiKey) return null;
  const response = await fetchWithRetry(
    `${apiBaseUrl}/ocr`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ocrModel,
        document: {
          type: 'image_url',
          image_url: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        },
      }),
    },
    // Optional close-up check: give up fast, the earlier read stays.
    { label: 'option-region-ocr', timeoutMs: 30000, retries: 1 },
  );
  if (!response.ok) return null;
  const json = (await response.json()) as {
    pages?: Array<{
      markdown?: string;
      images?: Array<{
        id?: string;
        top_left_x?: number;
        top_left_y?: number;
        bottom_right_x?: number;
        bottom_right_y?: number;
      }>;
    }>;
  };
  const page = json.pages?.[0];
  if (!page) return null;
  const images = new Map<string, Box>();
  for (const im of page.images ?? []) {
    const box = blockBox(im);
    if (im.id && box) images.set(im.id, box);
  }
  return { markdown: page.markdown ?? '', images };
}

/** Image cells of a re-read («![img-0.jpeg](img-0.jpeg)»), rows top → bottom, right → left. */
export function imageCellsInPrintedOrder(markdown: string): string[] {
  const ids: string[] = [];
  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('|') || /^\|[\s|:-]+\|?$/.test(line)) continue;
    const cells = line.split('|').slice(1, -1);
    const rowIds = cells
      .map((c) => c.match(/!\[[^\]]*\]\(([^)]+)\)/)?.[1])
      .filter((id): id is string => !!id);
    ids.push(...rowIds.reverse());
  }
  return ids;
}

/** Crop of an OCR-coords box from the page raster, enlarged for OCR. */
type Crop = { jpeg: Buffer; left: number; top: number; scale: number };

async function cropForOcr(
  raster: Buffer,
  box: Box,
  page: MistralOcrPage,
  maxScale = 3,
  border = 0,
  pad = 4,
): Promise<Crop | null> {
  const meta = await sharp(raster).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  const sx = W / (page.dimensions?.width || W);
  const sy = H / (page.dimensions?.height || H);
  const left = Math.max(0, Math.floor(box.x0 * sx) - pad);
  const top = Math.max(0, Math.floor(box.y0 * sy) - pad);
  const width = Math.min(W - left, Math.ceil((box.x1 - box.x0) * sx) + 2 * pad);
  const height = Math.min(H - top, Math.ceil((box.y1 - box.y0) * sy) + 2 * pad);
  if (width < 16 || height < 8) return null;
  const scale = Math.min(maxScale, Math.max(1, 1600 / width));
  const jpeg = await sharp(raster)
    .extract({ left, top, width, height })
    .resize({ width: Math.round(width * scale), kernel: 'lanczos3' })
    .flatten({ background: '#ffffff' })
    // A white margin keeps OCR from treating a tight one-line crop as a table.
    .extend({ top: border, bottom: border, left: border, right: border, background: '#ffffff' })
    .jpeg({ quality: 92 })
    .toBuffer();
  const s = Math.round(width * scale) / width;
  return { jpeg, left: left - border / s, top: top - border / s, scale: s };
}

/** A picture OCR found in a crop, cut from the full-resolution page raster. */
async function cutFromRaster(raster: Buffer, crop: Crop, box: Box): Promise<string | null> {
  const pad = 3;
  const area = {
    x0: crop.left + box.x0 / crop.scale - pad,
    y0: crop.top + box.y0 / crop.scale - pad,
    x1: crop.left + box.x1 / crop.scale + pad,
    y1: crop.top + box.y1 / crop.scale + pad,
  };
  return cropRasterToJpegDataUri(raster, area);
}

/**
 * Option area: below this question's stem and above the next one, over the blocks that
 * look like its options. When OCR folded the options into a picture, the lower part of
 * that picture.
 */
function optionArea(
  page: MistralOcrPage,
  stem: Box,
  nextStemTop: number | null,
  options: string[],
): Box | null {
  const bottom = nextStemTop ?? page.dimensions?.height ?? stem.y1 + 200;
  if (bottom - stem.y1 < 6) return null;
  const inRange = (b: Box | null): b is Box => !!b && b.y0 >= stem.y1 - 2 && b.y1 <= bottom + 2;
  const union = (boxes: Box[]) =>
    boxes.reduce((u, b) => ({
      x0: Math.min(u.x0, b.x0),
      y0: Math.min(u.y0, b.y0),
      x1: Math.max(u.x1, b.x1),
      y1: Math.max(u.y1, b.y1),
    }));
  const optionLike = (page.blocks ?? [])
    .filter((b) => b.type === 'text' || b.type === 'list')
    .filter((b) => {
      const content = String(b.content ?? '');
      if (b.type === 'list') return true;
      if (/[ⓐ-ⓩⓘ①-⑳]/.test(content)) return true;
      return options.some((o) => optionSimilarity(o, content) >= 0.34);
    })
    .map(blockBox)
    .filter(inRange);
  if (optionLike.length > 0) return union(optionLike);
  const pictures = (page.blocks ?? [])
    .filter((b) => b.type === 'image')
    .map(blockBox)
    .filter(inRange);
  if (pictures.length > 0) {
    const pic = union(pictures);
    return { ...pic, y0: pic.y1 - (pic.y1 - pic.y0) * 0.4 };
  }
  return null;
}

/**
 * One box per option inside the option area, in printed order (rows top → bottom, cells
 * right → left), from page-OCR block positions. Null unless the count matches exactly.
 */
function optionCellBoxes(
  page: MistralOcrPage,
  area: Box,
  expected: number,
  arrows: boolean,
): Box[] | null {
  const cells = (page.blocks ?? [])
    .filter((b) => b.type === 'text' || b.type === 'list')
    .filter((b) => !arrows || /[←→]|\\(?:left|right)arrow/.test(String(b.content ?? '')))
    .map(blockBox)
    .filter((b): b is Box => {
      if (!b) return false;
      const cx = (b.x0 + b.x1) / 2;
      const cy = (b.y0 + b.y1) / 2;
      return cx >= area.x0 && cx <= area.x1 && cy >= area.y0 && cy <= area.y1;
    });
  if (cells.length !== expected) return null;
  const lineH = Math.max(6, ...cells.map((c) => c.y1 - c.y0));
  const rows: Box[][] = [];
  for (const c of [...cells].sort((a, b) => a.y0 + a.y1 - (b.y0 + b.y1))) {
    const row = rows.find((r) => Math.abs(r[0].y0 + r[0].y1 - (c.y0 + c.y1)) / 2 < lineH * 0.6);
    if (row) row.push(c);
    else rows.push([c]);
  }
  return rows.flatMap((r) => r.sort((a, b) => b.x1 - a.x1));
}

/** Items of an arrow chain («(١) ← (٢)») as a sorted key, to compare chains. */
function chainItems(text: string): string | null {
  const atoms = text
    .split(/[←→]/)
    .map((a) => normalizeForMatch(a))
    .filter(Boolean);
  if (atoms.length < 2 || new Set(atoms).size < atoms.length) return null;
  return [...atoms].sort().join('|');
}

/** Same chains (order of options aside): two independent reads that agree. */
export function sameChains(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const key = (list: string[]) => list.map((t) => normalizeForMatch(t)).sort().join('\n');
  const items = [...a, ...b].map(chainItems);
  return key(a) === key(b) && items.every((k) => k && k === items[0]);
}

/**
 * Each arrow-chain option cut from the page as a picture (with its circled label), in
 * printed order. Used when the small digits of a low-resolution photo cannot be read
 * with confidence: the picture shows exactly what is printed.
 */
async function cutChainCells(
  raster: Buffer,
  page: MistralOcrPage,
  area: Box,
  expected: number,
): Promise<string[] | null> {
  const boxes = optionCellBoxes(page, area, expected, true);
  if (!boxes) return null;
  const meta = await sharp(raster).metadata();
  const W = page.dimensions?.width ?? meta.width ?? area.x1;
  const H = page.dimensions?.height ?? meta.height ?? area.y1;
  const sx = (meta.width ?? W) / W;
  const sy = (meta.height ?? H) / H;
  const padX = Math.max(4, W * 0.016);
  const cuts = await Promise.all(
    boxes.map(async (box, k) => {
      // Widen to catch the circled label, but not into the next cell of the row.
      const neighbours = boxes.filter((o, j) => j !== k && o.y0 < box.y1 && o.y1 > box.y0);
      const leftLimit = Math.max(
        0,
        ...neighbours.filter((o) => o.x1 <= box.x0 + 2).map((o) => (o.x1 + box.x0) / 2),
      );
      const rightLimit = Math.min(
        W,
        ...neighbours.filter((o) => o.x0 >= box.x1 - 2).map((o) => (o.x0 + box.x1) / 2),
      );
      // Rows of chains sit a few pixels apart: stop halfway to the row above / below.
      const above = boxes.filter((o) => o.y1 <= box.y0 + 2).map((o) => (o.y1 + box.y0) / 2);
      const below = boxes.filter((o) => o.y0 >= box.y1 - 2).map((o) => (o.y0 + box.y1) / 2);
      const x0 = Math.max(leftLimit, box.x0 - padX);
      const x1 = Math.min(rightLimit, box.x1 + padX);
      const y0 = Math.max(0, box.y0 - 3, ...above);
      const y1 = Math.min(H, box.y1 + 3, ...below);
      const left = Math.max(0, Math.floor(x0 * sx));
      const top = Math.max(0, Math.floor(y0 * sy));
      const width = Math.min((meta.width ?? 0) - left, Math.ceil((x1 - x0) * sx));
      const height = Math.min((meta.height ?? 0) - top, Math.ceil((y1 - y0) * sy));
      if (width < 16 || height < 8) return null;
      // Small photos: enlarge so the chain stays legible on screen.
      const scale = Math.min(3, Math.max(1, 600 / width));
      const jpeg = await sharp(raster)
        .extract({ left, top, width, height })
        .resize({ width: Math.round(width * scale), kernel: 'lanczos3' })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 90 })
        .toBuffer();
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    }),
  );
  return cuts.every(Boolean) ? (cuts as string[]) : null;
}

/**
 * Two or more options came out identical (OCR read «ميوزي» and «ميتوزي» the same and
 * the model copied it): the duplicated ones take their close-up line reads, provided
 * every line read agrees with the options that were not duplicated.
 */
export function mergeDuplicateReread(
  earlier: string[],
  reread: Array<string | null>,
): string[] | null {
  if (reread.length !== earlier.length) return null;
  const keys = earlier.map((t) => normalizeForMatch(t));
  const duplicated = keys.map((k) => keys.filter((x) => x === k).length > 1);
  if (!duplicated.some(Boolean)) return null;
  if (duplicated.every(Boolean) && new Set(keys).size === 1) return null;
  for (let i = 0; i < earlier.length; i++) {
    const r = reread[i];
    if (duplicated[i] && !r) return null;
    if (!r) continue;
    if (!duplicated[i] && optionSimilarity(earlier[i], r) < 0.6) return null;
    // A duplicated option must still be a variant of what was read, not another text.
    if (duplicated[i] && optionSimilarity(earlier[i], r) < 0.34) return null;
  }
  const merged = earlier.map((t, i) => (duplicated[i] ? reread[i]! : t));
  if (new Set(merged.map((t) => normalizeForMatch(t))).size < merged.length) return null;
  return merged;
}

/** Margin around the option area so OCR sees whole glyphs and labels. */
function padArea(
  page: MistralOcrPage,
  box: Box,
  widthShare: number,
  top: number,
  bottom: number,
): Box {
  const W = page.dimensions?.width ?? box.x1;
  const H = page.dimensions?.height ?? box.y1;
  const px = W * widthShare;
  const py = Math.max(4, (box.y1 - box.y0) * 0.12);
  // Never into the stem above or the next question below: OCR then reads that text and
  // ignores drawn options (circled «٢ن»).
  return {
    x0: Math.max(0, box.x0 - px),
    y0: Math.max(0, top, box.y0 - py),
    x1: Math.min(W, box.x1 + px),
    y1: Math.min(H, bottom, box.y1 + py),
  };
}

type StemRef = { page: MistralOcrPage; box: Box } | null;

function tokens(text: string): string[] {
  return normalizeForMatch(text).split(' ').filter(Boolean);
}

function lcsLength(a: string[], b: string[]): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

/** Word without «ال», tanween / final alif: «الميتوزي» ≈ «ميتوزيًا». */
function wordStem(word: string): string {
  return word.replace(/^(?:وال|بال|لل|ال)/, '').replace(/(?:ا|ًا|اً)$/, '');
}

/**
 * Options where a single misread word changes the meaning: two options that differ by
 * one word (exam distractors «ميوزيًا / ميتوزيًا»), or identical options.
 */
export function hasConfusableOptions(texts: string[]): boolean {
  const toks = texts.map(tokens);
  for (let i = 0; i < toks.length; i++) {
    for (let j = i + 1; j < toks.length; j++) {
      const longest = Math.max(toks[i].length, toks[j].length);
      if (longest === 0) continue;
      if (toks[i].join(' ') === toks[j].join(' ')) return true;
      if (longest === 1) {
        // One-word options: a near spelling («ميوزي / ميتوزي»), not just different words.
        const [a, b] = [wordStem(toks[i][0] ?? ''), wordStem(toks[j][0] ?? '')];
        if (Math.min(a.length, b.length) >= 4 && editDistance(a, b) <= 2) return true;
        continue;
      }
      if (longest - lcsLength(toks[i], toks[j]) <= 1) return true;
    }
  }
  return false;
}

/**
 * Word-level fixes from close-up line reads (each already confirmed at two zoom levels).
 * Only near spellings are replaced («ميوزيًا» → «ميتوزيًا»), word for word, in options
 * the read clearly belongs to; everything else keeps the earlier text.
 */
export function mergeWordFixes(
  earlier: string[],
  readings: Array<string | null>,
  vocabulary: Set<string> = new Set(),
): string[] | null {
  if (readings.length !== earlier.length) return null;
  // A new word must be confirmed: known to the document, or read in two other lines.
  const confirmed = (stem: string, self: number) =>
    vocabulary.has(stem) ||
    readings.filter((r, j) => j !== self && r && tokens(r).some((w) => wordStem(w) === stem))
      .length >= 2;
  let changed = false;
  const merged = earlier.map((text, i) => {
    const read = readings[i];
    if (!read || optionSimilarity(text, read) < 0.6) return text;
    const words = text.split(/\s+/).filter(Boolean);
    const got = read.split(/\s+/).filter(Boolean);
    if (got.length !== words.length) return text;
    return words
      .map((w, k) => {
        const e = normalizeForMatch(w);
        const r = normalizeForMatch(got[k]);
        if (!e || !r || e === r) return w;
        if (editDistance(wordStem(e), wordStem(r)) > 2) return w;
        if (!confirmed(wordStem(r), i)) return w;
        changed = true;
        return got[k];
      })
      .join(' ');
  });
  if (!changed) return null;
  if (new Set(merged.map((t) => normalizeForMatch(t))).size < merged.length) return null;
  return merged;
}

/** Text of a one-line OCR read: no markdown, label or circled-label junk. */
function cleanLineText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[|#$*`]/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/ی/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(LABEL_JUNK, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[(\[]?\s*(?:[أ-ي]|[0-9٠-٩]{1,2}|[a-dA-D])\s*[)\].:-]\s*/u, '')
    .trim();
}

/** One box per option line: one block per option, or one list block split by lines. */
function optionLineBoxes(page: MistralOcrPage, area: Box, expected: number): Box[] | null {
  const cells = optionCellBoxes(page, area, expected, false);
  if (cells) return cells;
  const blocks = (page.blocks ?? []).filter((b) => {
    const box = blockBox(b);
    if (!box || (b.type !== 'text' && b.type !== 'list')) return false;
    const cy = (box.y0 + box.y1) / 2;
    return cy >= area.y0 && cy <= area.y1;
  });
  if (blocks.length !== 1) return null;
  const lines = String(blocks[0].content ?? '')
    .split('\n')
    .filter((l) => l.trim());
  if (lines.length !== expected) return null;
  const box = blockBox(blocks[0])!;
  const h = (box.y1 - box.y0) / expected;
  return lines.map((_, k) => ({ ...box, y0: box.y0 + k * h, y1: box.y0 + (k + 1) * h }));
}

/**
 * Each option line OCR'd on its own, enlarged. A page-level read of a low-resolution
 * photo drops letters («ميتوزي» → «ميوزي»); one line read at 3× and 4× is stable, and a
 * line counts only when both zoom levels give the same text.
 */
async function readOptionLines(
  raster: Buffer,
  page: MistralOcrPage,
  area: Box,
  expected: number,
): Promise<Array<string | null> | null> {
  const boxes = optionLineBoxes(page, area, expected);
  if (!boxes) return null;
  const W = page.dimensions?.width ?? area.x1;
  const H = page.dimensions?.height ?? area.y1;
  const padX = Math.max(4, W * 0.016);
  return Promise.all(
    boxes.map(async (box, k) => {
      const neighbours = boxes.filter((o, j) => j !== k && o.y0 < box.y1 && o.y1 > box.y0);
      const leftLimit = Math.max(
        0,
        ...neighbours.filter((o) => o.x1 <= box.x0 + 2).map((o) => (o.x1 + box.x0) / 2),
      );
      const rightLimit = Math.min(
        W,
        ...neighbours.filter((o) => o.x0 >= box.x1 - 2).map((o) => (o.x0 + box.x1) / 2),
      );
      const above = boxes.filter((o) => o.y1 <= box.y0 + 2).map((o) => (o.y1 + box.y0) / 2);
      const below = boxes.filter((o) => o.y0 >= box.y1 - 2).map((o) => (o.y0 + box.y1) / 2);
      const padded = {
        x0: Math.max(leftLimit, box.x0 - padX),
        y0: Math.max(0, box.y0 - 2, ...above),
        x1: Math.min(rightLimit, box.x1 + padX),
        y1: Math.min(H, box.y1 + 2, ...below),
      };
      const reads = await Promise.all(
        [3, 4].map(async (scale) => {
          const crop = await cropForOcr(raster, padded, page, scale, 30, 0);
          const read = crop ? await ocrImage(crop.jpeg) : null;
          return read ? cleanLineText(read.markdown) : '';
        }),
      );
      if (!reads[0] || normalizeForMatch(reads[0]) !== normalizeForMatch(reads[1])) return null;
      return reads[1];
    }),
  );
}

/**
 * Text options where a misread word flips the meaning (duplicates, one-word distractors):
 * each option line re-read close up. Duplicates take the re-read (mergeDuplicateReread);
 * otherwise only near-spelling word fixes (mergeWordFixes).
 */
async function rereadConfusableOptions(
  q: MistralExtractedQuestion,
  stems: StemRef[],
  i: number,
  rasters: Map<number, PageRaster>,
  vocabulary: Set<string>,
): Promise<MistralExtractedQuestion> {
  const options = q.options ?? [];
  const earlier = options.map((o) => o.text ?? '');
  if (!hasConfusableOptions(earlier)) return q;
  const stem = stems[i];
  if (!stem) return q;
  const nextTop =
    stems
      .slice(i + 1)
      .filter((s) => s && s.page === stem.page && s.box.y0 > stem.box.y0)
      .map((s) => s!.box.y0)[0] ?? null;
  const area = optionArea(stem.page, stem.box, nextTop, earlier);
  if (!area) return q;
  try {
    const readings = await readOptionLines(
      rasters.get(stem.page.index)!.buffer,
      stem.page,
      area,
      options.length,
    );
    if (!readings) return q;
    const deduped = mergeDuplicateReread(earlier, readings) ?? earlier;
    const merged = mergeWordFixes(deduped, readings, vocabulary) ?? deduped;
    if (merged === earlier) return q;
    return { ...q, options: options.map((o, k) => ({ ...o, text: merged[k] })) };
  } catch (error) {
    logger.warn({ err: error, source_number: q.source_number }, 'option line re-read failed');
    return q;
  }
}

const SYMBOL_LETTER = '[ء-غف-ي]';
const PAIR_LABELS = new Set(['ا', 'أ', 'ب', 'ج', 'د', 'ه', 'هـ']);

export type LetterPairRead = {
  pair: [string, string];
  /** `reading`: letters already in reading order; `visual`: left-to-right; `unknown`. */
  order: 'reading' | 'visual' | 'unknown';
};

/**
 * Option made of two single-letter symbols around a slash («س / ص», «ص / ل»): the names
 * of drawn parts. The circled option label may be read as a digit, a letter or glued to
 * the first letter («بص / ل»); where it sits tells the reading order of the read.
 */
export function parseLetterPair(text: string): LetterPairRead | null {
  const raw = String(text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\\textcircled\s*(?:\{[^}]*\}|\S)/g, ' ')
    .replace(/ی/g, 'ي')
    .replace(/ک/g, 'ك')
    .trim();
  const slash = raw.indexOf('/');
  if (slash < 0 || raw.indexOf('/', slash + 1) >= 0) return null;
  const leftRaw = raw.slice(0, slash);
  const rightRaw = raw.slice(slash + 1);
  const junk = /[Ⓐ-Ⓩⓐ-ⓩ①-⑳⓪⊕⊖⊗⊙●○◯()[\].:|\-–]|[0-9٠-٩]/g;
  const letters = (s: string) =>
    s
      .replace(junk, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const left = letters(leftRaw);
  const right = letters(rightRaw);
  if (left.some((t) => new RegExp(`[^${SYMBOL_LETTER.slice(1, -1)}]`, 'u').test(t))) return null;
  if (right.some((t) => new RegExp(`[^${SYMBOL_LETTER.slice(1, -1)}]`, 'u').test(t))) return null;
  const hasMark = (s: string) => /[Ⓐ-Ⓩⓐ-ⓩ①-⑳⓪⊕⊖⊗⊙●○◯]|[0-9٠-٩]/.test(s);
  const flat = (xs: string[]) => xs.flatMap((x) => [...x]);
  const l = flat(left);
  const r = flat(right);

  if (l.length === 1 && r.length === 1) {
    const order = hasMark(leftRaw) ? 'reading' : hasMark(rightRaw) ? 'visual' : 'unknown';
    return { pair: [l[0], r[0]], order };
  }
  // Label letter glued to / next to a symbol: «ب ص / ل» (start) or «ل / ص ب» (end).
  if (l.length === 2 && r.length === 1 && PAIR_LABELS.has(l[0])) {
    return { pair: [l[1], r[0]], order: 'reading' };
  }
  if (l.length === 1 && r.length === 2 && PAIR_LABELS.has(r[1])) {
    return { pair: [l[0], r[0]], order: 'visual' };
  }
  return null;
}

/** Pair in reading order, picking the orientation closest to the earlier read when unsure. */
function orientPair(read: LetterPairRead, earlier: [string, string] | null): [string, string] {
  const [a, b] = read.pair;
  if (read.order === 'reading') return [a, b];
  if (read.order === 'visual') return [b, a];
  if (!earlier) return [a, b];
  const score = (p: [string, string]) => Number(p[0] === earlier[0]) + Number(p[1] === earlier[1]);
  return score([b, a]) > score([a, b]) ? [b, a] : [a, b];
}

/**
 * Close-up reads of «س / ص» options. A page-level read of a small photo confuses similar
 * letters («ص» → «س»); each option is cut out with its circled label, enlarged and read
 * at two zoom levels. A letter changes only when both reads agree on the new pair.
 */
export async function readLetterPairOptions(
  raster: Buffer,
  page: MistralOcrPage,
  area: Box,
  earlier: Array<[string, string]>,
): Promise<Array<[string, string] | null> | null> {
  const expected = earlier.length;
  const boxes = optionCellBoxes(page, area, expected, false);
  if (!boxes) return null;
  const W = page.dimensions?.width ?? area.x1;
  const H = page.dimensions?.height ?? area.y1;
  // The circled label sits beside the text: leave room for it.
  const padX = Math.max(8, W * 0.07);
  return Promise.all(
    boxes.map(async (box, k) => {
      const neighbours = boxes.filter((o, j) => j !== k && o.y0 < box.y1 && o.y1 > box.y0);
      const leftLimit = Math.max(
        0,
        ...neighbours.filter((o) => o.x1 <= box.x0 + 2).map((o) => (o.x1 + box.x0) / 2),
      );
      const rightLimit = Math.min(
        W,
        ...neighbours.filter((o) => o.x0 >= box.x1 - 2).map((o) => (o.x0 + box.x1) / 2),
      );
      const above = boxes.filter((o) => o.y1 <= box.y0 + 2).map((o) => (o.y1 + box.y0) / 2);
      const below = boxes.filter((o) => o.y0 >= box.y1 - 2).map((o) => (o.y0 + box.y1) / 2);
      const padded = {
        x0: Math.max(leftLimit, box.x0 - padX * 0.5),
        y0: Math.max(0, box.y0 - 3, ...above),
        x1: Math.min(rightLimit, box.x1 + padX),
        y1: Math.min(H, box.y1 + 3, ...below),
      };
      const reads = await Promise.all(
        [4, 5].map(async (scale) => {
          const crop = await cropForOcr(raster, padded, page, scale, 30, 0);
          const read = crop ? await ocrImage(crop.jpeg) : null;
          const parsed = read ? parseLetterPair(read.markdown.replace(/\s+/g, ' ')) : null;
          return parsed ? orientPair(parsed, earlier[k]) : null;
        }),
      );
      if (!reads[0] || !reads[1]) return null;
      if (reads[0][0] !== reads[1][0] || reads[0][1] !== reads[1][1]) return null;
      return reads[1];
    }),
  );
}

/** Earlier texts replaced by close-up reads; null when nothing is trustworthy or changed. */
export function mergeLetterPairReads(
  earlier: Array<[string, string]>,
  reads: Array<[string, string] | null>,
): Array<[string, string]> | null {
  if (reads.length !== earlier.length) return null;
  let changed = false;
  const merged = earlier.map((pair, i) => {
    const read = reads[i];
    if (!read) return pair;
    if (read[0] === pair[0] && read[1] === pair[1]) return pair;
    // Another pair altogether is a misread of the crop, not a fix of one letter.
    const shared = Number(read[0] === pair[0]) + Number(read[1] === pair[1]);
    const sameSet = [...read].sort().join() === [...pair].sort().join();
    if (shared === 0 && !sameSet) return pair;
    changed = true;
    return read;
  });
  if (!changed) return null;
  const keys = merged.map((p) => p.join('/'));
  // A read that makes options identical lost information.
  if (new Set(keys).size < keys.length) return null;
  return merged;
}

async function rereadLetterPairs(
  q: MistralExtractedQuestion,
  earlier: Array<[string, string]>,
  stems: StemRef[],
  i: number,
  rasters: Map<number, PageRaster>,
): Promise<MistralExtractedQuestion> {
  const stem = stems[i];
  if (!stem) return q;
  const options = q.options ?? [];
  const nextTop =
    stems
      .slice(i + 1)
      .filter((s) => s && s.page === stem.page && s.box.y0 > stem.box.y0)
      .map((s) => s!.box.y0)[0] ?? null;
  const area = optionArea(
    stem.page,
    stem.box,
    nextTop,
    options.map((o) => o.text ?? ''),
  );
  if (!area) return q;
  try {
    const reads = await readLetterPairOptions(
      rasters.get(stem.page.index)!.buffer,
      stem.page,
      area,
      earlier,
    );
    if (!reads) return q;
    const merged = mergeLetterPairReads(earlier, reads);
    if (!merged) return q;
    return {
      ...q,
      options: options.map((o, k) => ({ ...o, text: `${merged[k][0]} / ${merged[k][1]}` })),
    };
  } catch (error) {
    logger.warn({ err: error, source_number: q.source_number }, 'letter-pair option re-read failed');
    return q;
  }
}

/**
 * For questions on photographed pages whose options are short symbols, re-reads the
 * options from an enlarged crop and replaces them when the read is complete.
 */
export async function refineSymbolOptionsFromRegions(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  rasters: Map<number, PageRaster> | undefined,
): Promise<MistralExtractedQuestion[]> {
  if (!rasters || rasters.size === 0) return questions;
  const scanned = ocr.pages.filter((p) => p.scanned && rasters.has(p.index));
  if (scanned.length === 0) return questions;

  // Label style most questions use (أ ب ج د in Arabic exams): a question the model
  // labelled «1–4» from badges it could not read gets the same style when rebuilt.
  const schemes = questions.map((q) => detectLabelScheme((q.options ?? []).map((o) => o.label)));
  const arabicShare = schemes.filter((x) => x === 'arabic').length / Math.max(1, schemes.filter(Boolean).length);
  const schemeFor = (q: MistralExtractedQuestion) => {
    const own = detectLabelScheme((q.options ?? []).map((o) => o.label)) ?? 'arabic';
    return own === 'digit' && arabicShare >= 0.6 ? 'arabic' : own;
  };

  // Word stems of the whole document, other than the options being re-read.
  const vocabulary = new Set<string>();
  for (const text of [
    ...questions.flatMap((q) => [q.question_text, q.prompt_text, q.intro_text]),
    ...ocr.pages.map((p) => p.markdown),
  ]) {
    for (const w of tokens(String(text ?? ''))) vocabulary.add(wordStem(w));
  }

  // Stem block of every question (page + box), to bound each option area.
  const stems = questions.map((q) => {
    for (const page of scanned) {
      const box = findStemBlock(page, q);
      if (box) return { page, box };
    }
    return null;
  });

  const jobs = questions.map(async (q, i) => {
    const options = q.options ?? [];
    if (options.length < 2 || options.some((o) => o.image_id)) return q;
    const letterPairs = options.map((o) => {
      const read = parseLetterPair(o.text ?? '');
      return read ? orientPair(read, null) : null;
    });
    if (letterPairs.every((p): p is [string, string] => !!p)) {
      return rereadLetterPairs(q, letterPairs, stems, i, rasters);
    }
    if (!options.some((o) => isShortSymbolOption(o.text ?? ''))) {
      return rereadConfusableOptions(q, stems, i, rasters, vocabulary);
    }
    // Already placed from OCR positions — nothing to re-read, except chains (arrows, «ن»):
    // page-level OCR often garbles them, and the re-read is checked against them anyway.
    const chains = options.some(
      (o) => /[←→]/.test(o.text ?? '') || /(?:^|\s)[٠-٩0-9]?\s?ن(?:\s|$)/.test(o.text ?? ''),
    );
    if (!chains && optionsArePositioned(q, ocr)) return q;
    const stem = stems[i];
    if (!stem) return q;
    const nextTop =
      stems
        .slice(i + 1)
        .filter((s) => s && s.page === stem.page && s.box.y0 > stem.box.y0)
        .map((s) => s!.box.y0)[0] ?? null;
    const rawArea = optionArea(
      stem.page,
      stem.box,
      nextTop,
      options.map((o) => o.text ?? ''),
    );
    if (!rawArea) return q;
    try {
      // OCR of a small crop varies with its exact size: try other framings if needed.
      let texts: string[] | null = null;
      let pictures: string[] | null = null;
      const arrowChains =
        options.filter((o) => /[←→]/.test(o.text ?? '')).length > options.length / 2;
      for (const [widthShare, maxScale] of [
        [0.03, 3],
        [0.1, 2.4],
        [0.1, 3],
      ] as const) {
        const crop = await cropForOcr(
          rasters.get(stem.page.index)!.buffer,
          padArea(stem.page, rawArea, widthShare, stem.box.y1 + 1, (nextTop ?? Infinity) - 1),
          stem.page,
          maxScale,
        );
        if (!crop) continue;
        const read = await ocrImage(crop.jpeg);
        if (!read) continue;
        // Options that are drawings (circled «٢ن» chains): OCR sees one picture per option.
        const imageIds = imageCellsInPrintedOrder(read.markdown);
        if (imageIds.length === options.length && imageIds.every((id) => read.images.has(id))) {
          const raster = rasters.get(stem.page.index)!.buffer;
          const cut = await Promise.all(
            imageIds.map((id) => cutFromRaster(raster, crop, read.images.get(id)!)),
          );
          if (cut.every(Boolean)) {
            pictures = cut as string[];
            break;
          }
        }
        texts = optionsFromCells(
          parseRegionCells(read.markdown),
          options.length,
          options.map((o) => o.text ?? ''),
        );
        if (texts) break;
      }
      // Arrow chains of small digits: keep text only when the re-read and the earlier
      // options agree; otherwise show each option as printed.
      if (!pictures && arrowChains) {
        const earlierTexts = options.map((o) => o.text ?? '');
        if (!texts || !sameChains(texts, earlierTexts)) {
          pictures = await cutChainCells(
            rasters.get(stem.page.index)!.buffer,
            stem.page,
            rawArea,
            options.length,
          );
          if (pictures) texts = null;
        }
      }
      if (pictures) {
        const scheme = schemeFor(q);
        const images = pictures.map((dataUri, k) => ({
          image_id: `q${q.number}-option-${k + 1}.jpeg`,
          page_index: stem.page.index,
          image_type: 'choice_option',
          short_description: 'رسم الاختيار كما في الصفحة',
          image_base64: dataUri,
        }));
        // A marked answer survives only when the option count is unchanged and the earlier
        // option at that index carried the very label the rebuilt option gets.
        const oldAnswer = q.correct_answer_index;
        const keepAnswer =
          oldAnswer != null &&
          images.length === options.length &&
          cleanOptionLabel(options[oldAnswer]?.label) !== '' &&
          cleanOptionLabel(options[oldAnswer]?.label) === cleanOptionLabel(labelAt(oldAnswer, scheme));
        return {
          ...q,
          options: images.map((img, k) => ({
            label: labelAt(k, scheme),
            text: '',
            image_id: img.image_id,
          })),
          question_images: [
            ...(q.question_images ?? []),
            ...images,
          ] as MistralExtractedQuestion['question_images'],
          // Otherwise the old answer index referred to options that were misread.
          correct_answer_index: keepAnswer ? oldAnswer : null,
          correct_answer: keepAnswer ? labelAt(oldAnswer!, scheme) : null,
        };
      }
      if (!texts) return q;
      // The re-read fixes order and direction; it must agree with what was read before
      // (e.g. «١» misread as «I» is rejected), unless the earlier options were broken.
      const earlier = options.map((o) => o.text ?? '');
      const earlierBroken = new Set(earlier.map((t) => normalizeForMatch(t))).size < earlier.length;
      const agrees = texts.every((t) => earlier.some((e) => optionSimilarity(t, e) >= 0.5));
      if (!agrees && !earlierBroken) return q;
      const scheme = schemeFor(q);
      const oldAnswer = q.correct_answer_index;
      const answerText = oldAnswer != null ? (options[oldAnswer]?.text ?? '') : '';
      const rebuilt = texts.map((text, k) => ({
        label:
          cleanOptionLabel(options[k]?.label) && detectLabelScheme(options.map((o) => o.label))
            ? labelAt(k, scheme)
            : labelAt(k, 'arabic'),
        text,
      }));
      let answer: number | null = null;
      if (answerText) {
        const scored = rebuilt.map((o, k) => ({ k, s: optionSimilarity(o.text, answerText) }));
        scored.sort((a, b) => b.s - a.s);
        if (scored[0]?.s >= 0.99 && (scored[1]?.s ?? 0) < 0.99) answer = scored[0].k;
      }
      return {
        ...q,
        options: rebuilt,
        correct_answer_index: answer,
        correct_answer:
          answer != null
            ? rebuilt[answer].label
            : oldAnswer != null
              ? null
              : (q.correct_answer ?? null),
      };
    } catch (error) {
      logger.warn({ err: error, source_number: q.source_number }, 'option region re-read failed');
      return q;
    }
  });
  return Promise.all(jobs);
}
