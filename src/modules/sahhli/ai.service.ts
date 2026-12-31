import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { config, logger } from '../../utils';
import { fetchWithRetry } from '../../utils/fetchWithRetry';
import { getMistralConfig } from '../../config/mistral';
import { MistralOcrService } from '../../services/mistralOcr';

export type ExtractedQuestion = {
  question_no: string;
  question_text: string;
  question_type: 'mcq' | 'essay' | 'problem' | 'unknown';
  options: string[];
  answer: string;
  page_index: number | null;
  unclear: boolean;
  confidence: number;
};

export type GradeItem = {
  question_no: string;
  student_answer: string;
  result: 'correct' | 'wrong' | 'review';
  explanation: string;
  confidence: number;
  score_ratio: number;
};

type PageFile = {
  file_path: string;
  file_name?: string | null;
  file_type?: string | null;
  page_index: number;
};

export type OcrBlock = {
  content: string;
  top_left_x?: number;
  top_left_y?: number;
  bottom_right_x?: number;
  bottom_right_y?: number;
};

export type OcrPageLayout = {
  text: string;
  width: number;
  height: number;
  ocrWidth: number;
  ocrHeight: number;
  blocks: OcrBlock[];
};

type DetectedMark = {
  question_no: string;
  letter: string;
  confident: boolean;
};

function parseJsonObject(text: string): any {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('تعذر قراءة نتيجة الذكاء الاصطناعي');
  return JSON.parse(cleaned.slice(start, end + 1));
}

function mimeOf(file: PageFile): string {
  if (file.file_type?.startsWith('image/')) return file.file_type;
  const ext = path.extname(file.file_path).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function absPath(filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
}

function asMulterFile(file: PageFile): Express.Multer.File {
  const abs = absPath(file.file_path);
  return {
    fieldname: 'files',
    originalname: file.file_name || path.basename(abs),
    encoding: '7bit',
    mimetype: mimeOf(file),
    destination: path.dirname(abs),
    filename: path.basename(abs),
    path: abs,
    size: fs.existsSync(abs) ? fs.statSync(abs).size : 0,
    buffer: Buffer.alloc(0),
    stream: fs.createReadStream(abs),
  } as Express.Multer.File;
}

function normalizeType(value: unknown): ExtractedQuestion['question_type'] {
  const v = String(value || '').toLowerCase();
  if (v.includes('mcq') || v.includes('choice') || v.includes('اختيار')) return 'mcq';
  if (v.includes('essay') || v.includes('مقال')) return 'essay';
  if (v.includes('problem') || v.includes('مسائل') || v.includes('خطوات')) return 'problem';
  return 'unknown';
}

function looksLikeChoiceOptions(options: string[]): boolean {
  if (options.length < 2) return false;
  const labeled = options.filter((opt) =>
    /^([أابجدهـabcdABCD١٢٣٤1234]|[①②③④⑤])\s*[\)\.\-:]?/.test(String(opt || '').trim()),
  );
  return labeled.length >= 2 || options.length >= 3;
}

function looksLikeOptionBlock(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^[①②③④⑤⑥⑦⑧⑨]/.test(t)) return true;
  if (/^[أابجدهـabcdABCD١٢٣٤1234]\s*[\)\.\-:]/.test(t)) return true;
  if ((t.match(/[أابجدهـ]\s*[\)\.\-:]/g) || []).length >= 2) return true;
  if ((t.match(/\.\s*\.\s*\./g) || []).length >= 2 && t.length < 240) return true;
  return false;
}

/** OCR may drop the option letters, leaving short choices separated by dots: "الهوان. طيب. العلاء. غائب." */
function looksLikeBareOptionLine(text: string): boolean {
  const t = String(text || '')
    .replace(/[\(（]\s*[٠-٩\d]\s*[\)）]/g, ' ')
    .trim();
  if (!t || t.length > 200) return false;
  if (/\.\s*\.\s*\./.test(t)) return true;
  const parts = t.split(/[.،]+/).map((part) => part.trim()).filter(Boolean);
  return parts.length >= 2 && parts.every((part) => part.split(/\s+/).length <= 5);
}

function isWrittenQuestion(q: {
  question_type?: string | null;
  options?: unknown;
}): boolean {
  const options = Array.isArray(q.options) ? q.options.map((item) => String(item)) : [];
  if (q.question_type === 'essay' || q.question_type === 'problem') return true;
  if (q.question_type === 'mcq') return false;
  return !looksLikeChoiceOptions(options);
}

function clampRatio(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

function letterIndex(letter: string): number {
  const v = letter.trim().toLowerCase();
  const map: Record<string, number> = {
    أ: 0, ا: 0, a: 0, '1': 0, '١': 0,
    ب: 1, b: 1, '2': 1, '٢': 1,
    ج: 2, c: 2, '3': 2, '٣': 2,
    د: 3, d: 3, '4': 3, '٤': 3,
    هـ: 4, ه: 4, e: 4, '5': 4, '٥': 4,
  };
  return map[v] ?? -1;
}

const ARABIC_LETTERS = ['أ', 'ب', 'ج', 'د', 'هـ'];

function canonicalLetter(letter: string): string {
  const idx = letterIndex(letter);
  return idx >= 0 ? ARABIC_LETTERS[idx] : letter.trim();
}

export function normalizeQuestionNo(value: unknown): string {
  return String(value ?? '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\dA-Za-z\u0600-\u06FF]+/g, '')
    .trim();
}

function stripAnswerPrefix(value: string): string {
  return String(value || '')
    .replace(/^[أابجدهـabcdABCD١٢٣٤1234]\s*[\)\.\-:]\s*/, '')
    .trim();
}

function parseOption(opt: string, idx: number): { letter: string; text: string } {
  const raw = String(opt || '').trim();
  const m = raw.match(/^([أابجدهـabcdABCD١٢٣٤1234])\s*[\)\.\-:]\s*(.+)$/);
  if (m) return { letter: canonicalLetter(m[1]), text: m[2].trim() };
  return { letter: ARABIC_LETTERS[idx] || String(idx + 1), text: raw };
}

function findOptionByLetter(options: string[], letter: string): { letter: string; text: string } | null {
  const want = letterIndex(letter);
  if (want < 0 || !options.length) return null;
  const parsed = options.map((opt, idx) => parseOption(opt, idx));
  const labeled = parsed.find((opt) => letterIndex(opt.letter) === want && opt.text);
  if (labeled) return labeled;
  return parsed[want]?.text ? parsed[want] : null;
}

function bestOptionMatch(answer: string, options: string[]): { letter: string; text: string; score: number } | null {
  const target = normalizeArabic(stripAnswerPrefix(answer));
  if (!target || !options.length) return null;
  let best: { letter: string; text: string; score: number } | null = null;
  for (let idx = 0; idx < options.length; idx++) {
    const parsed = parseOption(options[idx], idx);
    const norm = normalizeArabic(parsed.text);
    if (!norm) continue;
    let score = 0;
    if (norm === target) score = 1;
    else if (norm.includes(target) || target.includes(norm)) score = 0.9;
    if (!best || score > best.score) best = { letter: parsed.letter, text: parsed.text, score };
  }
  return best && best.score >= 0.9 ? best : null;
}

function resolveMcqAnswer(input: {
  answer: string;
  letter: string;
  options: string[];
}): { answer: string; unclear: boolean } {
  const letterOpt = input.letter ? findOptionByLetter(input.options, input.letter) : null;
  const textMatch = bestOptionMatch(input.answer, input.options);
  if (
    textMatch &&
    textMatch.score === 1 &&
    letterOpt &&
    letterIndex(textMatch.letter) !== letterIndex(letterOpt.letter)
  ) {
    return { answer: `${letterOpt.letter}) ${letterOpt.text}`, unclear: true };
  }
  if (letterOpt) return { answer: `${letterOpt.letter}) ${letterOpt.text}`, unclear: false };
  if (textMatch) return { answer: `${textMatch.letter}) ${textMatch.text}`, unclear: false };
  const raw = input.answer || (input.letter ? canonicalLetter(input.letter) : '');
  return { answer: raw, unclear: !raw };
}

function asQuestionList(raw: any): ExtractedQuestion[] {
  const list = Array.isArray(raw?.questions) ? raw.questions : [];
  return list
    .map((q: any, idx: number) => {
      const options = Array.isArray(q.options) ? q.options.map((o: unknown) => String(o)) : [];
      const letter = String(q.selected_letter ?? '').trim();
      const rawAnswer = String(q.answer ?? q.marked_answer ?? q.correct_answer ?? q.transcription ?? '').trim();
      let questionType = normalizeType(q.question_type ?? q.type);
      const mcq = questionType === 'mcq' || looksLikeChoiceOptions(options);
      if (!mcq && questionType === 'unknown') questionType = 'essay';
      if (mcq) questionType = 'mcq';
      const resolved = mcq
        ? resolveMcqAnswer({ answer: rawAnswer, letter, options })
        : { answer: rawAnswer, unclear: !rawAnswer };
      const confidence = Number(q.confidence);
      const unclear =
        Boolean(q.unclear) ||
        resolved.unclear ||
        !resolved.answer ||
        (Number.isFinite(confidence) && confidence < 0.45);
      return {
        question_no: normalizeQuestionNo(q.question_no ?? q.number ?? idx + 1) || String(idx + 1),
        question_text: String(q.question_text ?? q.text ?? '').trim(),
        question_type: questionType,
        options: mcq ? options : [],
        answer: resolved.answer,
        page_index: Number.isFinite(Number(q.page_index)) ? Number(q.page_index) : null,
        unclear,
        confidence: Number.isFinite(confidence) ? confidence : unclear ? 0.3 : 0.7,
      } satisfies ExtractedQuestion;
    })
    .filter((q: ExtractedQuestion) => q.question_no);
}

function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

// Pages and crops are sent in parallel; this caps concurrent provider calls across all corrections.
const aiCallLimit = createLimiter(Math.max(1, Number(process.env.SAHHLI_AI_CONCURRENCY) || 8));

async function mistralVisionJson(prompt: string, pages: PageFile[]): Promise<any> {
  return aiCallLimit(() => mistralVisionJsonUnlimited(prompt, pages));
}

async function mistralVisionJsonUnlimited(prompt: string, pages: PageFile[]): Promise<any> {
  const { apiKey, apiBaseUrl, visionChatModel } = getMistralConfig();
  if (!apiKey) throw new Error('MISTRAL_API_KEY غير مُعد');

  const images: Array<{ type: 'image_url'; image_url: string }> = [];
  for (const page of pages.slice(0, 6)) {
    let mime = mimeOf(page);
    let base64: string;
    try {
      const resized = await sharp(absPath(page.file_path))
        .resize({ width: 1600, withoutEnlargement: false })
        .jpeg({ quality: 90 })
        .toBuffer();
      mime = 'image/jpeg';
      base64 = resized.toString('base64');
    } catch {
      base64 = fs.readFileSync(absPath(page.file_path)).toString('base64');
    }
    images.push({
      type: 'image_url' as const,
      image_url: `data:${mime};base64,${base64}`,
    });
  }

  const response = await fetchWithRetry(
    `${apiBaseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: visionChatModel,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'أنت ناسخ علامات من ورقة مصورة. انسخ فقط الاختيار الذي عليه علامة قلم: دائرة أو خط تحت الكلمة أو صح أو تظليل. ممنوع حل السؤال أو اختيار الإجابة العلمية. الإجابة الصحيحة علميًا قد لا تكون هي المعلَّمة. أخرج JSON صالح فقط بدون markdown.',
          },
          {
            role: 'user',
            content: [{ type: 'text', text: prompt }, ...images],
          },
        ],
      }),
    },
    { label: 'sahhli-mistral-vision', timeoutMs: 180000 },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Mistral vision failed (${response.status}): ${body.slice(0, 300)}`);
  }
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error('Mistral أعاد ردًا فارغًا');
  return parseJsonObject(content);
}

async function deepseekJson(system: string, user: string): Promise<any> {
  if (!config.DEEPSEEK_API_KEY?.trim()) throw new Error('DEEPSEEK_API_KEY غير مُعد');
  const response = await aiCallLimit(() => fetchWithRetry(
    `${config.DEEPSEEK_API_URL}/v1/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    },
    { label: 'sahhli-deepseek', timeoutMs: 180000 },
  ));
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`DeepSeek failed (${response.status}): ${body.slice(0, 300)}`);
  }
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = json.choices?.[0]?.message?.content;
  if (!content) throw new Error('DeepSeek أعاد ردًا فارغًا');
  return parseJsonObject(content);
}

export function normalizeArabic(value: string): string {
  return String(value || '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[ئؤء]/g, '')
    .replace(/[^\u0600-\u06FFa-zA-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function refineMarks(
  pages: PageFile[],
  questions: ExtractedQuestion[],
  role: 'model' | 'student',
): Promise<ExtractedQuestion[]> {
  if (!questions.length) return questions;
  try {
    const refinedByKey = new Map<string, ExtractedQuestion>();
    await Promise.all(pages.map(async (_page, i) => {
      const pageQuestions = questions.filter((q) => q.page_index == null || q.page_index === i);
      if (!pageQuestions.some((q) => !isWrittenQuestion(q) && (q.unclear || !q.answer))) return;
      const pageParsed = await mistralVisionJson(
        `راجع هذه الصفحة فقط.
الدور: ${role === 'model' ? 'نموذج إجابة المدرس' : 'حل الطالب'}.
لكل رقم سؤال انسخ فقط الاختيار الذي عليه علامة قلم: دائرة أو خط تحت الكلمة أو صح أو تظليل، أو الإجابة المكتوبة بخط اليد.
ممنوع حل السؤال أو اختيار الإجابة العلمية الصحيحة. إذا لم تظهر علامة قلم ولا كتابة واضحة ضع unclear=true.
رتّب options بترتيب أ ثم ب ثم ج ثم د، واكتب حرف الاختيار داخل كل خيار إن ظهر.
الأسئلة الحالية:
${JSON.stringify(pageQuestions.map((q) => ({ question_no: q.question_no, options: q.options, question_text: q.question_text })))}
selected_letter هو حرف الاختيار المعلَّم أ/ب/ج/د كما طُبع بجانب الخيار، وليس حسب مكانه يسار أو يمين الصورة.
أرجع JSON فقط:
{"questions":[{"question_no":"1","options":["أ) ...","ب) ..."],"answer":"...","selected_letter":"ب","unclear":false,"confidence":0.9}]}`,
        [pages[i]],
      );
      const refined = asQuestionList({
        questions: (pageParsed.questions || []).map((q: any) => {
          const no = normalizeQuestionNo(q.question_no);
          const original = pageQuestions.find((item) => item.question_no === no);
          return {
            ...q,
            options: q.options?.length ? q.options : original?.options || [],
            question_text: q.question_text || original?.question_text || '',
            question_type: q.question_type || original?.question_type || 'mcq',
            page_index: i,
          };
        }),
      });
      for (const item of refined) refinedByKey.set(`${i}::${item.question_no}`, item);
    }));
    return questions.map((q) => {
      const next = refinedByKey.get(`${q.page_index ?? 0}::${q.question_no}`);
      if (!next) return q;
      if (!q.unclear && q.answer) return q;
      const options = q.options.length ? q.options : next.options;
      if (next.unclear || !next.answer) {
        return { ...q, options, unclear: true, confidence: next.confidence };
      }
      if (isWrittenQuestion(q) || isWrittenQuestion(next)) {
        return {
          ...q,
          question_type: q.question_type === 'unknown' ? 'essay' : q.question_type,
          options: [],
          answer: next.answer || q.answer,
          unclear: false,
          confidence: next.confidence,
        };
      }
      const resolved = resolveMcqAnswer({ answer: next.answer, letter: '', options });
      return {
        ...q,
        options,
        answer: resolved.answer || next.answer || q.answer,
        unclear: resolved.unclear,
        confidence: next.confidence,
      };
    });
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Sahhli] refine marks skipped');
    return questions;
  }
}

async function makePageCrops(page: PageFile): Promise<PageFile[]> {
  const abs = absPath(page.file_path);
  try {
    const meta = await sharp(abs).metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    if (width < 300 || height < 500) return [];
    const overlap = Math.floor(height * 0.18);
    const mid = Math.floor(height / 2);
    const bottomTop = Math.floor(height * 0.55);
    const crops: Array<{ top: number; height: number; tag: string }> = [
      { top: 0, height: Math.min(height, mid + overlap), tag: 'top' },
      { top: Math.max(0, mid - overlap), height: height - Math.max(0, mid - overlap), tag: 'bottom' },
      { top: bottomTop, height: height - bottomTop, tag: 'last' },
    ];
    const out: PageFile[] = [];
    for (const crop of crops) {
      const filePath = path.join(os.tmpdir(), `sahhli-crop-${Date.now()}-${page.page_index}-${crop.tag}.jpg`);
      await sharp(abs)
        .extract({ left: 0, top: crop.top, width, height: crop.height })
        .resize({ width: Math.max(width, 1400), withoutEnlargement: false })
        .jpeg({ quality: 90 })
        .toFile(filePath);
      out.push({
        file_path: filePath,
        file_name: path.basename(filePath),
        file_type: 'image/jpeg',
        page_index: page.page_index,
      });
    }
    return out;
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Sahhli] page crop skipped');
    return [];
  }
}

function answerVoteKey(q: ExtractedQuestion): string {
  if (q.question_type === 'mcq') {
    const m = q.answer.trim().match(/^([^\s\)\.\-:]+)\s*[\)\.\-:]/);
    const idx = m ? letterIndex(m[1]) : -1;
    if (idx >= 0) return `#${idx}`;
  }
  return normalizeArabic(q.answer);
}

/** Merges reads of the same page; MCQ answers without a strict majority become unclear. */
function voteReads(reads: ExtractedQuestion[][]): ExtractedQuestion[] {
  if (reads.length <= 1) return reads[0] || [];
  const order: string[] = [];
  const byNo = new Map<string, ExtractedQuestion[]>();
  for (const read of reads) {
    for (const q of read) {
      if (!byNo.has(q.question_no)) {
        byNo.set(q.question_no, []);
        order.push(q.question_no);
      }
      byNo.get(q.question_no)!.push(q);
    }
  }
  return order.map((no) => {
    const candidates = byNo.get(no)!;
    const clear = candidates.filter((q) => !q.unclear && q.answer);
    if (!clear.length) return candidates[0];
    if (isWrittenQuestion(clear[0])) return clear[0];
    const tally = new Map<string, ExtractedQuestion[]>();
    for (const q of clear) {
      const key = answerVoteKey(q);
      tally.set(key, [...(tally.get(key) || []), q]);
    }
    const [best] = [...tally.values()].sort((a, b) => b.length - a.length);
    if (best.length * 2 > reads.length) return best[0];
    return { ...best[0], unclear: true, confidence: Math.min(best[0].confidence, 0.4) };
  });
}

function questionNoFromBlock(text: string): string {
  const t = String(text || '').trim();
  const m =
    t.match(/^[\(（]\s*([٠-٩\d]+)\s*[\)）]/) ||
    t.match(/^(?:س|سؤال|السؤال)\s*([٠-٩\d]+)\s*[\)\-:.]/) ||
    t.match(/^([٠-٩\d]+)\s*[\)\-]/);
  return m ? normalizeQuestionNo(m[1]) : '';
}

async function detectMcqMarks(page: PageFile, layout?: OcrPageLayout): Promise<DetectedMark[]> {
  if (!layout?.blocks?.length) return [];
  try {
    const { data, info } = await sharp(absPath(page.file_path)).greyscale().raw().toBuffer({ resolveWithObject: true });
    const width = info.width;
    const height = info.height;
    const scaleY = layout.ocrHeight ? height / layout.ocrHeight : 1;
    const dark = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < width && y < height && data[y * width + x] < 150 ? 1 : 0;
    const ink = (x0: number, x1: number, y0: number, y1: number) => {
      let count = 0;
      for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(height - 1, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(width - 1, Math.ceil(x1)); x++) {
          count += dark(x, y);
        }
      }
      return count;
    };

    // OCR sometimes renders a circled option label as "(١)", so option lines must not start a new question.
    const headerNo = (content: string, currentNo: number) => {
      const no = questionNoFromBlock(content);
      if (!no || looksLikeOptionBlock(content)) return '';
      if (Number(no) <= currentNo && /\.\s*\.\s*\./.test(content)) return '';
      return no;
    };
    const questions: Array<{ no: string; optionBlocks: OcrBlock[] }> = [];
    let lastNo = 0;
    for (let i = 0; i < layout.blocks.length; i++) {
      const no = headerNo(layout.blocks[i].content, lastNo);
      if (!no) continue;
      lastNo = Number(no) || lastNo;
      const optionBlocks: OcrBlock[] = [];
      for (let j = i + 1; j < layout.blocks.length; j++) {
        const nextNo = headerNo(layout.blocks[j].content, lastNo);
        if (nextNo || String(layout.blocks[j].content || '').trim().startsWith('•')) break;
        optionBlocks.push(layout.blocks[j]);
      }
      const choiceBlocks = optionBlocks.filter(
        (block) => looksLikeOptionBlock(block.content) || looksLikeBareOptionLine(block.content),
      );
      if (choiceBlocks.length) questions.push({ no, optionBlocks: choiceBlocks });
    }

    const left = width * 0.04;
    const right = width * 0.96;
    const marks: DetectedMark[] = [];
    for (const question of questions) {
      const cells: Array<{ letter: string; ink: number }> = [];
      if (question.optionBlocks.length >= 2) {
        const letters = [
          ['ب', 'أ'],
          ['د', 'ج'],
        ];
        question.optionBlocks.slice(0, 2).forEach((block, row) => {
          const y0 = ((block.top_left_y || 0) - 4) * scaleY;
          const y1 = ((block.bottom_right_y || 0) + 10) * scaleY;
          const mid = (left + right) / 2;
          cells.push({ letter: letters[row][0], ink: ink(left, mid, y0, y1) });
          cells.push({ letter: letters[row][1], ink: ink(mid, right, y0, y1) });
        });
      } else {
        const block = question.optionBlocks[0];
        const y0 = ((block.top_left_y || 0) - 4) * scaleY;
        const y1 = ((block.bottom_right_y || 0) + 12) * scaleY;
        const colW = (right - left) / 4;
        ['د', 'ج', 'ب', 'أ'].forEach((letter, idx) => {
          const x0 = left + idx * colW;
          const x1 = idx === 3 ? right : x0 + colW - 1;
          cells.push({ letter, ink: ink(x0, x1, y0, y1) });
        });
      }
      if (cells.length < 2) continue;
      const ranked = [...cells].sort((a, b) => b.ink - a.ink);
      const winner = ranked[0];
      const second = ranked[1];
      const median = [...cells.map((c) => c.ink)].sort((a, b) => a - b)[Math.floor(cells.length / 2)] || 1;
      const ratio = winner.ink / Math.max(1, second.ink);
      const confident = winner.ink > 20 && (ratio >= 1.12 || winner.ink >= median * 1.35);
      marks.push({ question_no: question.no, letter: winner.letter, confident });
    }
    return marks;
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[Sahhli] mark detection skipped');
    return [];
  }
}

function applyDetectedMarks(
  questions: ExtractedQuestion[],
  marks: DetectedMark[],
  pageIndex: number,
  keyQuestions: Array<{
    question_no: string;
    options?: unknown;
    question_text?: string | null;
    question_type?: string | null;
  }> = [],
): ExtractedQuestion[] {
  if (!marks.length) return questions;
  const untouched = questions.filter((q) => q.page_index != null && q.page_index !== pageIndex);
  const byNo = new Map(
    questions
      .filter((q) => q.page_index == null || q.page_index === pageIndex)
      .map((q) => [q.question_no, q]),
  );
  for (const mark of marks) {
    const current = byNo.get(mark.question_no);
    const key = keyQuestions.find((q) => normalizeQuestionNo(q.question_no) === mark.question_no);
    if ((current && isWrittenQuestion(current)) || (key && isWrittenQuestion(key))) continue;
    const options = current?.options?.length
      ? current.options
      : Array.isArray(key?.options)
        ? key.options.map((item) => String(item))
        : [];
    const option = findOptionByLetter(options, mark.letter);
    const answer = option ? `${option.letter}) ${option.text}` : mark.letter;
    if (!current) {
      byNo.set(mark.question_no, {
        question_no: mark.question_no,
        question_text: key?.question_text || '',
        question_type: 'mcq',
        options,
        answer,
        page_index: pageIndex,
        unclear: !mark.confident,
        confidence: mark.confident ? 0.92 : 0.4,
      });
      continue;
    }
    byNo.set(mark.question_no, {
      ...current,
      options: options.length ? options : current.options,
      answer: mark.confident ? answer : current.answer || answer,
      unclear: mark.confident ? false : true,
      confidence: mark.confident ? Math.max(current.confidence, 0.92) : Math.min(current.confidence, 0.4),
      question_type: current.question_type === 'unknown' ? 'mcq' : current.question_type,
    });
  }
  return [...untouched, ...byNo.values()];
}

function ocrWrittenFallback(layout: OcrPageLayout | undefined, questionNo: string): string {
  if (!layout?.blocks?.length) return '';
  const parts: string[] = [];
  let capture = false;
  for (const block of layout.blocks) {
    const no = questionNoFromBlock(block.content);
    if (no) {
      if (capture) break;
      capture = no === questionNo;
      const rest = String(block.content || '')
        .replace(/^(?:[\(（]\s*[٠-٩\d]+\s*[\)）]|(?:س|سؤال|السؤال)?\s*[٠-٩\d]+\s*[\)\-:.])\s*/, '')
        .trim();
      if (capture && rest && !looksLikeOptionBlock(rest)) parts.push(rest);
      continue;
    }
    if (!capture) continue;
    if (String(block.content || '').trim().startsWith('•')) break;
    const text = String(block.content || '').trim();
    if (text && !looksLikeOptionBlock(text)) parts.push(text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

type KeyQuestionHint = {
  question_no: string;
  options?: unknown;
  question_text?: string | null;
  question_type?: string | null;
};

function writtenQuestionNos(questions: ExtractedQuestion[], keyQuestions: KeyQuestionHint[]): Set<string> {
  const writtenNos = new Set<string>();
  for (const q of questions) {
    if (isWrittenQuestion(q)) writtenNos.add(q.question_no);
  }
  for (const q of keyQuestions) {
    if (isWrittenQuestion(q)) writtenNos.add(normalizeQuestionNo(q.question_no));
  }
  return writtenNos;
}

function keyOptions(key: KeyQuestionHint): string[] {
  return Array.isArray(key.options) ? key.options.map((item) => String(item)) : [];
}

/** Student sheets only need the marked choice; question text and options come from the key. */
function studentMarksPrompt(pageIndex: number, pageOcr: string | null, keyQuestions: KeyQuestionHint[]): string {
  const mcq = keyQuestions
    .filter((q) => !isWrittenQuestion(q))
    .map((q) => ({ question_no: normalizeQuestionNo(q.question_no), options: keyOptions(q) }));
  return `هذه صورة حل الطالب، الصفحة ${pageIndex + 1} فقط.
المطلوب فقط: لكل سؤال اختيار من متعدد ظاهر في هذه الصفحة حدّد الاختيار الذي عليه علامة قلم الطالب: دائرة أو خط أو صح أو تظليل.
ممنوع حل السؤال. الإجابة الصحيحة في المادة قد لا تكون هي المعلَّمة.
question_no هو الرقم المطبوع بجانب السؤال.
selected_letter هو الحرف المطبوع بجانب الاختيار المعلَّم (أ/ب/ج/د)، وليس حسب مكانه يمين أو يسار الصورة.
answer هو نص الاختيار المعلَّم فقط.
إذا لم تظهر علامة قلم واضحة: unclear=true واترك answer فارغًا.
تجاهل الأسئلة المقالية، ولا تُعِد كتابة نص السؤال أو الاختيارات.
أسئلة الاختيار من متعدد واختياراتها (للمطابقة فقط، وليست إجابات الطالب):
${JSON.stringify(mcq)}

${
  pageOcr == null
    ? 'اعتمد على الصورة فقط وعلى مكان علامة القلم.'
    : `مساعدة إملائية اختيارية من OCR، وقد تكون خاطئة ولا تُظهر الدوائر:\n${pageOcr}`
}

أرجع JSON فقط:
{"questions":[{"question_no":"1","selected_letter":"ب","answer":"...","unclear":false,"confidence":0.9}]}`;
}

function withKeyContext(raw: any, keyQuestions: KeyQuestionHint[]): { questions: any[] } {
  const list = Array.isArray(raw?.questions) ? raw.questions : [];
  return {
    questions: list.map((item: any) => {
      const no = normalizeQuestionNo(item?.question_no);
      const key = keyQuestions.find((q) => normalizeQuestionNo(q.question_no) === no);
      if (!key) return item;
      const written = isWrittenQuestion(key);
      return {
        ...item,
        question_text: item.question_text || key.question_text || '',
        question_type: written ? (key.question_type === 'problem' ? 'problem' : 'essay') : 'mcq',
        options: Array.isArray(item.options) && item.options.length ? item.options : written ? [] : keyOptions(key),
      };
    }),
  };
}

/** One vision call per page (in parallel) that transcribes handwritten answers verbatim. */
async function requestTranscriptions(
  pages: PageFile[],
  layouts: OcrPageLayout[],
  expected: Array<{ question_no: string; question_text: string }>,
  role: 'model' | 'student',
): Promise<Array<any[] | null>> {
  return Promise.all(
    pages.map(async (page, i) => {
      try {
        const parsed = await mistralVisionJson(
        `هذه صورة ${role === 'model' ? 'نموذج إجابة المدرس' : 'حل الطالب'}، الصفحة ${i + 1}.
اقرأ الإجابات المكتوبة بخط اليد للأسئلة المقالية أو أسئلة التعليل أو الحل المكتوب.
انسخ النص كما كُتب حرفيًا، حتى لو كان الخط ضعيفًا أو فيه أخطاء إملائية.
ممنوع تصحيح الإجابة أو إكمال الناقص أو حل السؤال من عندك.
إذا لم تكن متأكدًا من كلمة ضع مكانها [غير واضح].
إذا كانت الكتابة غير مقروءة بالكامل: unclear=true واترك answer فارغًا.
الأسئلة المطلوب نسخ إجاباتها (أرجع فقط الأسئلة الظاهرة في هذه الصفحة):
${JSON.stringify(expected)}
مساعدة OCR قد تكون ناقصة مع خط اليد:
${layouts[i]?.text || ''}
أرجع JSON فقط:
{"questions":[{"question_no":"1","answer":"...","unclear":false,"confidence":0.86}]}`,
          [page],
        );
        return Array.isArray(parsed?.questions) ? parsed.questions : [];
      } catch (err: any) {
        logger.warn({ err: err?.message, page: i }, '[Sahhli] handwritten transcription skipped');
        return null;
      }
    }),
  );
}

/** Applies per-page transcriptions (page order matters) with an OCR fallback for missing answers. */
function mergeTranscriptions(
  questions: ExtractedQuestion[],
  perPage: Array<any[] | null>,
  layouts: OcrPageLayout[],
  writtenNos: Set<string>,
  keyQuestions: KeyQuestionHint[],
): ExtractedQuestion[] {
  const byNo = new Map(questions.map((q) => [q.question_no, q]));
  for (let i = 0; i < perPage.length; i++) {
    for (const item of perPage[i] || []) {
      const no = normalizeQuestionNo(item.question_no);
      if (!no || !writtenNos.has(no)) continue;
      const answer = String(item.answer ?? item.transcription ?? '').trim();
      const confidence = Number(item.confidence);
      const unclear =
        Boolean(item.unclear) ||
        !answer ||
        (Number.isFinite(confidence) && confidence < 0.45) ||
        (/\[غير واضح\]/.test(answer) && answer.replace(/\[غير واضح\]/g, '').trim().length < 8);
      const current = byNo.get(no);
      const key = keyQuestions.find((q) => normalizeQuestionNo(q.question_no) === no);
      const currentSolid = Boolean(current?.answer && !current.unclear);
      const samePage = current?.page_index == null || current.page_index === i;
      if (currentSolid && !samePage) continue;
      if (unclear && currentSolid) continue;
      byNo.set(no, {
        question_no: no,
        question_text: current?.question_text || key?.question_text || '',
        question_type: current?.question_type === 'problem' ? 'problem' : 'essay',
        options: [],
        answer: !unclear && answer ? answer : current?.answer || answer,
        page_index: !unclear ? i : current?.page_index ?? i,
        unclear,
        confidence: Number.isFinite(confidence) ? confidence : unclear ? 0.35 : 0.8,
      });
    }

    for (const no of writtenNos) {
      const current = byNo.get(no);
      if (current?.answer && !current.unclear) continue;
      const fallback = ocrWrittenFallback(layouts[i], no);
      if (!fallback || fallback.length < 4) continue;
      const key = keyQuestions.find((q) => normalizeQuestionNo(q.question_no) === no);
      byNo.set(no, {
        question_no: no,
        question_text: current?.question_text || key?.question_text || '',
        question_type: current?.question_type === 'problem' ? 'problem' : 'essay',
        options: [],
        answer: current?.answer || fallback,
        page_index: current?.page_index ?? i,
        unclear: !current?.answer,
        confidence: current?.answer ? current.confidence : 0.5,
      });
    }
  }

  return [...byNo.values()];
}

function transcriptionTargets(
  writtenNos: Set<string>,
  questions: ExtractedQuestion[],
  keyQuestions: KeyQuestionHint[],
): Array<{ question_no: string; question_text: string }> {
  return [...writtenNos].map((no) => {
    const current = questions.find((q) => q.question_no === no);
    const key = keyQuestions.find((q) => normalizeQuestionNo(q.question_no) === no);
    return { question_no: no, question_text: current?.question_text || key?.question_text || '' };
  });
}

async function transcribeWrittenAnswers(
  pages: PageFile[],
  layouts: OcrPageLayout[],
  questions: ExtractedQuestion[],
  role: 'model' | 'student',
  keyQuestions: KeyQuestionHint[] = [],
  pending?: Promise<Array<any[] | null>> | null,
): Promise<ExtractedQuestion[]> {
  const writtenNos = keyQuestions.length
    ? writtenQuestionNos([], keyQuestions)
    : writtenQuestionNos(questions, []);
  if (!writtenNos.size) return questions;
  const perPage =
    (await pending) ??
    (await requestTranscriptions(pages, layouts, transcriptionTargets(writtenNos, questions, keyQuestions), role));
  return mergeTranscriptions(questions, perPage, layouts, writtenNos, keyQuestions);
}

function mergeExtractedQuestions(items: ExtractedQuestion[]): ExtractedQuestion[] {
  const byPageNo = new Map<string, ExtractedQuestion>();
  for (const q of items) {
    const key = `${q.page_index ?? 0}::${q.question_no}`;
    const prev = byPageNo.get(key);
    if (!prev || (prev.unclear && !q.unclear) || (!prev.answer && q.answer)) {
      byPageNo.set(key, q);
    }
  }
  const kept: ExtractedQuestion[] = [];
  const seenNo = new Map<string, ExtractedQuestion>();
  for (const q of byPageNo.values()) {
    const prev = seenNo.get(q.question_no);
    if (!prev) {
      seenNo.set(q.question_no, q);
      kept.push(q);
      continue;
    }
    const sameText =
      normalizeArabic(prev.question_text) &&
      normalizeArabic(prev.question_text) === normalizeArabic(q.question_text);
    if (sameText || (!q.question_text && prev.question_text)) continue;
    kept.push(q);
  }
  return kept.sort((a, b) => {
    const pageDiff = (a.page_index ?? 0) - (b.page_index ?? 0);
    if (pageDiff) return pageDiff;
    return Number(a.question_no) - Number(b.question_no) || a.question_no.localeCompare(b.question_no, 'ar');
  });
}

export class SahhliAiService {
  static async ocrPages(pages: PageFile[]): Promise<OcrPageLayout[]> {
    return Promise.all(pages.map((page) => aiCallLimit(() => this.ocrPage(page))));
  }

  private static async ocrPage(page: PageFile): Promise<OcrPageLayout> {
    const ocr = await MistralOcrService.extractTextFromFile(asMulterFile(page));
    const first = ocr.pages?.[0];
    let width = first?.dimensions?.width || 0;
    let height = first?.dimensions?.height || 0;
    try {
      const meta = await sharp(absPath(page.file_path)).metadata();
      width = meta.width || width;
      height = meta.height || height;
    } catch {
      // keep OCR dimensions when metadata is unavailable
    }
    return {
      text: (ocr.text || '').trim(),
      width,
      height,
      ocrWidth: first?.dimensions?.width || width,
      ocrHeight: first?.dimensions?.height || height,
      blocks: (first?.blocks || []).map((block) => ({
        content: String(block.content || ''),
        top_left_x: block.top_left_x,
        top_left_y: block.top_left_y,
        bottom_right_x: block.bottom_right_x,
        bottom_right_y: block.bottom_right_y,
      })),
    };
  }

  static async extractAnswerKey(
    pages: PageFile[],
    ocrLayouts: Array<OcrPageLayout | string>,
    role: 'model' | 'student' = 'model',
    expectedQuestionNos: string[] = [],
    keyQuestions: Array<{
      question_no: string;
      options?: unknown;
      question_text?: string | null;
      question_type?: string | null;
    }> = [],
  ): Promise<ExtractedQuestion[]> {
    const layouts: OcrPageLayout[] = ocrLayouts.map((item) =>
      typeof item === 'string'
        ? { text: item, width: 0, height: 0, ocrWidth: 0, ocrHeight: 0, blocks: [] }
        : item,
    );
    const ocrTexts = layouts.map((item) => item.text);
    const studentWithKey = role === 'student' && keyQuestions.length > 0;
    const keyWrittenNos = writtenQuestionNos([], keyQuestions);
    const keyHasMcq = keyQuestions.some((q) => !isWrittenQuestion(q));

    // Student written answers are known from the key, so transcription runs alongside the main pass.
    const pendingTranscription =
      studentWithKey && keyWrittenNos.size
        ? requestTranscriptions(pages, layouts, transcriptionTargets(keyWrittenNos, [], keyQuestions), role)
        : null;

    if (studentWithKey && !keyHasMcq) {
      return transcribeWrittenAnswers(pages, layouts, [], role, keyQuestions, pendingTranscription);
    }

    const pageMarks: Array<Promise<DetectedMark[]>> = pages.map((page, i) =>
      detectMcqMarks(page, layouts[i]).catch(() => []),
    );
    const expectedHint = expectedQuestionNos.length
      ? `أرقام الأسئلة المتوقعة للمطابقة: ${expectedQuestionNos.join('، ')}. طابق كل إجابة برقمها حتى لو اختلف ترتيب الصفحات.`
      : '';

    const extractPage = async (i: number, cropsOnly = false): Promise<ExtractedQuestion[]> => {
      const pageOcr = ocrTexts[i] || '(لا يوجد نص OCR)';
      const fullPrompt = `هذه صورة ${role === 'model' ? 'نموذج إجابة المدرس' : 'حل الطالب'}، الصفحة ${i + 1} فقط.
إذا كان السؤال اختيارًا من متعدد فانسخ فقط الاختيار المعلَّم: دائرة أو خط أو صح أو تظليل.
إذا كان السؤال مقاليًا أو إجابته مكتوبة، فانسخ نص الإجابة المكتوبة بخط اليد كما هو.
ممنوع حل السؤال. الإجابة الصحيحة في المادة قد لا تكون هي المحاطة بدائرة.
selected_letter هو الحرف المطبوع بجانب العلامة مثل أ/ب/ج/د، ويُترك فارغًا في المقالي.
answer هو نص الاختيار المعلَّم أو نص الإجابة المكتوبة.
إذا لم تظهر علامة قلم ولا كتابة واضحة: unclear=true واترك answer فارغًا.
لا تخترع اختيارات لسؤال مقالي، واترك options فارغة إذا لم توجد بدائل مطبوعة.
${expectedHint}

لكل سؤال أرجع:
- question_no الرقم المطبوع بجانب السؤال كما هو، مثل 40 وليس ترتيب السؤال داخل الصفحة
- question_text
- question_type: mcq أو essay أو problem
- options بترتيب أ ثم ب ثم ج ثم د مع الحرف المطبوع
- selected_letter
- answer
- page_index = ${i}
- unclear
- confidence

مساعدة إملائية اختيارية من OCR، وقد تكون خاطئة ولا تُظهر الدوائر:
${pageOcr}

أرجع JSON فقط:
{"questions":[{"question_no":"1","question_text":"...","question_type":"mcq","options":["أ) ...","ب) ..."],"selected_letter":"ب","answer":"...","page_index":${i},"unclear":false,"confidence":0.9}]}`;
      const prompt = studentWithKey ? studentMarksPrompt(i, pageOcr, keyQuestions) : fullPrompt;
      const parseList = (raw: any) =>
        asQuestionList(studentWithKey ? withKeyContext(raw, keyQuestions) : raw).map((q) => ({
          ...q,
          page_index: i,
        }));

      // Student sheets only fall back to crops when the full-page reads miss key questions.
      const crops =
        cropsOnly || !studentWithKey ? await makePageCrops(pages[i]).catch(() => [] as PageFile[]) : [];
      const cropPrompt = `${prompt}\n\nهذه قصاصة مكبّرة من نفس الصفحة. أرجع فقط الأسئلة الظاهرة في هذه القصاصة. انسخ فقط الاختيار الذي عليه علامة قلم ظاهرة: دائرة أو خط أو صح أو تظليل، أو الإجابة المكتوبة. إذا لم يظهر السؤال أو علامته بوضوح فتجاهله ولا تخمّن.`;
      // A second image-only read runs in parallel; answers the two reads disagree on go to refineMarks.
      const imageOnlyPrompt = studentWithKey
        ? studentMarksPrompt(i, null, keyQuestions)
        : fullPrompt.replace(
            `مساعدة إملائية اختيارية من OCR، وقد تكون خاطئة ولا تُظهر الدوائر:\n${pageOcr}`,
            'اعتمد على الصورة فقط وعلى مكان علامة القلم، وليس على معرفتك بالإجابة الصحيحة.',
          );
      const mainPrompts = cropsOnly ? [] : [prompt, imageOnlyPrompt];
      const mainReads = mainPrompts.length;
      const settled = await Promise.allSettled([
        ...mainPrompts.map((text) => mistralVisionJson(text, [pages[i]])),
        ...crops.map((crop) => mistralVisionJson(cropPrompt, [crop])),
      ]);
      const mainResults = settled.slice(0, mainReads);
      const cropResults = settled.slice(mainReads);
      crops.forEach((crop) => fs.promises.unlink(absPath(crop.file_path)).catch(() => undefined));
      const marks = await pageMarks[i];
      const okReads = mainResults.flatMap((r) => (r.status === 'fulfilled' ? [parseList(r.value)] : []));
      if (cropsOnly) {
        return cropResults.flatMap((r) =>
          r.status === 'fulfilled'
            ? parseList(r.value).map((q) => ({ ...q, unclear: !isWrittenQuestion(q) || q.unclear }))
            : [],
        );
      }

      if (!okReads.length) {
        const failed = mainResults[0] as PromiseRejectedResult;
        logger.warn({ err: failed.reason?.message, page: i }, '[Sahhli] Mistral vision extract failed, OCR+DeepSeek fallback');
        const parsed = await deepseekJson(
          'استخرج الأسئلة والإجابات الظاهرة من نص OCR فقط. لا تخمّن إجابة غير مكتوبة ولا تحل السؤال. أخرج JSON فقط.',
          `${prompt}\n\nاعتمد على النص التالي فقط:\n${pageOcr}`,
        );
        return applyDetectedMarks(parseList(parsed), marks, i, keyQuestions);
      }

      const pageQuestions: ExtractedQuestion[] = voteReads(okReads);
      // Crop reads are noisy: they only add questions both full-page reads missed, and refineMarks verifies them.
      for (const cropResult of cropResults) {
        if (cropResult.status === 'rejected') {
          logger.warn({ err: cropResult.reason?.message, page: i }, '[Sahhli] crop extract skipped');
          continue;
        }
        for (const q of parseList(cropResult.value)) {
          if (pageQuestions.some((p) => p.question_no === q.question_no)) continue;
          pageQuestions.push({ ...q, unclear: !isWrittenQuestion(q) || q.unclear });
        }
      }
      return applyDetectedMarks(pageQuestions, marks, i, keyQuestions);
    };

    let merged = (await Promise.all(pages.map((_page, i) => extractPage(i)))).flat();
    if (studentWithKey) {
      const found = new Set(merged.map((q) => q.question_no));
      const missing = new Set(
        keyQuestions
          .filter((q) => !isWrittenQuestion(q))
          .map((q) => normalizeQuestionNo(q.question_no))
          .filter((no) => !found.has(no)),
      );
      if (missing.size) {
        const fromCrops = (await Promise.all(pages.map((_page, i) => extractPage(i, true)))).flat();
        merged = [...merged, ...fromCrops.filter((q) => missing.has(q.question_no))];
      }
    }
    let questions = await refineMarks(pages, mergeExtractedQuestions(merged), role);
    for (let i = 0; i < pages.length; i++) {
      questions = applyDetectedMarks(questions, await pageMarks[i], i, keyQuestions);
    }
    questions = questions.map((q) =>
      isWrittenQuestion(q)
        ? { ...q, question_type: q.question_type === 'problem' ? 'problem' : 'essay', options: [] }
        : { ...q, question_type: 'mcq' },
    );
    return transcribeWrittenAnswers(pages, layouts, questions, role, keyQuestions, pendingTranscription);
  }

  static async extractStudentAnswers(
    pages: PageFile[],
    ocrLayouts: Array<OcrPageLayout | string>,
    expectedQuestionNos: string[] = [],
    keyQuestions: Array<{
      question_no: string;
      options?: unknown;
      question_text?: string | null;
      question_type?: string | null;
    }> = [],
  ): Promise<ExtractedQuestion[]> {
    return this.extractAnswerKey(pages, ocrLayouts, 'student', expectedQuestionNos, keyQuestions);
  }

  static async gradeAnswers(
    keyQuestions: Array<{
      question_no: string;
      question_text: string | null;
      question_type: string;
      correct_answer: string | null;
      unclear: boolean;
    }>,
    studentAnswers: ExtractedQuestion[],
  ): Promise<GradeItem[]> {
    const payload = {
      key: keyQuestions,
      student: studentAnswers.map((s) => ({
        question_no: s.question_no,
        answer: s.answer,
        unclear: s.unclear,
        confidence: s.confidence,
      })),
    };

    const parsed = await deepseekJson(
      `أنت مصحح واجبات. قارن إجابة كل سؤال بنموذج المدرس فقط، ولا تستخدم معلومات خارج نموذج المدرس لتصحيح الطالب.
للاختيار من متعدد طابق الاختيار.
للمقالي والمسائل قارن المعنى مع إجابة المدرس، حتى لو اختلفت الصياغة أو الإملاء بسبب خط اليد.
طريقة تصحيح المقالي:
1) استخرج النقاط/الأفكار الأساسية في إجابة المدرس (مثال: "يصنع غذاءه من الماء وثاني أكسيد الكربون في وجود الضوء ويطلق الأكسجين" = 3 نقاط: صنع الغذاء، المواد الخام، إطلاق الأكسجين).
2) احسب score_ratio = عدد النقاط التي ذكرها الطالب بمعناها ÷ عدد نقاط المدرس.
3) result=correct فقط إذا غطى الطالب كل النقاط الأساسية (score_ratio = 1).
4) إذا غطى بعض النقاط فقط: result=wrong مع score_ratio بين 0 و 1 (درجة جزئية).
5) إذا لم يذكر أي نقطة صحيحة أو ذكر سببًا خاطئًا: result=wrong و score_ratio=0.
الكلام العامي أو الأخطاء الإملائية الناتجة عن خط اليد لا تُنقص الدرجة طالما المعنى صحيح.
في explanation اذكر باختصار النقاط التي ذكرها الطالب والنقاط الناقصة.
إذا كانت إجابة الطالب أو النموذج غير واضحة أو غير مقروءة ضع result=review ولا تخمّن.
أخرج JSON فقط.`,
      `صحح الأسئلة التالية وأرجع:
{"items":[{"question_no":"1","student_answer":"...","result":"correct|wrong|review","score_ratio":1,"explanation":"...","confidence":0.9}]}

البيانات:
${JSON.stringify(payload, null, 2)}`,
    );

    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    return items.map((item: any) => {
      const resultRaw = String(item.result || '').toLowerCase();
      const result: GradeItem['result'] =
        resultRaw === 'correct' || resultRaw === 'wrong' ? resultRaw : 'review';
      const confidence = Number(item.confidence);
      const fallbackRatio = result === 'correct' ? 1 : 0;
      return {
        question_no: String(item.question_no ?? '').trim(),
        student_answer: String(item.student_answer ?? '').trim(),
        result: Number.isFinite(confidence) && confidence < 0.45 ? 'review' : result,
        explanation: String(item.explanation ?? '').trim(),
        confidence: Number.isFinite(confidence) ? confidence : 0.5,
        score_ratio: clampRatio(item.score_ratio ?? item.awarded_ratio, fallbackRatio),
      };
    });
  }
}
