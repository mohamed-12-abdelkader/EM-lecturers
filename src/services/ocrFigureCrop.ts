import sharp from 'sharp';

/**
 * Figure cropping for OCR question extraction.
 *
 * Mistral OCR returns tight image boxes that often drop the labels printed next to a
 * figure (أ / ب / ج, axis titles, arrows) or cut a figure that is made of separate
 * parts. It can also miss figures completely on photographed pages. This module works
 * on a page raster and:
 *  - grows each OCR box over adjacent ink (bridging small gaps) so labels and cut parts
 *    are kept, stopping at frame/separator lines and at neighbouring figures;
 *  - finds figure-like ink regions that no OCR box or text block covers;
 *  - crops / stitches regions and draws numbered marks on a page preview for the
 *    vision model.
 */

export type Box = { x0: number; y0: number; x1: number; y1: number };

export type OcrBox = {
  top_left_x?: number;
  top_left_y?: number;
  bottom_right_x?: number;
  bottom_right_y?: number;
};

export type PageDims = { width?: number; height?: number; dpi?: number } | null | undefined;

/** Analysis grid: the page is downscaled so its longest side is about this many px. */
const WORK_MAX_SIDE = 1100;

export type PageInk = {
  /** 1 = ink pixel, row-major, work resolution */
  mask: Uint8Array;
  /** Clearly dark or clearly coloured pixels (no faint show-through). */
  strong: Uint8Array;
  /** Pixels on long horizontal lines (frames, separators, table rules). */
  hRule: Uint8Array;
  /** Pixels on long vertical lines. */
  vRule: Uint8Array;
  width: number;
  height: number;
  /** raster px per work px */
  scale: number;
  rasterWidth: number;
  rasterHeight: number;
};

export function boxFromOcr(b: OcrBox): Box | null {
  if (
    b.top_left_x == null ||
    b.top_left_y == null ||
    b.bottom_right_x == null ||
    b.bottom_right_y == null
  ) {
    return null;
  }
  const box = { x0: b.top_left_x, y0: b.top_left_y, x1: b.bottom_right_x, y1: b.bottom_right_y };
  return box.x1 > box.x0 && box.y1 > box.y0 ? box : null;
}

export function boxArea(b: Box): number {
  return Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
}

export function boxUnion(a: Box, b: Box): Box {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

export function boxIntersection(a: Box, b: Box): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 ? w * h : 0;
}

function scaleBox(b: Box, sx: number, sy: number): Box {
  return { x0: b.x0 * sx, y0: b.y0 * sy, x1: b.x1 * sx, y1: b.y1 * sy };
}

function clampBox(b: Box, w: number, h: number): Box {
  return {
    x0: Math.max(0, Math.min(w, Math.floor(b.x0))),
    y0: Math.max(0, Math.min(h, Math.floor(b.y0))),
    x1: Math.max(0, Math.min(w, Math.ceil(b.x1))),
    y1: Math.max(0, Math.min(h, Math.ceil(b.y1))),
  };
}

/**
 * Builds a binary ink mask at work resolution.
 * Ink = clearly dark, or clearly coloured. Faint show-through from the back of a
 * printed page (light grey) is ignored.
 */
export async function buildPageInk(raster: Buffer): Promise<PageInk> {
  const meta = await sharp(raster).metadata();
  const rasterWidth = meta.width ?? 0;
  const rasterHeight = meta.height ?? 0;
  if (!rasterWidth || !rasterHeight) throw new Error('raster has no size');
  const scale = Math.max(1, Math.max(rasterWidth, rasterHeight) / WORK_MAX_SIDE);
  const width = Math.max(1, Math.round(rasterWidth / scale));
  const height = Math.max(1, Math.round(rasterHeight / scale));
  const { data } = await sharp(raster)
    .resize(width, height, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Background luminance estimate: a bright percentile handles grey-ish photo paper.
  const hist = new Uint32Array(256);
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    hist[Math.round(0.299 * r + 0.587 * g + 0.114 * b)]++;
  }
  let acc = 0;
  let paper = 255;
  const target = width * height * 0.25;
  for (let v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc >= target) {
      paper = v;
      break;
    }
  }
  const darkCut = Math.min(175, paper - 70);

  const mask = new Uint8Array(width * height);
  const strong = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum < darkCut || (sat > 70 && lum < paper - 15)) mask[i] = 1;
    if (lum < paper - 120 || (sat > 110 && lum < paper - 30)) strong[i] = 1;
  }
  return {
    mask,
    strong,
    hRule: markRuns(mask, width, height, 'h', Math.round(width * 0.18)),
    vRule: markRuns(mask, width, height, 'v', Math.round(height * 0.09)),
    width,
    height,
    scale,
    rasterWidth,
    rasterHeight,
  };
}

/** Marks ink pixels that belong to a straight run at least `minRun` long. */
function markRuns(
  mask: Uint8Array,
  W: number,
  H: number,
  dir: 'h' | 'v',
  minRun: number,
): Uint8Array {
  const out = new Uint8Array(W * H);
  const outer = dir === 'h' ? H : W;
  const inner = dir === 'h' ? W : H;
  const at = (o: number, i: number) => (dir === 'h' ? o * W + i : i * W + o);
  for (let o = 0; o < outer; o++) {
    let run = 0;
    for (let i = 0; i <= inner; i++) {
      // Allow one-pixel breaks (anti-aliasing, slight skew in photos).
      const on = i < inner && (mask[at(o, i)] || (i + 1 < inner && mask[at(o, i + 1)] && run > 0));
      if (on) run++;
      else {
        if (run >= minRun) for (let k = i - run; k < i; k++) out[at(o, k)] = 1;
        run = 0;
      }
    }
  }
  return out;
}

/** Converts an OCR box (OCR page coords) into work coords. */
export function ocrBoxToWork(box: Box, ink: PageInk, dims: PageDims): Box {
  const refW = dims?.width && dims.width > 0 ? dims.width : ink.rasterWidth;
  const refH = dims?.height && dims.height > 0 ? dims.height : ink.rasterHeight;
  return scaleBox(box, ink.rasterWidth / refW / ink.scale, ink.rasterHeight / refH / ink.scale);
}

export function workBoxToRaster(box: Box, ink: PageInk): Box {
  return clampBox(scaleBox(box, ink.scale, ink.scale), ink.rasterWidth, ink.rasterHeight);
}

export function workBoxToOcr(box: Box, ink: PageInk, dims: PageDims): Box {
  const refW = dims?.width && dims.width > 0 ? dims.width : ink.rasterWidth;
  const refH = dims?.height && dims.height > 0 ? dims.height : ink.rasterHeight;
  return scaleBox(box, (ink.scale * refW) / ink.rasterWidth, (ink.scale * refH) / ink.rasterHeight);
}

/** Ink pixels on a horizontal line y between x0..x1 (exclusive end). */
function rowInk(ink: PageInk, y: number, x0: number, x1: number, skip?: Uint8Array): number {
  if (y < 0 || y >= ink.height) return 0;
  let n = 0;
  const off = y * ink.width;
  for (let x = Math.max(0, x0); x < Math.min(ink.width, x1); x++) {
    if (skip && skip[off + x]) continue;
    n += ink.mask[off + x];
  }
  return n;
}

function colInk(ink: PageInk, x: number, y0: number, y1: number, skip?: Uint8Array): number {
  if (x < 0 || x >= ink.width) return 0;
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(ink.height, y1); y++) {
    const p = y * ink.width + x;
    if (skip && skip[p]) continue;
    n += ink.mask[p];
  }
  return n;
}

/** Marks the area of the given boxes (work coords) in a page-sized mask. */
function maskFromBoxes(ink: PageInk, boxes: Box[]): Uint8Array {
  const m = new Uint8Array(ink.width * ink.height);
  for (const b of boxes) {
    const c = clampBox(b, ink.width, ink.height);
    for (let y = c.y0; y < c.y1; y++) m.fill(1, y * ink.width + c.x0, y * ink.width + c.x1);
  }
  return m;
}

/** OCR text block with its text, used to tell labels from question text. */
export type TextBox = Box & { text: string };

/**
 * Text blocks that are real question/option text (not a short figure label).
 * Ink inside them never makes a figure grow.
 */
export function bodyTextBoxes(textBoxes: TextBox[], figure: Box, pad = 4): Box[] {
  const near = Math.max(8, Math.min(figure.x1 - figure.x0, figure.y1 - figure.y0) * 0.15);
  const halo = {
    x0: figure.x0 - near,
    y0: figure.y0 - near,
    x1: figure.x1 + near,
    y1: figure.y1 + near,
  };
  return (
    textBoxes
      .filter((t) => {
        // A block mostly inside the figure is part of it (labels OCR grouped together).
        if (boxIntersection(t, figure) > boxArea(t) * 0.6) return false;
        // Short label right next to the figure (axis title, «(أ)», «غدة A»).
        const chars = t.text.replace(/[#*\-\s()[\]]/g, '').length;
        return !(chars <= 10 && boxIntersection(t, halo) > 0);
      })
      // OCR text boxes are a little tighter than the printed glyphs.
      .map((t) => ({ x0: t.x0 - pad, y0: t.y0 - pad, x1: t.x1 + pad, y1: t.y1 + pad }))
  );
}

/**
 * Ink along a line, where a pixel counts if the line or one of its two neighbours has
 * ink there. Thin rules are anti-aliased over 2–3 pixels, so a single row/column is
 * never solid on its own.
 */
function thickLineInk(
  ink: PageInk,
  dir: 'row' | 'col',
  at: number,
  from: number,
  to: number,
): number {
  const { width: W, height: H, mask } = ink;
  let n = 0;
  for (let i = Math.max(0, from); i < Math.min(dir === 'row' ? W : H, to); i++) {
    for (let d = -1; d <= 1; d++) {
      const a = at + d;
      if (dir === 'row' ? a < 0 || a >= H : a < 0 || a >= W) continue;
      if (mask[dir === 'row' ? a * W + i : i * W + a]) {
        n++;
        break;
      }
    }
  }
  return n;
}

/** Long, nearly solid line through this row/column = frame or separator rule. */
function isRuleRow(ink: PageInk, y: number, x0: number, x1: number): boolean {
  const span = x1 - x0;
  if (span <= 0) return false;
  if (thickLineInk(ink, 'row', y, x0, x1) < span * 0.85) return false;
  // Rule lines run past the figure on at least one side.
  const pad = Math.max(6, Math.round(span * 0.08));
  const outside =
    thickLineInk(ink, 'row', y, x0 - pad, x0) + thickLineInk(ink, 'row', y, x1, x1 + pad);
  return outside >= pad * 0.6 || span > ink.width * 0.55;
}

function isRuleCol(ink: PageInk, x: number, y0: number, y1: number): boolean {
  const span = y1 - y0;
  if (span <= 0) return false;
  if (thickLineInk(ink, 'col', x, y0, y1) < span * 0.85) return false;
  const pad = Math.max(6, Math.round(span * 0.08));
  const outside =
    thickLineInk(ink, 'col', x, y0 - pad, y0) + thickLineInk(ink, 'col', x, y1, y1 + pad);
  return outside >= pad * 0.6 || span > ink.height * 0.55;
}

/**
 * OCR boxes sometimes reach a few pixels over the frame drawn around a question. Move
 * such an edge back inside the frame so growth starts from the figure, not the frame.
 */
function clipToEdgeRules(ink: PageInk, box: Box): Box {
  const out = { ...box };
  const w = out.x1 - out.x0;
  const h = out.y1 - out.y0;
  const reachX = Math.max(2, Math.round(w * 0.06));
  const reachY = Math.max(2, Math.round(h * 0.06));
  const solidCol = (x: number) => thickLineInk(ink, 'col', x, out.y0, out.y1) >= h * 0.9;
  const solidRow = (y: number) => thickLineInk(ink, 'row', y, out.x0, out.x1) >= w * 0.9;
  for (let x = out.x0; x < out.x0 + reachX; x++) if (solidCol(x)) out.x0 = x + 2;
  for (let x = out.x1 - 1; x >= out.x1 - reachX; x--) if (solidCol(x)) out.x1 = x - 1;
  for (let y = out.y0; y < out.y0 + reachY; y++) if (solidRow(y)) out.y0 = y + 2;
  for (let y = out.y1 - 1; y >= out.y1 - reachY; y--) if (solidRow(y)) out.y1 = y - 1;
  return out.x1 - out.x0 > w * 0.7 && out.y1 - out.y0 > h * 0.7 ? out : box;
}

export type ExpandOptions = {
  /** Other figures on the page; growth never enters them. */
  blockers?: Box[];
  /** Extra limit on how far each side may move (work px). */
  maxGrow?: number;
  /** Whitespace gap (work px) that still counts as "same figure". */
  gap?: number;
  /** Region the figure must stay inside (e.g. page content area). */
  bounds?: Box;
  /** Question/option text areas: their ink does not make the figure grow. */
  bodyText?: Box[];
  /** Debug hook: called for every growth step. */
  trace?: (side: string, pos: number, inkCount: number) => void;
};

/**
 * Grows a box over adjacent ink until it is surrounded by a whitespace margin.
 * Each side moves independently; the growth is capped so a figure never swallows a
 * whole column of text.
 */
export function expandBoxOverInk(ink: PageInk, start: Box, opts: ExpandOptions = {}): Box {
  const pageMin = Math.min(ink.width, ink.height);
  const gap = Math.max(3, Math.round(opts.gap ?? pageMin * 0.02));
  const bounds = opts.bounds ?? { x0: 0, y0: 0, x1: ink.width, y1: ink.height };
  const w0 = start.x1 - start.x0;
  const h0 = start.y1 - start.y0;
  const maxGrowX = opts.maxGrow ?? Math.max(pageMin * 0.05, w0 * 0.6);
  const maxGrowY = opts.maxGrow ?? Math.max(pageMin * 0.05, h0 * 0.6);
  const blockers = (opts.blockers ?? []).filter(
    (b) => boxIntersection(b, start) < boxArea(b) * 0.5,
  );

  const b = clipToEdgeRules(ink, clampBox(start, ink.width, ink.height));
  const limit = {
    x0: Math.max(bounds.x0, Math.floor(start.x0 - maxGrowX)),
    y0: Math.max(bounds.y0, Math.floor(start.y0 - maxGrowY)),
    x1: Math.min(bounds.x1, Math.ceil(start.x1 + maxGrowX)),
    y1: Math.min(bounds.y1, Math.ceil(start.y1 + maxGrowY)),
  };

  const hitsBlocker = (cand: Box) => blockers.some((o) => boxIntersection(o, cand) > 0);

  // Rows (vertical growth): ignore vertical rule pixels and body text — except in a
  // band right above/below the figure, where labels sit even when OCR's coarse text
  // boxes overlap them. Columns (sideways growth): ignore horizontal rules and all
  // body text.
  const body = opts.bodyText?.length ? maskFromBoxes(ink, opts.bodyText) : null;
  const skipRows = new Uint8Array(ink.vRule);
  const skipCols = new Uint8Array(ink.hRule);
  if (body) {
    const band = Math.round(pageMin * 0.018);
    const sx0 = Math.max(0, Math.floor(start.x0));
    const sx1 = Math.min(ink.width, Math.ceil(start.x1));
    const inBand = (x: number, y: number) =>
      x >= sx0 && x < sx1 && y >= start.y0 - band && y < start.y1 + band;
    for (let p = 0; p < body.length; p++) {
      if (!body[p]) continue;
      skipCols[p] = 1;
      const x = p % ink.width;
      if (!inBand(x, (p - x) / ink.width)) skipRows[p] = 1;
    }
  }

  // Finds the farthest line (within `gap` of the current edge) that has ink.
  const step = (side: 'top' | 'bottom' | 'left' | 'right'): boolean => {
    for (let d = 1; d <= gap; d++) {
      let pos: number;
      let has: number;
      let rule: boolean;
      if (side === 'top') {
        pos = b.y0 - d;
        if (pos < limit.y0) return false;
        has = rowInk(ink, pos, b.x0, b.x1, skipRows);
        rule = has > 0 && isRuleRow(ink, pos, b.x0, b.x1);
      } else if (side === 'bottom') {
        pos = b.y1 - 1 + d;
        if (pos >= limit.y1) return false;
        has = rowInk(ink, pos, b.x0, b.x1, skipRows);
        rule = has > 0 && isRuleRow(ink, pos, b.x0, b.x1);
      } else if (side === 'left') {
        pos = b.x0 - d;
        if (pos < limit.x0) return false;
        has = colInk(ink, pos, b.y0, b.y1, skipCols);
        rule = has > 0 && isRuleCol(ink, pos, b.y0, b.y1);
      } else {
        pos = b.x1 - 1 + d;
        if (pos >= limit.x1) return false;
        has = colInk(ink, pos, b.y0, b.y1, skipCols);
        rule = has > 0 && isRuleCol(ink, pos, b.y0, b.y1);
      }
      if (rule) return false;
      if (has < 2) continue;
      const cand =
        side === 'top'
          ? { ...b, y0: pos }
          : side === 'bottom'
            ? { ...b, y1: pos + 1 }
            : side === 'left'
              ? { ...b, x0: pos }
              : { ...b, x1: pos + 1 };
      if (hitsBlocker(cand)) return false;
      opts.trace?.(side, pos, has);
      Object.assign(b, cand);
      return true;
    }
    return false;
  };

  for (let iter = 0; iter < 4000; iter++) {
    const moved = step('top') || step('bottom') || step('left') || step('right');
    if (!moved) break;
  }
  return retractCutEdges(ink, b, clampBox(start, ink.width, ink.height), gap * 2);
}

/**
 * When a grown edge ends in the middle of ink (slicing the top of the next text line),
 * move it back to the closest blank line — but never inside the original OCR box.
 */
function retractCutEdges(ink: PageInk, box: Box, original: Box, reach: number): Box {
  const b = { ...box };
  const blankRow = (y: number) => rowInk(ink, y, b.x0, b.x1) === 0;
  const blankCol = (x: number) => colInk(ink, x, b.y0, b.y1) === 0;
  // For each side that grew: if ink continues just past the edge (the crop slices
  // through something), step back to the nearest blank line
  // between the original edge and the grown edge. If there is none and the growth was
  // short, the growth only sliced the next line of text — undo it.
  if (b.y1 > original.y1 && b.y1 < ink.height && !blankRow(b.y1)) {
    let fixed = false;
    for (let y = b.y1 - 2; y >= original.y1; y--) {
      if (blankRow(y)) {
        b.y1 = y + 1;
        fixed = true;
        break;
      }
    }
    if (!fixed && b.y1 - original.y1 <= reach) b.y1 = original.y1;
  }
  if (b.y0 < original.y0 && b.y0 > 0 && !blankRow(b.y0 - 1)) {
    let fixed = false;
    for (let y = b.y0 + 1; y <= original.y0; y++) {
      if (blankRow(y)) {
        b.y0 = y;
        fixed = true;
        break;
      }
    }
    if (!fixed && original.y0 - b.y0 <= reach) b.y0 = original.y0;
  }
  if (b.x1 > original.x1 && b.x1 < ink.width && !blankCol(b.x1)) {
    let fixed = false;
    for (let x = b.x1 - 2; x >= original.x1; x--) {
      if (blankCol(x)) {
        b.x1 = x + 1;
        fixed = true;
        break;
      }
    }
    if (!fixed && b.x1 - original.x1 <= reach) b.x1 = original.x1;
  }
  if (b.x0 < original.x0 && b.x0 > 0 && !blankCol(b.x0 - 1)) {
    let fixed = false;
    for (let x = b.x0 + 1; x <= original.x0; x++) {
      if (blankCol(x)) {
        b.x0 = x;
        fixed = true;
        break;
      }
    }
    if (!fixed && original.x0 - b.x0 <= reach) b.x0 = original.x0;
  }
  return b;
}

/** Shrinks a box to the ink it contains (removes empty margins), keeping `pad`. */
export function trimBoxToInk(ink: PageInk, box: Box, pad = 2): Box {
  let { x0, y0, x1, y1 } = clampBox(box, ink.width, ink.height);
  while (y0 < y1 && rowInk(ink, y0, x0, x1) === 0) y0++;
  while (y1 > y0 && rowInk(ink, y1 - 1, x0, x1) === 0) y1--;
  while (x0 < x1 && colInk(ink, x0, y0, y1) === 0) x0++;
  while (x1 > x0 && colInk(ink, x1 - 1, y0, y1) === 0) x1--;
  if (x1 <= x0 || y1 <= y0) return box;
  return clampBox(
    { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad },
    ink.width,
    ink.height,
  );
}

/**
 * Region the page content lives in: union of body text blocks (not header/footer) that
 * do not touch the image border (photos often show the neighbour page, a sticker or
 * the table cloth at the edges).
 */
export function contentBounds(ink: PageInk, textBoxes: Box[], figureBoxes: Box[] = []): Box {
  const edge = Math.max(4, Math.min(ink.width, ink.height) * 0.01);
  const inner = textBoxes.filter(
    (b) =>
      b.x0 > edge &&
      b.y0 > edge &&
      b.x1 < ink.width - edge &&
      b.y1 < ink.height - edge &&
      b.x1 - b.x0 < ink.width * 0.97,
  );
  if (inner.length === 0) return { x0: 0, y0: 0, x1: ink.width, y1: ink.height };
  let u = inner[0];
  for (const b of inner.slice(1)) u = boxUnion(u, b);
  // Small margin only: decorative page borders sit just outside the text area.
  const m = Math.min(ink.width, ink.height) * 0.012;
  u = { x0: u.x0 - m, y0: u.y0 - m, x1: u.x1 + m, y1: u.y1 + m };
  // Figures OCR found always fit (they may sit wider than the text column).
  for (const f of figureBoxes) u = boxUnion(u, f);
  return clampBox(u, ink.width, ink.height);
}

/**
 * Finds figure-like ink regions not covered by OCR text blocks or known figures.
 * Text-block areas are masked out, the rest is dilated and connected components are
 * kept when large enough and not just a frame outline.
 */
export function findUncoveredFigures(
  ink: PageInk,
  textBoxes: Box[],
  knownFigures: Box[],
  bounds: Box,
): Box[] {
  const { width: W, height: H } = ink;
  const free = new Uint8Array(W * H);
  const bx0 = Math.max(0, Math.floor(bounds.x0));
  const by0 = Math.max(0, Math.floor(bounds.y0));
  const bx1 = Math.min(W, Math.ceil(bounds.x1));
  const by1 = Math.min(H, Math.ceil(bounds.y1));
  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) free[y * W + x] = ink.mask[y * W + x];
  }
  const clear = (b: Box, pad: number) => {
    const c = clampBox({ x0: b.x0 - pad, y0: b.y0 - pad, x1: b.x1 + pad, y1: b.y1 + pad }, W, H);
    for (let y = c.y0; y < c.y1; y++) free.fill(0, y * W + c.x0, y * W + c.x1);
  };
  for (const t of textBoxes) clear(t, 1);
  for (const f of knownFigures) clear(f, 3);

  // Remove long rule lines (question frames) before grouping.
  for (let y = 0; y < H; y++) {
    let run = 0;
    for (let x = 0; x <= W; x++) {
      if (x < W && free[y * W + x]) run++;
      else {
        if (run > W * 0.3) free.fill(0, y * W + x - run, y * W + x);
        run = 0;
      }
    }
  }
  for (let x = 0; x < W; x++) {
    let run = 0;
    for (let y = 0; y <= H; y++) {
      if (y < H && free[y * W + x]) run++;
      else {
        if (run > H * 0.2) for (let k = y - run; k < y; k++) free[k * W + x] = 0;
        run = 0;
      }
    }
  }

  // Dilate with a box kernel so strokes of one drawing join up.
  const r = Math.max(2, Math.round(Math.min(W, H) * 0.008));
  const rowDil = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    let count = 0;
    for (let x = -r; x < W + r; x++) {
      const add = x + r;
      const rem = x - r - 1;
      if (add < W && add >= 0) count += free[y * W + add];
      if (rem >= 0 && rem < W) count -= free[y * W + rem];
      if (x >= 0 && x < W && count > 0) rowDil[y * W + x] = 1;
    }
  }
  const dil = new Uint8Array(W * H);
  for (let x = 0; x < W; x++) {
    let count = 0;
    for (let y = -r; y < H + r; y++) {
      const add = y + r;
      const rem = y - r - 1;
      if (add < H && add >= 0) count += rowDil[add * W + x];
      if (rem >= 0 && rem < H) count -= rowDil[rem * W + x];
      if (y >= 0 && y < H && count > 0) dil[y * W + x] = 1;
    }
  }

  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  const out: Box[] = [];
  const minSide = Math.min(W, H) * 0.08;
  for (let start = 0; start < W * H; start++) {
    if (!dil[start] || seen[start]) continue;
    let sp = 0;
    let strongCount = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let x0 = W;
    let y0 = H;
    let x1 = 0;
    let y1 = 0;
    let inkCount = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % W;
      const y = (p - x) / W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      inkCount += free[p];
      if (free[p] && ink.strong[p]) strongCount++;
      const nb = [p - 1, p + 1, p - W, p + W];
      for (const q of nb) {
        if (q < 0 || q >= W * H) continue;
        if ((q === p - 1 && x === 0) || (q === p + 1 && x === W - 1)) continue;
        if (dil[q] && !seen[q]) {
          seen[q] = 1;
          stack[sp++] = q;
        }
      }
    }
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < minSide || bh < minSide) continue;
    const fill = inkCount / (bw * bh);
    if (fill < 0.015) continue;
    // Faint show-through from the back of the sheet is not a figure.
    if (strongCount < inkCount * 0.3 || strongCount < bw * bh * 0.008) continue;
    // Page frame / whole-page clutter.
    if (bw > W * 0.75 && bh > H * 0.6) continue;
    // Wide bands (page headers, ribbons) and thin strips are not figures.
    if (bw / bh > 3.2 || bh / bw > 4.5) continue;
    // Touching the photo border: table cloth, fingers, the neighbour page.
    const edge = Math.max(2, Math.round(Math.min(W, H) * 0.012));
    if (x0 <= edge || y0 <= edge || x1 >= W - 1 - edge || y1 >= H - 1 - edge) continue;
    const comp: Box = { x0, y0, x1: x1 + 1, y1: y1 + 1 };
    // Leftovers around a known figure/table (bullets, number badges) are not a new figure.
    if (knownFigures.some((f) => boxIntersection(f, comp) > boxArea(comp) * 0.3)) continue;
    // Mostly covered by OCR text: it is text OCR already read, not a drawing.
    const textCover = textBoxes.reduce((s, t) => s + boxIntersection(t, comp), 0);
    if (textCover > boxArea(comp) * 0.45) continue;
    // Hollow outline (frame of a question box): almost no ink in the middle.
    const ix0 = Math.round(x0 + bw * 0.2);
    const ix1 = Math.round(x1 - bw * 0.2);
    const iy0 = Math.round(y0 + bh * 0.2);
    const iy1 = Math.round(y1 - bh * 0.2);
    let inner = 0;
    for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) inner += free[y * W + x];
    if (inner < inkCount * 0.12) continue;
    out.push(comp);
  }
  return out;
}

/**
 * OCR sometimes returns one list/text block for a whole page where a diagram sits beside
 * a column of text (diagram left, Arabic question lines right). The block box then covers
 * the diagram, which is therefore never seen as a figure.
 *
 * Text lines are wide, flat ink groups that all end at the same edge (right edge for
 * Arabic). When enough such lines are found and a large strip beside them holds ink that
 * is not part of them, the block is split into the text column and that side region.
 */
export function splitTextColumn(
  ink: PageInk,
  box: Box,
  lineCount: number,
): { lines: Box[]; figures: Box[] } | null {
  const W = ink.width;
  const H = ink.height;
  const b = clampBox(box, W, H);
  const bw = b.x1 - b.x0;
  const bh = b.y1 - b.y0;
  if (lineCount < 4 || bw < W * 0.6 || bh < H * 0.3) return null;

  // Ink grouped horizontally (words of one line join), barely vertically.
  const rx = Math.max(3, Math.round(W * 0.012));
  const rowDil = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    let count = 0;
    for (let x = -rx; x < bw + rx; x++) {
      const add = x + rx;
      const rem = x - rx - 1;
      if (add < bw && add >= 0) count += ink.mask[(b.y0 + y) * W + b.x0 + add];
      if (rem >= 0 && rem < bw) count -= ink.mask[(b.y0 + y) * W + b.x0 + rem];
      if (x >= 0 && x < bw && count > 0) rowDil[y * bw + x] = 1;
    }
  }
  const dil = new Uint8Array(bw * bh);
  for (let x = 0; x < bw; x++) {
    for (let y = 0; y < bh; y++) {
      if (rowDil[y * bw + x] || (y > 0 && rowDil[(y - 1) * bw + x]) || (y + 1 < bh && rowDil[(y + 1) * bw + x])) {
        dil[y * bw + x] = 1;
      }
    }
  }

  const seen = new Uint8Array(bw * bh);
  const stack = new Int32Array(bw * bh);
  const comps: Box[] = [];
  for (let start = 0; start < bw * bh; start++) {
    if (!dil[start] || seen[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let x0 = bw;
    let y0 = bh;
    let x1 = 0;
    let y1 = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % bw;
      const y = (p - x) / bw;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const q of [p - 1, p + 1, p - bw, p + bw]) {
        if (q < 0 || q >= bw * bh) continue;
        if ((q === p - 1 && x === 0) || (q === p + 1 && x === bw - 1)) continue;
        if (dil[q] && !seen[q]) {
          seen[q] = 1;
          stack[sp++] = q;
        }
      }
    }
    comps.push({ x0: b.x0 + x0, y0: b.y0 + y0, x1: b.x0 + x1 + 1, y1: b.y0 + y1 + 1 });
  }

  // Flat, wide groups: lines of text (a line is at most ~8 % of the page tall).
  const isFlat = (c: Box) => {
    const w = c.x1 - c.x0;
    const h = c.y1 - c.y0;
    return h >= 5 && h <= H * 0.08 && w >= h * 3 && w >= W * 0.06;
  };
  const flat = comps.filter(isFlat);
  if (flat.length < Math.max(4, lineCount * 0.4)) return null;

  const tol = W * 0.1;
  const anchored = (edge: 'right' | 'left') => {
    // The widest lines define the margin the column is aligned to.
    const widest = [...flat]
      .sort((a, c) => c.x1 - c.x0 - (a.x1 - a.x0))
      .slice(0, Math.max(3, Math.ceil(flat.length / 3)));
    const ref = widest
      .map((c) => (edge === 'right' ? c.x1 : c.x0))
      .sort((a, c) => a - c)[Math.floor(widest.length / 2)];
    return {
      ref,
      lines: flat.filter((c) => Math.abs((edge === 'right' ? c.x1 : c.x0) - ref) <= tol),
    };
  };
  const rightCol = anchored('right');
  const leftCol = anchored('left');
  const rtl = rightCol.lines.length >= leftCol.lines.length;
  const { lines, ref: margin } = rtl ? rightCol : leftCol;
  if (lines.length < Math.max(4, lineCount * 0.4)) return null;

  // Everything that is not an aligned text line, grouped by proximity: drawings, and
  // text of other columns (a second column of options) which is told apart below.
  const rest = comps.filter(
    (c) =>
      !lines.includes(c) &&
      // Hairlines (page edge, ruled lines) are not part of a drawing.
      !(c.y1 - c.y0 < 5 && c.x1 - c.x0 > (c.y1 - c.y0) * 6),
  );
  const mergeGap = Math.max(8, W * 0.025);
  const near = (a: Box, c: Box) =>
    a.x0 - mergeGap <= c.x1 && c.x0 - mergeGap <= a.x1 && a.y0 - mergeGap <= c.y1 && c.y0 - mergeGap <= a.y1;
  const groups: Array<{ box: Box; parts: Box[] }> = [];
  for (const c of rest) groups.push({ box: c, parts: [c] });
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < groups.length && !merged; i++) {
      for (let j = i + 1; j < groups.length && !merged; j++) {
        if (!near(groups[i].box, groups[j].box)) continue;
        groups[i] = {
          box: boxUnion(groups[i].box, groups[j].box),
          parts: [...groups[i].parts, ...groups[j].parts],
        };
        groups.splice(j, 1);
        merged = true;
      }
    }
  }

  const figures = groups
    .filter((g) => {
      // Ink on the text margin is more text (lines the dilation merged), not a drawing.
      if (rtl ? g.box.x1 >= margin - tol : g.box.x0 <= margin + tol) return false;
      // A stack of flat ink pieces is another column of text.
      const flatParts = g.parts.filter(isFlat).length;
      return !(g.parts.length >= 2 && flatParts >= g.parts.length * 0.8);
    })
    .map((g) => trimBoxToInk(ink, g.box, 2))
    .filter((f) => f.x1 - f.x0 >= W * 0.12 && f.y1 - f.y0 >= H * 0.12)
    .sort((a, c) => boxArea(c) - boxArea(a));
  if (figures.length === 0) return null;
  return { lines, figures };
}

/**
 * Adds up to `pad` work px of margin on each side, but only over blank paper — a margin
 * must not bring back a frame line or the edge of the next text line.
 */
export function padIntoWhitespace(ink: PageInk, box: Box, pad: number): Box {
  const b = clampBox(box, ink.width, ink.height);
  for (let i = 0; i < pad && b.y0 > 0 && rowInk(ink, b.y0 - 1, b.x0, b.x1) === 0; i++) b.y0--;
  for (let i = 0; i < pad && b.y1 < ink.height && rowInk(ink, b.y1, b.x0, b.x1) === 0; i++) b.y1++;
  for (let i = 0; i < pad && b.x0 > 0 && colInk(ink, b.x0 - 1, b.y0, b.y1) === 0; i++) b.x0--;
  for (let i = 0; i < pad && b.x1 < ink.width && colInk(ink, b.x1, b.y0, b.y1) === 0; i++) b.x1++;
  return b;
}

/** Crops a raster region to a JPEG data URI. */
export async function cropRasterToJpegDataUri(raster: Buffer, box: Box): Promise<string | null> {
  const meta = await sharp(raster).metadata();
  const c = clampBox(box, meta.width ?? 0, meta.height ?? 0);
  const width = c.x1 - c.x0;
  const height = c.y1 - c.y0;
  if (width < 8 || height < 8) return null;
  const buf = await sharp(raster)
    .extract({ left: c.x0, top: c.y0, width, height })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function dataUriToBuffer(uri: string): Buffer {
  const m = uri.match(/^data:[^;]+;base64,(.+)$/);
  return Buffer.from(m ? m[1] : uri, 'base64');
}

export type ComposePart = {
  dataUri: string;
  /** Page and box (any consistent coords) used to keep the page layout. */
  page?: number | null;
  box?: Box | null;
};

/**
 * Lays several crops out like they appear on the page: parts whose vertical ranges
 * overlap share a row (right-to-left when `rtl`), rows are stacked top to bottom.
 * Used when a question or an option has more than one picture but can store only one.
 */
export async function composeFiguresDataUri(
  parts: ComposePart[],
  rtl = true,
): Promise<string | null> {
  const loaded = (
    await Promise.all(
      parts.map(async (part, order) => {
        try {
          const buf = dataUriToBuffer(part.dataUri);
          const meta = await sharp(buf).metadata();
          return meta.width && meta.height
            ? {
                buf,
                w: meta.width,
                h: meta.height,
                page: part.page ?? 0,
                box: part.box ?? null,
                order,
              }
            : null;
        } catch {
          return null;
        }
      }),
    )
  ).filter((x): x is NonNullable<typeof x> => x != null);
  if (loaded.length === 0) return null;
  if (loaded.length === 1) {
    const jpg = await sharp(loaded[0].buf)
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 90 })
      .toBuffer();
    return `data:image/jpeg;base64,${jpg.toString('base64')}`;
  }

  // Reading order: page, then top; parts without a box keep their given order.
  loaded.sort(
    (a, b) => a.page - b.page || (a.box && b.box ? a.box.y0 - b.box.y0 : a.order - b.order),
  );
  const rows: Array<typeof loaded> = [];
  for (const item of loaded) {
    const row = rows[rows.length - 1];
    const head = row?.[0];
    const sameRow =
      head &&
      head.page === item.page &&
      head.box &&
      item.box &&
      Math.min(head.box.y1, item.box.y1) - Math.max(head.box.y0, item.box.y0) >
        0.3 * Math.min(head.box.y1 - head.box.y0, item.box.y1 - item.box.y0);
    if (sameRow) row.push(item);
    else rows.push([item]);
  }
  // Known positions: keep the page's own left-to-right placement. Without positions,
  // the first part goes on the reading side (right in RTL).
  for (const row of rows) {
    const placed = row.every((p) => p.box);
    row.sort((a, b) =>
      placed ? a.box!.x0 - b.box!.x0 : rtl ? b.order - a.order : a.order - b.order,
    );
  }

  const gap = 24;
  const rowSizes = rows.map((row) => ({
    w: row.reduce((sum, p) => sum + p.w, 0) + gap * (row.length - 1),
    h: Math.max(...row.map((p) => p.h)),
  }));
  const width = Math.max(...rowSizes.map((r) => r.w));
  const height = rowSizes.reduce((sum, r) => sum + r.h, 0) + gap * (rows.length - 1);
  const composites: sharp.OverlayOptions[] = [];
  let top = 0;
  rows.forEach((row, r) => {
    let left = Math.round((width - rowSizes[r].w) / 2);
    for (const p of row) {
      composites.push({ input: p.buf, left, top: top + Math.round((rowSizes[r].h - p.h) / 2) });
      left += p.w + gap;
    }
    top += rowSizes[r].h + gap;
  });
  const out = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } })
    .composite(composites)
    .jpeg({ quality: 90 })
    .toBuffer();
  return `data:image/jpeg;base64,${out.toString('base64')}`;
}

function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Overlapping horizontal strips of a page, enlarged so small print (option letters in
 * circles, question-number badges, «(٢)ن») is legible to the vision model. Phone photos
 * of a page are often only ~600–700 px wide; at that size such details are a few pixels.
 */
export async function pageStripsJpeg(
  raster: Buffer,
  opts: { targetWidth?: number; maxStrips?: number } = {},
): Promise<Buffer[]> {
  const meta = await sharp(raster).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (!W || !H) return [];
  const targetWidth = opts.targetWidth ?? 1500;
  const maxStrips = opts.maxStrips ?? 4;
  // Wide strips (~0.62 × width tall) with 20% overlap so no line is cut in every strip.
  let bandH = Math.min(H, Math.round(W * 0.62));
  let step = Math.round(bandH * 0.8);
  const needed = H <= bandH ? 1 : Math.ceil((H - bandH) / step) + 1;
  if (needed > maxStrips) {
    bandH = Math.ceil(H / (maxStrips * 0.8 + 0.2));
    step = Math.round(bandH * 0.8);
  }
  const scale = Math.min(3, Math.max(1, targetWidth / W));
  const out: Buffer[] = [];
  for (let top = 0; top < H && out.length < maxStrips; top += step) {
    const h = Math.min(bandH, H - top);
    out.push(
      await sharp(raster)
        .extract({ left: 0, top, width: W, height: h })
        .resize({ width: Math.round(W * scale), kernel: 'lanczos3' })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 88 })
        .toBuffer(),
    );
    if (top + h >= H) break;
  }
  return out;
}

/** Page image for the vision model without marks (JPEG, longest side ≤ `maxSide`). */
export async function pageImageJpeg(raster: Buffer, maxSide = 1600): Promise<Buffer> {
  return sharp(raster)
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * Page preview for the vision model: every candidate figure gets a coloured frame and
 * its id written in a tag, so the model can say which id belongs to which question or
 * option. Output is a JPEG no larger than `maxSide`.
 */
export async function drawFigureMarks(
  raster: Buffer,
  marks: Array<{ id: string; box: Box }>,
  maxSide = 1600,
): Promise<Buffer> {
  const meta = await sharp(raster).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  const s = Math.min(1, maxSide / Math.max(W, H));
  const w = Math.round(W * s);
  const h = Math.round(H * s);
  const colors = [
    '#e6194b',
    '#3cb44b',
    '#4363d8',
    '#f58231',
    '#911eb4',
    '#008080',
    '#9a6324',
    '#800000',
  ];
  const font = Math.max(12, Math.round(Math.max(w, h) * 0.011));
  const rects = marks
    .map((m, i) => {
      const c = colors[i % colors.length];
      const x = Math.round(m.box.x0 * s);
      const y = Math.round(m.box.y0 * s);
      const bw = Math.max(1, Math.round((m.box.x1 - m.box.x0) * s));
      const bh = Math.max(1, Math.round((m.box.y1 - m.box.y0) * s));
      const label = escapeXml(m.id);
      const tw = Math.round(label.length * font * 0.6 + 8);
      // Tag inside the frame's top-left corner so it does not cover nearby text.
      return [
        `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="none" stroke="${c}" stroke-width="3"/>`,
        `<rect x="${x}" y="${y}" width="${tw}" height="${font + 4}" fill="${c}" fill-opacity="0.82"/>`,
        `<text x="${x + 4}" y="${y + font}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${font}" font-weight="bold" fill="#ffffff">${label}</text>`,
      ].join('');
    })
    .join('');
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${rects}</svg>`,
  );
  return sharp(raster)
    .resize(w, h, { fit: 'fill' })
    .flatten({ background: '#ffffff' })
    .composite([{ input: svg, left: 0, top: 0 }])
    .jpeg({ quality: 82 })
    .toBuffer();
}
