/**
 * MCQ option labels as printed in exams: أ/ب/ج/د, 1/2/3/4, a/b/c/d, A/B/C/D, i/ii/iii.
 *
 * Labels are kept in the style the source uses; only cosmetic noise is removed
 * («(أ)», «أ-», «جـ», «١») so they can be ranked and the options put in label order.
 */

export type LabelScheme = 'arabic' | 'digit' | 'latin' | 'LATIN' | 'roman' | 'ROMAN';

const ARABIC_SEQUENCE = ['أ', 'ب', 'ج', 'د', 'هـ', 'و', 'ز', 'ح', 'ط', 'ي'];
const ROMAN_SEQUENCE = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];

const EASTERN_DIGITS: Record<string, string> = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
};

/** «(أ)» «أ-» «جـ» «١)» «A.» → «أ» «ج» «1» «A». Unknown text is returned trimmed. */
export function cleanOptionLabel(raw: unknown): string {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/[٠-٩۰-۹]/g, (d) => EASTERN_DIGITS[d] ?? d);
  // Brackets, dots, dashes, colons around the label; tatweel.
  s = s
    .replace(/^[\s([{<«"'*_\-–—.:|]+|[\s)\]}>»"'*_\-–—.:|،]+$/g, '')
    .replace(/ـ/g, '')
    .trim();
  if (s === 'ا' || s === 'إ' || s === 'آ') return 'أ';
  if (s === 'ه' || s === 'ة') return 'هـ';
  return s;
}

type Ranked = { scheme: LabelScheme; rank: number };

/** Every scheme this (clean) label can belong to, e.g. «i» is latin or roman. */
function rankings(label: string): Ranked[] {
  const out: Ranked[] = [];
  const ar = ARABIC_SEQUENCE.indexOf(label);
  if (ar >= 0) out.push({ scheme: 'arabic', rank: ar });
  if (/^\d{1,2}$/.test(label) && Number(label) >= 1)
    out.push({ scheme: 'digit', rank: Number(label) - 1 });
  if (/^[a-j]$/.test(label)) out.push({ scheme: 'latin', rank: label.charCodeAt(0) - 97 });
  if (/^[A-J]$/.test(label)) out.push({ scheme: 'LATIN', rank: label.charCodeAt(0) - 65 });
  const roman = ROMAN_SEQUENCE.indexOf(label);
  if (roman >= 0) out.push({ scheme: 'roman', rank: roman });
  const ROMAN = ROMAN_SEQUENCE.indexOf(label.toLowerCase());
  if (ROMAN >= 0 && label === label.toUpperCase()) out.push({ scheme: 'ROMAN', rank: ROMAN });
  return out;
}

/** Scheme shared by all labels (roman wins over latin when «ii»/«iii» appear). */
export function detectLabelScheme(labels: string[]): LabelScheme | null {
  const clean = labels.map(cleanOptionLabel).filter(Boolean);
  if (clean.length === 0) return null;
  const order: LabelScheme[] = ['arabic', 'digit', 'roman', 'ROMAN', 'latin', 'LATIN'];
  for (const scheme of order) {
    if (clean.every((l) => rankings(l).some((r) => r.scheme === scheme))) {
      if ((scheme === 'roman' || scheme === 'ROMAN') && !clean.some((l) => l.length > 1)) continue;
      return scheme;
    }
  }
  return null;
}

/** Position of a label in its scheme (أ=0, 1=0, a=0 …), or null when unknown. */
export function labelRank(label: string, scheme?: LabelScheme | null): number | null {
  const r = rankings(cleanOptionLabel(label));
  const hit = scheme ? r.find((x) => x.scheme === scheme) : r[0];
  return hit ? hit.rank : null;
}

/** Label for position `i` in a scheme (used only when a label is missing). */
export function labelAt(i: number, scheme: LabelScheme | null | undefined): string {
  switch (scheme) {
    case 'digit':
      return String(i + 1);
    case 'latin':
      return String.fromCharCode(97 + i);
    case 'LATIN':
      return String.fromCharCode(65 + i);
    case 'roman':
      return ROMAN_SEQUENCE[i] ?? String(i + 1);
    case 'ROMAN':
      return (ROMAN_SEQUENCE[i] ?? String(i + 1)).toUpperCase();
    default:
      return ARABIC_SEQUENCE[i] ?? String(i + 1);
  }
}

/**
 * Cleans labels, fills missing ones in the same scheme, and orders options by label
 * when every label belongs to one scheme without duplicates. Otherwise the given order
 * (the reading order the model returned) is kept.
 *
 * Returns the new options and `from[i]` = old index of new option i, so callers can
 * move `correct_answer_index` along.
 */
export function orderOptionsByLabel<T extends { label?: string | null }>(
  options: T[],
): { options: Array<T & { label: string }>; from: number[] } {
  const cleaned = options.map((o) => cleanOptionLabel(o.label));
  const scheme = detectLabelScheme(cleaned);
  const labelled = options.map((o, i) => ({
    ...o,
    label: cleaned[i] || labelAt(i, scheme),
  }));

  const ranks = labelled.map((o) => (scheme ? labelRank(o.label, scheme) : null));
  const sortable =
    scheme != null && ranks.every((r) => r != null) && new Set(ranks).size === ranks.length;

  const from = labelled.map((_, i) => i);
  if (sortable) from.sort((a, b) => (ranks[a] as number) - (ranks[b] as number));
  return { options: from.map((i) => labelled[i]), from };
}

/** Moves a 0-based answer index through a reorder produced by `orderOptionsByLabel`. */
export function remapAnswerIndex(index: number | null | undefined, from: number[]): number | null {
  if (index == null || index < 0) return null;
  const next = from.indexOf(index);
  return next >= 0 ? next : null;
}
