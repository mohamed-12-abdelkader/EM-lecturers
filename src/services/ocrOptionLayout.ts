/**
 * Puts MCQ options in their printed order using OCR block positions.
 *
 * Arabic exam pages print options right-to-left in rows or 2×2 grids. When the labels
 * are small circled letters (ⓐ ⓑ …), OCR loses them and the models then guess the
 * order — often left-to-right. Mistral OCR does return a positioned block per option
 * (or per column / row) on many pages, so the order can be computed: rows top → bottom,
 * right → left inside a row.
 *
 * Also fixes the reading direction of short right-to-left symbol options such as
 * «(٢)، (٤)», «(X) فقط» or «(١) ← (٢) ← (٣)», which OCR and the model transcribe in
 * visual (left-to-right) order.
 */
import type { MistralExtractedQuestion } from '../types/mistralQuestionExtraction';
import { cleanOptionLabel, detectLabelScheme, labelAt, labelRank } from '../utils/optionLabels';
import type { MistralOcrPage, MistralOcrResult } from './mistralOcr';

type Box = { x0: number; y0: number; x1: number; y1: number };

export type OptionItem = {
  page: number;
  text: string;
  /** Item box in OCR page coords (whole block for inline/row items). */
  box: Box;
  /** Order inside a block when several options share one block (logical order). */
  inlineIndex: number;
  blockId: string;
  /** Arabic letter label OCR printed for this item (أ, ب, …) — trustworthy order. */
  ocrLabel: string | null;
  /** Item position on the page is known (own block, inline order, or list line). */
  positioned: boolean;
};

const ARABIC_LETTER = /[ء-غف-ي]/;
const LABEL_MARK =
  /(?:^|\s)(?:[ⓐ-ⓩⓘ①-⑳⓪]|\(([أابجدهـ])\)|([أابجده])\)|[0-9٠-٩]{1,2}[).]|[-•*])(?=\s|$)/gu;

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

/** Splits «١) البراميسوم (ب) فطر الخميرة (ج) الأميبا» into labelled pieces. */
function splitInlineOptions(line: string): Array<{ text: string; label: string | null }> {
  const marks: Array<{ index: number; end: number; label: string | null }> = [];
  for (const m of line.matchAll(LABEL_MARK)) {
    const start = (m.index ?? 0) + (m[0].startsWith(' ') ? 1 : 0);
    const letter = m[1] ?? m[2] ?? null;
    marks.push({
      index: start,
      end: (m.index ?? 0) + m[0].length,
      label: letter ? cleanOptionLabel(letter) : null,
    });
  }
  if (marks.length === 0) return [{ text: line.trim(), label: null }];
  const out: Array<{ text: string; label: string | null }> = [];
  const head = line.slice(0, marks[0].index).trim();
  if (head) out.push({ text: head, label: null });
  marks.forEach((mark, i) => {
    const text = line
      .slice(mark.end, i + 1 < marks.length ? marks[i + 1].index : line.length)
      .trim();
    if (text) out.push({ text, label: mark.label });
  });
  return out;
}

/** Typical text line height on the page (median single-line text block height). */
function lineHeight(page: MistralOcrPage): number {
  const hs = (page.blocks ?? [])
    .filter((b) => b.type === 'text' && !String(b.content ?? '').includes('\n'))
    .map((b) => (b.bottom_right_y ?? 0) - (b.top_left_y ?? 0))
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  return hs.length ? hs[Math.floor(hs.length / 2)] : 18;
}

/** Option-like pieces of text OCR produced on a page, with what is known of their place. */
export function collectOptionItems(page: MistralOcrPage): OptionItem[] {
  const items: OptionItem[] = [];
  const lineH = lineHeight(page);
  (page.blocks ?? []).forEach((block, bi) => {
    if (block.type !== 'text' && block.type !== 'list') return;
    const box = blockBox(block);
    if (!box) return;
    const blockId = `${page.index}:${bi}`;
    const lines = String(block.content ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return;

    if (block.type === 'list' || lines.length > 1) {
      const h = box.y1 - box.y0;
      // One line per item stacked vertically → each item's row is known.
      const vertical = lines.length > 1 && h >= lines.length * lineH * 0.7;
      lines.forEach((line, li) => {
        const parts = splitInlineOptions(line);
        const y0 = vertical ? box.y0 + (li * h) / lines.length : box.y0;
        const y1 = vertical ? box.y0 + ((li + 1) * h) / lines.length : box.y1;
        parts.forEach((part, pi) => {
          items.push({
            page: page.index,
            text: part.text,
            box: { x0: box.x0, y0, x1: box.x1, y1 },
            inlineIndex: pi,
            blockId: vertical ? `${blockId}:${li}` : blockId,
            ocrLabel: part.label && labelRank(part.label, 'arabic') != null ? part.label : null,
            positioned: vertical || lines.length === 1,
          });
        });
      });
      return;
    }

    splitInlineOptions(lines[0]).forEach((part, pi) => {
      items.push({
        page: page.index,
        text: part.text,
        box,
        inlineIndex: pi,
        blockId,
        ocrLabel: part.label && labelRank(part.label, 'arabic') != null ? part.label : null,
        positioned: true,
      });
    });
  });
  return items;
}

/** «① (س) فقط» / «1) (أ)، (ج)» → «(س) فقط» / «(أ)، (ج)». */
export function stripPrintedChoiceIndex(text: string): string {
  return String(text ?? '')
    .replace(/^[①-⑳⓪ⓐ-ⓩ]\s*/, '')
    .replace(/^[0-9٠-٩]{1,2}\s*[).:\-]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A choice whose whole text is bracketed letters/digits, optionally with «فقط».
 * «(س) فقط»، «(أ)، (ج)»، «(١)، (٢) فقط». Not a normal sentence.
 */
export function isParentheticalChoice(text: string): boolean {
  const raw = stripPrintedChoiceIndex(text);
  if (!raw || raw.length > 40) return false;
  const body = raw.replace(/فقط/g, ' ').replace(/\s+/g, ' ').trim();
  if (!body || /[ء-ي]{2,}/u.test(body)) return false;
  const parts = body.split(/\s*[،,]\s*/).filter(Boolean);
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((part) => /^\(\s*[0-9٠-٩أ-ي]\s*\)$/u.test(part));
}

function parentheticalKey(text: string): string {
  return stripPrintedChoiceIndex(text)
    .replace(/فقط/g, '')
    .replace(/[()[\]\s،,]/g, '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

/** «فقط (س)» → «(س) فقط». Does not reverse the letters. */
function normalizeParentheticalChoice(text: string): string {
  let t = stripPrintedChoiceIndex(text);
  const leading = t.match(/^فقط\s+(.+)$/u);
  if (leading) t = `${leading[1].trim()} فقط`;
  return t.replace(/,/g, '،').replace(/\s+/g, ' ').trim();
}

/**
 * The model rewrites symbol choices: «(س)، (ص)» becomes «(أ)، (ب)», and «(١)، (٢) فقط»
 * becomes a permutation of أ/ب/ج/د. When OCR still has the printed lines under the
 * question, those lines replace the model's text. The model's picked answer is cleared
 * because it pointed at the rewritten text.
 */
function parentheticalLines(page: MistralOcrPage): OptionItem[] {
  const items: OptionItem[] = [];
  (page.blocks ?? []).forEach((block, bi) => {
    if (block.type === 'image' || block.type === 'table') return;
    const box = blockBox(block);
    if (!box) return;
    const lines = String(block.content ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const height = box.y1 - box.y0;
    lines.forEach((line, li) => {
      if (!isParentheticalChoice(line)) return;
      const y0 = lines.length > 1 ? box.y0 + (li * height) / lines.length : box.y0;
      const y1 = lines.length > 1 ? box.y0 + ((li + 1) * height) / lines.length : box.y1;
      items.push({
        page: page.index,
        text: line,
        box: { x0: box.x0, y0, x1: box.x1, y1 },
        inlineIndex: 0,
        blockId: `${page.index}:${bi}:${li}`,
        ocrLabel: null,
        positioned: true,
      });
    });
  });
  return items;
}

export function restoreParentheticalOptions(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
): MistralExtractedQuestion[] {
  return questions.map((q, qi) => {
    const options = q.options ?? [];
    if (options.some((o) => o.image_id)) return q;
    const modelTexts = options.map((o) => String(o.text ?? '').trim()).filter(Boolean);
    const modelIsSymbols =
      modelTexts.length === 0 || modelTexts.every((text) => isParentheticalChoice(text));
    if (!modelIsSymbols) return q;

    let band: OptionItem[] | null = null;
    for (const page of ocr.pages) {
      const top = stemBottom(page, q);
      if (top == null) continue;
      const lineH = lineHeight(page);
      const nextTop = questions.slice(qi + 1).reduce<number | null>((found, next) => {
        if (found != null) return found;
        const y = stemBottom(page, next);
        return y != null && y > top ? y : null;
      }, null);
      const lines = parentheticalLines(page).filter((item) => {
        const y = (item.box.y0 + item.box.y1) / 2;
        if (y < top - lineH) return false;
        if (nextTop != null && y >= nextTop - lineH * 0.3) return false;
        return true;
      });
      if (lines.length >= 2 && lines.length <= 5) {
        band = lines;
        break;
      }
    }
    if (!band) return q;

    const printed = [...band].sort((a, b) => a.box.y0 - b.box.y0 || b.box.x0 - a.box.x0);
    const seen = new Set<string>();
    const unique = printed.filter((item) => {
      const key = parentheticalKey(item.text);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length < 2 || unique.length > 5) return q;

    const modelKeys = new Set(modelTexts.map(parentheticalKey));
    const same =
      modelKeys.size === unique.length && unique.every((item) => modelKeys.has(parentheticalKey(item.text)));
    if (same) return q;

    const scheme = detectLabelScheme(options.map((o) => o.label)) ?? 'arabic';
    const restored = unique.map((item, i) => ({
      label: labelAt(i, scheme),
      text: normalizeParentheticalChoice(item.text),
    }));
    return {
      ...q,
      options: restored,
      correct_answer_index: null,
      correct_answer: null,
    };
  });
}

/** Comparable form: no diacritics/tatweel, one alef form, western digits, no brackets. */
export function normalizeForMatch(text: string): string {
  return String(text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ً-ْـ]/g, '')
    .replace(/[أإآا]/g, 'ا')
    .replace(/[ىی]/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[ⓐ-ⓩⓘ①-⑳⓪]/g, ' ')
    .replace(/[()[\]{}«»"'.,،؛:؟?!/\\|←→\-–—_*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokens(text: string): string[] {
  return normalizeForMatch(text).split(' ').filter(Boolean);
}

/** Order-insensitive similarity of two option texts (0–1). */
export function optionSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.length || !tb.length) return 0;
  const bag = new Map<string, number>();
  for (const t of tb) bag.set(t, (bag.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of ta) {
    const n = bag.get(t) ?? 0;
    if (n > 0) {
      common++;
      bag.set(t, n - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

/**
 * Right-to-left symbol option: only bracketed numbers/letters, single-letter Arabic
 * symbols (ن، س، ص، ع), «٢ن» and separators — no Arabic words, no LTR maths (+ = →).
 */
export function isRtlSymbolSequence(text: string, rtlContext = false): boolean {
  const t = String(text ?? '').trim();
  if (!t || /[+=→<>]/.test(t)) return false;
  // «/» is a fraction or a pair («4/3», «طوليًا / عرضيًا»), never a right-to-left chain.
  if (/\//.test(t)) return false;
  const atoms = t.split(/\s*(?:،|,|←|\s)\s*/).filter(Boolean);
  if (atoms.length < 2) return false;
  const atomOk = (a: string) =>
    /^\(?\s*(?:[0-9٠-٩]{1,3}|[A-Za-z]|[٠-٩0-9]?\s*[نسصعكم]|[٠-٩0-9]{1,2}ن)\s*\)?$/u.test(a);
  if (!atoms.every(atomOk)) return false;
  // Arabic context: Arabic separators, Arabic-Indic digits or Arabic letter symbols in the
  // option, or an Arabic question around it.
  return rtlContext || /[،←٠-٩]/.test(t) || ARABIC_LETTER.test(t);
}

/** Atoms of a symbol sequence and the separators between them. */
function splitAtoms(text: string): { atoms: string[]; seps: string[] } {
  const parts = text.trim().split(/(\s*(?:،|,|←)\s*|\s+)/);
  const atoms: string[] = [];
  const seps: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i].trim()) atoms.push(parts[i].trim());
    } else if (atoms.length > seps.length) {
      seps.push(parts[i]);
    }
  }
  return { atoms, seps: seps.slice(0, Math.max(0, atoms.length - 1)) };
}

function joinAtoms(atoms: string[], seps: string[]): string {
  return atoms
    .map((a, i) => {
      if (i === 0) return a;
      const s = (seps[i - 1] ?? ' ').trim();
      if (!s) return ` ${a}`;
      return s === '،' || s === ',' ? `، ${a}` : ` ${s} ${a}`;
    })
    .join('');
}

/**
 * Reading order for an option text: reverses symbol sequences that were transcribed in
 * visual order and moves a leading «فقط» («only») to the end. `ocrText` (the same option
 * as OCR read it) tells whether the model kept OCR's visual order or already reversed it.
 */
export function fixOptionReadingOrder(
  text: string,
  ocrText?: string | null,
  rtlContext = false,
): string {
  let t = String(text ?? '').trim();
  if (!t) return t;

  // «فقط (X)» → «(X) فقط»: an Arabic option never starts with «فقط».
  const onlyFirst = t.match(/^فقط\s+(.+)$/u);
  if (onlyFirst && !ARABIC_LETTER.test(onlyFirst[1].replace(/[نسصع]/g, ''))) {
    t = `${onlyFirst[1].trim()} فقط`;
  }

  const context =
    rtlContext || (ocrText ? /[،←٠-٩]/.test(ocrText) || ARABIC_LETTER.test(ocrText) : false);
  if (!isRtlSymbolSequence(t, context)) return t;
  const { atoms, seps } = splitAtoms(t);
  if (atoms.length < 2) return t;

  if (ocrText) {
    const o = splitAtoms(ocrText.replace(/[ⓐ-ⓩⓘ①-⑳⓪]/g, ' '));
    const key = (xs: string[]) => xs.map((x) => normalizeForMatch(x)).join('|');
    // The model already turned OCR's visual order around → keep it.
    if (
      o.atoms.length === atoms.length &&
      key([...o.atoms].reverse()) === key(atoms) &&
      key(o.atoms) !== key(atoms)
    ) {
      return t.replace(/,/g, '،');
    }
  }
  return joinAtoms([...atoms].reverse(), [...seps].reverse()).replace(/,/g, '،');
}

type Match = { optIndex: number; item: OptionItem; score: number };

/** Share of tokens in the same order (longest common subsequence) — breaks ties between
 * options with the same words in another order («طوليًا / عرضيًا» vs «عرضيًا / طوليًا»). */
function orderedSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.length || !tb.length) return 0;
  const dp = Array.from({ length: ta.length + 1 }, () => new Array<number>(tb.length + 1).fill(0));
  for (let i = 1; i <= ta.length; i++) {
    for (let j = 1; j <= tb.length; j++) {
      dp[i][j] =
        ta[i - 1] === tb[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[ta.length][tb.length] / Math.max(ta.length, tb.length);
}

/**
 * Best one-to-one assignment of options to OCR items (greedy on similarity). The same
 * option text can appear in another question («نوع الانقسام»): ties go to the item
 * closest below this question's stem.
 */
function matchOptions(
  options: Array<{ text?: string | null }>,
  items: OptionItem[],
  anchorY: number | null,
  lineH: number,
): Match[] | null {
  const pairs: Array<Match & { rank: number }> = [];
  options.forEach((opt, optIndex) => {
    const text = String(opt.text ?? '');
    if (!normalizeForMatch(text)) return;
    items.forEach((item) => {
      const score = optionSimilarity(text, item.text);
      if (score < 0.5) return;
      const cy = (item.box.y0 + item.box.y1) / 2;
      // Below the stem and near it ranks first; items above the stem rank last.
      const distance = anchorY == null ? 0 : cy >= anchorY - lineH ? (cy - anchorY) / lineH : 1000;
      pairs.push({
        optIndex,
        item,
        score,
        rank: score + orderedSimilarity(text, item.text) * 0.05 - Math.min(distance, 1000) * 0.01,
      });
    });
  });
  pairs.sort((a, b) => b.rank - a.rank);
  const usedOpt = new Set<number>();
  const usedItem = new Set<OptionItem>();
  const out: Match[] = [];
  for (const p of pairs) {
    if (usedOpt.has(p.optIndex) || usedItem.has(p.item)) continue;
    usedOpt.add(p.optIndex);
    usedItem.add(p.item);
    out.push(p);
  }
  return out.length === options.length ? out : null;
}

/** Matched items in printed order: rows top → bottom, right → left (RTL) in a row. */
function printedOrder(matches: Match[], lineH: number, rtl: boolean): Match[] | null {
  if (matches.some((m) => !m.item.positioned)) return null;
  // Positions decide, not the labels OCR printed: OCR sometimes invents «أ) … د)» by
  // position, left-to-right, when it cannot read the circled letters.
  const cy = (m: Match) => (m.item.box.y0 + m.item.box.y1) / 2;
  const cx = (m: Match) => (m.item.box.x0 + m.item.box.x1) / 2;
  const sorted = [...matches].sort((a, b) => cy(a) - cy(b));
  const rows: Match[][] = [];
  for (const m of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(cy(m) - cy(row[0])) <= lineH * 0.6) row.push(m);
    else rows.push([m]);
  }
  return rows.flatMap((row) =>
    row.sort((a, b) => {
      if (a.item.blockId === b.item.blockId) return a.item.inlineIndex - b.item.inlineIndex;
      return rtl ? cx(b) - cx(a) : cx(a) - cx(b);
    }),
  );
}

/**
 * The model's text for an option, unless the matched OCR text is clearly better: when the
 * model repeated another option's text (same words, OCR has them in another order), or
 * when the only difference is a bracketed one-letter symbol («(س)» read as «(ص)»).
 */
function preferOcrWhereModelSlipped(text: string, ocrText: string | undefined, duplicated: boolean): string {
  if (!ocrText) return text;
  const ocr = ocrText.replace(/[ⓐ-ⓩⓘ①-⑳⓪]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!ocr) return text;
  if (duplicated && optionSimilarity(text, ocr) >= 0.8) return ocr;
  const symbol = /^\(.\)$/;
  const a = text.split(/\s+/);
  const b = ocr.split(/\s+/);
  if (a.length === b.length && a.length > 1) {
    const diffs = a.map((t, i) => [t, b[i]]).filter(([x, y]) => normalizeForMatch(x) !== normalizeForMatch(y));
    if (diffs.length > 0 && diffs.every(([x, y]) => symbol.test(x) && symbol.test(y))) return ocr;
  }
  return text;
}

/** Bottom of the OCR block holding this question's stem (its last sentence), or null. */
function stemBottom(page: MistralOcrPage, q: MistralExtractedQuestion): number | null {
  const words = normalizeForMatch([q.prompt_text, q.question_text].filter(Boolean).join(' '))
    .split(' ')
    .filter((w) => w.length > 1);
  if (words.length < 2) return null;
  const tail = words.slice(-8).join(' ');
  let best: number | null = null;
  let bestScore = 0;
  for (const block of page.blocks ?? []) {
    if (block.type === 'image' || block.type === 'table' || block.bottom_right_y == null) continue;
    const score = optionSimilarity(tail, String(block.content ?? ''));
    if (score > bestScore) {
      best = block.bottom_right_y;
      bestScore = score;
    }
  }
  return bestScore >= 0.55 ? best : null;
}

type PageItems = { page: MistralOcrPage; items: OptionItem[]; lineH: number };

function pagesWithItems(ocr: MistralOcrResult): PageItems[] {
  return ocr.pages.map((page) => ({
    page,
    items: collectOptionItems(page),
    lineH: lineHeight(page),
  }));
}

/** Matches on the best page, and the printed order when every match is positioned. */
function resolveOrder(
  q: MistralExtractedQuestion,
  pages: PageItems[],
): { matches: Match[]; lineH: number; ordered: Match[] | null } | null {
  const options = q.options ?? [];
  let best: { matches: Match[]; lineH: number } | null = null;
  let bestScore = 0;
  for (const p of pages) {
    const matches = matchOptions(options, p.items, stemBottom(p.page, q), p.lineH);
    if (!matches) continue;
    const score = matches.reduce((s, m) => s + m.score, 0);
    if (score > bestScore) {
      best = { matches, lineH: p.lineH };
      bestScore = score;
    }
  }
  if (!best) return null;
  // Matched items must sit together (one question's option area).
  const ys = best.matches.flatMap((m) => [m.item.box.y0, m.item.box.y1]);
  if (Math.max(...ys) - Math.min(...ys) > best.lineH * 12) return { ...best, ordered: null };
  const scheme = detectLabelScheme(options.map((o) => o.label)) ?? 'arabic';
  const rtl = scheme !== 'latin' && scheme !== 'LATIN' && scheme !== 'roman' && scheme !== 'ROMAN';
  return { ...best, ordered: printedOrder(best.matches, best.lineH, rtl) };
}

/**
 * Own OCR box of each text option (index = option index), when every option is matched to
 * a positioned item on one page and no two options share a box. Null per question else.
 */
export function locateQuestionOptionBoxes(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
): Array<{ page: number; boxes: Box[] } | null> {
  const pages = pagesWithItems(ocr);
  return questions.map((q) => {
    const options = q.options ?? [];
    if (options.length < 2 || options.some((o) => o.image_id)) return null;
    const best = resolveOrder(q, pages);
    if (!best || best.matches.length !== options.length) return null;
    if (best.matches.some((m) => !m.item.positioned)) return null;
    if (new Set(best.matches.map((m) => m.item.page)).size !== 1) return null;
    const boxes: Box[] = [];
    for (const m of best.matches) boxes[m.optIndex] = m.item.box;
    if (boxes.length !== options.length || boxes.some((b) => !b)) return null;
    const keys = new Set(boxes.map((b) => `${b.x0}|${b.y0}|${b.x1}|${b.y1}`));
    if (keys.size !== boxes.length) return null;
    return { page: best.matches[0].item.page, boxes };
  });
}

/** True when every option of the question was placed from OCR positions. */
export function optionsArePositioned(q: MistralExtractedQuestion, ocr: MistralOcrResult): boolean {
  const options = q.options ?? [];
  if (options.length < 2 || options.some((o) => o.image_id)) return false;
  return !!resolveOrder(q, pagesWithItems(ocr))?.ordered;
}

/**
 * Reorders/relabels each question's options by their printed position when every option
 * can be matched to a positioned OCR item, and fixes right-to-left symbol options.
 */
export function applyPrintedOptionOrder(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
): MistralExtractedQuestion[] {
  const pages = pagesWithItems(ocr);

  return restoreParentheticalOptions(questions, ocr).map((q) => {
    const options = q.options ?? [];
    const rtlQuestion = ARABIC_LETTER.test(q.question_text ?? '');
    if (options.length < 2 || options.some((o) => o.image_id)) {
      return {
        ...q,
        options: options.map((o) => ({
          ...o,
          text: fixOptionReadingOrder(o.text ?? '', null, rtlQuestion),
        })),
      };
    }

    const best = resolveOrder(q, pages);

    const ocrTextOf = new Map<number, string>();
    best?.matches.forEach((m) => ocrTextOf.set(m.optIndex, m.item.text));
    const textFixed = options.map((o, i) => ({
      ...o,
      text: preferOcrWhereModelSlipped(
        fixOptionReadingOrder(o.text ?? '', ocrTextOf.get(i), rtlQuestion),
        ocrTextOf.get(i),
        options.some((other, k) => k !== i && normalizeForMatch(other.text ?? '') === normalizeForMatch(o.text ?? '')),
      ),
    }));
    if (!best?.ordered) return { ...q, options: textFixed };
    const ordered = best.ordered;
    const scheme = detectLabelScheme(options.map((o) => o.label)) ?? 'arabic';

    const from = ordered.map((m) => m.optIndex);
    if (from.every((v, i) => v === i)) return { ...q, options: textFixed };

    const reordered = from.map((oldIndex, i) => ({
      ...textFixed[oldIndex],
      label: labelAt(i, scheme),
    }));
    const oldAnswer = q.correct_answer_index;
    const newAnswer = oldAnswer != null && oldAnswer >= 0 ? from.indexOf(oldAnswer) : -1;
    return {
      ...q,
      options: reordered,
      correct_answer_index: newAnswer >= 0 ? newAnswer : null,
      correct_answer: newAnswer >= 0 ? reordered[newAnswer].label : (q.correct_answer ?? null),
    };
  });
}

/**
 * Image options whose captions are known («(١)» … «(٤)»): put them in printed order by
 * matching the captions to positioned OCR items. Texts and images move together; texts
 * are not changed.
 */
export function orderCaptionedImageOptions(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
): MistralExtractedQuestion[] {
  const pages = pagesWithItems(ocr);
  return questions.map((q) => {
    const options = q.options ?? [];
    if (options.length < 2 || !options.every((o) => o.image_id && normalizeForMatch(o.text ?? '')))
      return q;
    const best = resolveOrder(q, pages);
    if (!best?.ordered) return q;
    const from = best.ordered.map((m) => m.optIndex);
    if (from.every((v, i) => v === i)) return q;
    const scheme = detectLabelScheme(options.map((o) => o.label)) ?? 'arabic';
    const reordered = from.map((oldIndex, i) => ({
      ...options[oldIndex],
      label: labelAt(i, scheme),
    }));
    const oldAnswer = q.correct_answer_index;
    const newAnswer = oldAnswer != null && oldAnswer >= 0 ? from.indexOf(oldAnswer) : -1;
    return {
      ...q,
      options: reordered,
      correct_answer_index: newAnswer >= 0 ? newAnswer : null,
      correct_answer: newAnswer >= 0 ? reordered[newAnswer].label : (q.correct_answer ?? null),
    };
  });
}

export { cleanOptionLabel };
