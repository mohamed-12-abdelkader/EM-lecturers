/**
 * Printed question numbers on photographed pages.
 *
 * Number badges («٢٥» in a coloured circle) are small and often cut at the page edge;
 * OCR misreads them and the main extraction call, busy with everything else, copies
 * OCR's guess. A short dedicated vision call on the enlarged page strips reads them
 * reliably. It runs next to the main call, so it adds no waiting time.
 */
import { getMistralConfig } from '../config/mistral';
import type { MistralExtractedQuestion } from '../types/mistralQuestionExtraction';
import { logger } from '../utils';
import { fetchWithRetry } from '../utils/fetchWithRetry';
import { normalizeForMatch, optionSimilarity } from './ocrOptionLayout';

export type PrintedNumber = {
  pageIndex: number;
  number: string;
  part: string | null;
  stem: string;
};

const PROMPT = `هذه شرائح أفقية مكبّرة ومتداخلة من صفحة امتحان واحدة (من الأعلى للأسفل).
لكل سؤال يبدأ في الصفحة أخرج: رقمه المطبوع في الدائرة/المربع الملوّن بجانبه، ورقم السؤال الفرعي إن وُجد
(مثل (١) و(٢) تحت نفس السؤال — كل فرع عنصر مستقل)، وأول 6 كلمات من نصه.
- number بأرقام غربية كما هو مطبوع (مثل "25"). اقرأه من الصورة بدقة، حتى لو كان مقطوعًا جزئيًا عند الحافة.
- part: "1" أو "2"… للفرع، وإلا null. stem: أول 6 كلمات من نص السؤال أو الفرع حرفيًا.
- السؤال الظاهر في شريحتين متداخلتين يُكتب مرة واحدة. تجاهل النص الباهت من خلف الورقة.
أخرج JSON فقط: {"questions":[{"number":"25","part":null,"stem":"..."}]}`;

/** Reads printed numbers from one page's strips (base64 JPEGs). Empty on any failure. */
export async function readPrintedNumbers(
  pageIndex: number,
  strips: string[],
): Promise<PrintedNumber[]> {
  const { apiKey, apiBaseUrl, visionChatModel } = getMistralConfig();
  if (!apiKey || strips.length === 0) return [];
  try {
    const response = await fetchWithRetry(
      `${apiBaseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: visionChatModel,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: PROMPT },
                ...strips.map((b64) => ({
                  type: 'image_url',
                  image_url: `data:image/jpeg;base64,${b64}`,
                })),
              ],
            },
          ],
        }),
      },
      // Runs next to the main call; never worth waiting longer than it.
      { label: 'printed-numbers', timeoutMs: 45000, retries: 1 },
    );
    if (!response.ok) return [];
    const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const parsed = JSON.parse(json.choices?.[0]?.message?.content ?? '{}') as {
      questions?: Array<{ number?: unknown; part?: unknown; stem?: unknown }>;
    };
    return (parsed.questions ?? [])
      .map((q) => ({
        pageIndex,
        number: String(q.number ?? '')
          .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
          .trim(),
        part:
          q.part == null || q.part === ''
            ? null
            : String(q.part).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))),
        stem: String(q.stem ?? ''),
      }))
      .filter((q) => /^\d{1,3}$/.test(q.number) && normalizeForMatch(q.stem))
      .filter((q, i, all) => {
        // The same question seen in two overlapping strips, numbered as parts 1 and 2.
        const twin = all.findIndex(
          (o, k) =>
            k !== i && o.number === q.number && o.part && optionSimilarity(o.stem, q.stem) >= 0.8,
        );
        return twin < 0 || twin > i;
      })
      .map((q, _i, all) => {
        // One leftover «part» and no plain entry: it is the question itself.
        const siblings = all.filter((o) => o.number === q.number && o.part);
        const plain = all.some((o) => o.number === q.number && !o.part);
        return siblings.length === 1 && !plain ? { ...q, part: null } : q;
      });
  } catch (error) {
    logger.warn({ err: error, pageIndex }, 'printed question numbers: read failed');
    return [];
  }
}

/** How well a question's opening matches a printed stem (share of the stem's words found). */
function stemMatch(question: MistralExtractedQuestion, stem: string): number {
  const head = normalizeForMatch(
    [question.prompt_text, question.question_text].filter(Boolean).join(' ').slice(0, 400),
  ).split(' ');
  const words = normalizeForMatch(stem)
    .split(' ')
    .filter((w) => w.length > 1);
  if (words.length === 0) return 0;
  const bag = new Set(head);
  return words.filter((w) => bag.has(w)).length / words.length;
}

/**
 * Sets `source_number` from the printed numbers when they can be matched by stem. Questions
 * keep their order; a sub-part becomes «25-1». Questions between two matched ones get the
 * number in between (20, ?, 22 → 21; ?, 30-2 → 30-1). Unmatched questions otherwise keep
 * what they had.
 */
export function applyPrintedNumbers(
  questions: MistralExtractedQuestion[],
  printed: PrintedNumber[],
): MistralExtractedQuestion[] {
  if (printed.length === 0 || questions.length === 0) return questions;
  const used = new Set<number>();
  const assigned: Array<PrintedNumber | null> = questions.map((q) => {
    let best = -1;
    let bestScore = 0;
    printed.forEach((p, i) => {
      if (used.has(i)) return;
      const score = stemMatch(q, p.stem);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    });
    if (best < 0 || bestScore < 0.6) return null;
    used.add(best);
    return printed[best];
  });
  const matched = assigned.filter(Boolean).length;
  // Too few matches means the read went wrong — keep the original numbers.
  if (matched < Math.ceil(questions.length * 0.5)) return questions;

  const label = (p: { number: string; part: string | null }) =>
    p.part ? `${p.number}-${p.part}` : p.number;
  const inferred: Array<string | null> = assigned.map((p) => (p ? label(p) : null));
  for (let i = 0; i < questions.length; i++) {
    if (inferred[i]) continue;
    const prev = assigned[i - 1];
    const next = assigned[i + 1];
    if (
      next?.part &&
      Number(next.part) > 1 &&
      (!prev || prev.number !== next.number || prev.part)
    ) {
      inferred[i] = `${next.number}-${Number(next.part) - 1}`;
    } else if (
      prev &&
      next &&
      !prev.part &&
      !next.part &&
      Number(next.number) - Number(prev.number) === 2
    ) {
      inferred[i] = String(Number(prev.number) + 1);
    } else if (prev && !prev.part && i === questions.length - 1) {
      const nextNumber = String(Number(prev.number) + 1);
      if (printed.some((p, k) => !used.has(k) && p.number === nextNumber && !p.part))
        inferred[i] = nextNumber;
    }
  }
  // A sub-question group cannot share its number with the plain question before it
  // («2, 2-1, 2-2, 4» → «2, 3-1, 3-2, 4»): the badge digit was misread.
  const base = (v: string | null | undefined) => (v ? Number(String(v).split('-')[0]) : NaN);
  const current = (k: number) => inferred[k] ?? questions[k].source_number ?? null;
  for (let i = 1; i < questions.length; i++) {
    const cur = current(i);
    const prev = current(i - 1);
    if (!cur || !prev || !/^\d+-\d+$/.test(cur) || !/^\d+$/.test(prev) || base(cur) !== base(prev)) continue;
    let j = i;
    while (j < questions.length && /^\d+-\d+$/.test(current(j) ?? '') && base(current(j)) === base(cur)) j++;
    const nextBase = j < questions.length ? base(current(j)) : NaN;
    const fixed = base(cur) + 1;
    if (!Number.isNaN(nextBase) && nextBase === fixed + 1) {
      // The next question proves a number is missing here: the group is «fixed».
      for (let k = i; k < j; k++) inferred[k] = `${fixed}-${String(current(k)).split('-')[1]}`;
    } else {
      // Otherwise the plain one is part one of the same group (it matched the shared intro).
      inferred[i - 1] = `${base(prev)}-1`;
      for (let k = i; k < j; k++) inferred[k] = `${base(prev)}-${k - i + 2}`;
    }
  }

  // A plain number that repeats the group before it, with the next number two higher,
  // is the one in between: «12-1, 12-2, 12, 14» → «…, 13, 14».
  for (let i = 1; i + 1 < questions.length; i++) {
    const cur = current(i);
    const prev = current(i - 1);
    const next = current(i + 1);
    if (!cur || !prev || !next || !/^\d+$/.test(cur)) continue;
    if (base(cur) === base(prev) && /-/.test(prev) && base(next) === base(cur) + 2) {
      inferred[i] = String(base(cur) + 1);
    }
  }
  // A lone «22-1» (no other part of 22) is just question 22.
  for (let i = 0; i < questions.length; i++) {
    const cur = current(i);
    if (!cur || !/^\d+-\d+$/.test(cur)) continue;
    const sameBase = questions.filter((_, k) => base(current(k)) === base(cur)).length;
    if (sameBase === 1) inferred[i] = String(base(cur));
  }

  // «12» directly followed by «12-2» is part one: «12-1».
  for (let i = 0; i + 1 < inferred.length; i++) {
    const cur = inferred[i] ?? questions[i].source_number ?? null;
    const next = inferred[i + 1] ?? questions[i + 1].source_number ?? null;
    if (cur && next && /^\d+$/.test(cur) && next === `${cur}-2`) inferred[i] = `${cur}-1`;
  }
  return questions.map((q, i) => (inferred[i] ? { ...q, source_number: inferred[i]! } : q));
}
