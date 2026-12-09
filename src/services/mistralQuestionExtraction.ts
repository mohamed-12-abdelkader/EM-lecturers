import sharp from 'sharp';
import { applyMarkedAnswers } from './ocrMarkedAnswer';
import { assertMistralConfigured, DEFAULT_MISTRAL_CHAT_MODEL, getMistralConfig } from '../config/mistral';
import {
  buildQuestionExtractionPrompt,
  normalizeExtractionContentMode,
  resolveExtractionMode,
  sanitizeExtractionUserNotes,
  type ExtractionContentMode,
} from '../prompts/mistralQuestionExtraction.prompt';
import {
  MAX_MCQ_OPTIONS,
  MIN_MCQ_OPTIONS,
  MistralQuestionExtractionSchema,
  type MistralExtractedPassage,
  type MistralExtractedQuestion,
  type MistralQuestionImage,
  type MistralQuestionExtractionOptions,
  type MistralQuestionExtractionResult,
} from '../types/mistralQuestionExtraction';
import { config, HttpError, logger, uploadBufferToCloudinary } from '../utils';
import { isDeepSeekChatModel, resolveChatModel } from '../config/questionExtractionModels';
import {
  expandMultiPartQuestions,
  foldSingletonPassages,
  propagateSharedQuestionStem,
  shareHeadFiguresAcrossPoints,
  sharedHeadFigureIds,
} from '../utils/expandMultiPartQuestions';
import { MistralOcrService, parsePdfPageRange, type MistralOcrResult } from './mistralOcr';
import { fetchWithRetry } from '../utils/fetchWithRetry';
import {
  applyPrintedOptionOrder,
  normalizeForMatch,
  optionSimilarity,
  orderCaptionedImageOptions,
} from './ocrOptionLayout';
import { applyPrintedNumbers, readPrintedNumbers, type PrintedNumber } from './ocrQuestionNumbers';
import { findStemBlock, refineSymbolOptionsFromRegions } from './ocrOptionRegions';
import {
  cleanOptionLabel,
  detectLabelScheme,
  labelAt,
  labelRank,
  orderOptionsByLabel,
  remapAnswerIndex,
} from '../utils/optionLabels';
import { refineOcrFigures } from './ocrFigureRefine';
import { computeQuestionBounds } from './ocrQuestionBounds';
import { validateExtractedQuestions } from './questionExtractionValidation';
import {
  type Box,
  type ComposePart,
  boxFromOcr,
  composeFiguresDataUri,
  cropRasterToJpegDataUri,
} from './ocrFigureCrop';
import {
  imageRaster,
  pdfPagesWithoutText,
  renderPdfPages,
  type PageRaster,
} from './ocrPageRaster';
import * as fs from 'node:fs';

const ARABIC_OPTION_LABELS = ['أ', 'ب', 'ج', 'د', 'هـ', 'و', 'ز', 'ح', 'ط', 'ي'];

type InternalQuestionImage = MistralQuestionImage & {
  image_base64?: string;
};

/** Index of the option an answer label points to («ب», «(2)», «b») — null if none. */
function resolveCorrectIndex(
  label: string | null | undefined,
  options: Array<{ label: string }>,
): number | null {
  if (!label?.trim()) return null;
  const wanted = cleanOptionLabel(label);
  const byLabel = options.findIndex(
    (o) => cleanOptionLabel(o.label) === wanted || cleanOptionLabel(o.label).toLowerCase() === wanted.toLowerCase(),
  );
  if (byLabel >= 0) return byLabel;

  const scheme = detectLabelScheme(options.map((o) => o.label));
  const rank = labelRank(wanted, scheme);
  if (rank != null) {
    const byRank = options.findIndex((o) => labelRank(o.label, scheme) === rank);
    if (byRank >= 0) return byRank;
  }
  return null;
}

/** Options in label order (أ→د, 1→4, a→d); unknown/mixed labels keep their order. */
function sortMcqOptions<T extends { label: string }>(options: T[]): T[] {
  return orderOptionsByLabel(options).options;
}

function normalizeOptionLabel(raw: string): string {
  return cleanOptionLabel(raw);
}

function clampConfidence(value: unknown): number | undefined {
  if (typeof value !== 'number' || Number.isNaN(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

/** يبقي وسوم التنسيق المهمة (خصوصاً <u> لما تحته خط) ويزيل الباقي. */
function sanitizeQuestionFormatting(raw: string): string {
  let text = (raw ?? '').trim();
  if (!text) return '';

  text = text.replace(/<ins\b[^>]*>/gi, '<u>').replace(/<\/ins>/gi, '</u>');
  text = text.replace(/__([^_\n]{1,120})__/g, '<u>$1</u>');
  text = text.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (full, name: string) => {
    const tag = name.toLowerCase();
    if (!['u', 'b', 'i', 'em', 'strong', 'sup', 'sub'].includes(tag)) return '';
    return full.startsWith('</') ? `</${tag}>` : `<${tag}>`;
  });
  return text.trim();
}

function hasUnderlineMarkup(text: string): boolean {
  return /<u[\s>]/i.test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripUnderlineTags(text: string): string {
  return text.replace(/<\/?u>/gi, '');
}

function extractUnderlinedPhrases(text: string): string[] {
  const phrases: string[] = [];
  const re = /<u>(.*?)<\/u>/gis;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const phrase = (match[1] || '').replace(/\s+/g, ' ').trim();
    if (phrase) phrases.push(phrase);
  }
  return phrases;
}

/** يعيد وضع <u> على العبارات المحددة حرفياً بعد إزالة أي تسطير خاطئ. */
function applyExactUnderlines(text: string, phrases: string[]): string {
  const cleanPhrases = phrases.map((p) => stripUnderlineTags(p).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (cleanPhrases.length === 0) return text;

  let out = stripUnderlineTags(text);
  for (const phrase of cleanPhrases) {
    const re = new RegExp(escapeRegExp(phrase).replace(/\s+/g, '\\s+'), '');
    if (!re.test(out)) continue;
    out = out.replace(re, (matched) => `<u>${matched}</u>`);
  }
  return out;
}

function looksLikePoetry(intro: string, stimulus: string): boolean {
  const blob = `${intro}\n${stimulus}`;
  return /شاعر|بيت|شعر|قصيد|قائل|ناجي|المتنبي|عنترة/u.test(blob);
}

/** سطر فارغ بين أبيات الشعر؛ لا يدمج الأبيات في فقرة واحدة. */
function formatPoetrySpacing(text: string): string {
  let t = text.replace(/\r\n/g, '\n').trim();
  if (!t) return t;
  const lines = t
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]{2,}/g, '    ').trim())
    .filter(Boolean);
  if (lines.length >= 2) return lines.join('\n\n');
  return t;
}

function emptyToNull(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  return text || null;
}

type DisplayRole = 'intro' | 'stimulus' | 'prompt';

function buildDisplayBlocks(q: {
  display_blocks?: Array<{ role: DisplayRole; text: string }>;
  intro_text?: string | null;
  stimulus_text?: string | null;
  prompt_text?: string | null;
  question_text?: string;
}): Array<{ role: DisplayRole; text: string }> {
  const fromModel = (q.display_blocks ?? [])
    .map((block) => ({
      role: block.role,
      text: sanitizeQuestionFormatting(block.text),
    }))
    .filter((block) => block.text);

  if (fromModel.length > 0) return fromModel;

  const blocks: Array<{ role: DisplayRole; text: string }> = [];
  const intro = sanitizeQuestionFormatting(q.intro_text ?? '');
  const stimulus = sanitizeQuestionFormatting(q.stimulus_text ?? '');
  const prompt = sanitizeQuestionFormatting(q.prompt_text ?? '');
  if (intro) blocks.push({ role: 'intro', text: intro });
  if (stimulus) blocks.push({ role: 'stimulus', text: stimulus });
  if (prompt) blocks.push({ role: 'prompt', text: prompt });
  if (blocks.length > 0) return blocks;

  const full = sanitizeQuestionFormatting(q.question_text ?? '');
  return full ? [{ role: 'prompt', text: full }] : [];
}

function composeQuestionText(blocks: Array<{ text: string }>): string {
  return blocks
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

function normalizeQuestionLayout(q: MistralExtractedQuestion): {
  intro_text: string | null;
  stimulus_text: string | null;
  prompt_text: string | null;
  display_blocks: Array<{ role: DisplayRole; text: string }>;
  underlined_phrases: string[];
  question_text: string;
  poetry: boolean;
  verses: Array<{ firstHemistich: string; secondHemistich: string }>;
} {
  let blocks = buildDisplayBlocks(q);
  const introHint = blocks.find((b) => b.role === 'intro')?.text ?? q.intro_text ?? '';
  const versesFromModel = (q.verses ?? [])
    .map((v) => ({
      firstHemistich: String(v.firstHemistich ?? '').trim(),
      secondHemistich: String(v.secondHemistich ?? '').trim(),
    }))
    .filter((v) => v.firstHemistich && v.secondHemistich);
  const poetry =
    q.poetry === true ||
    versesFromModel.length > 0 ||
    looksLikePoetry(introHint, blocks.find((b) => b.role === 'stimulus')?.text ?? '');

  // إن وُجدت verses بلا stimulus كافٍ — ابنِ stimulus من الأبيات
  if (versesFromModel.length > 0) {
    const fromVerses = versesFromModel
      .map((v) => `${v.firstHemistich}    ${v.secondHemistich}`)
      .join('\n\n');
    const stimulusIdx = blocks.findIndex((b) => b.role === 'stimulus');
    if (stimulusIdx >= 0) {
      const current = blocks[stimulusIdx].text.trim();
      if (!current || current.length < fromVerses.length * 0.5) {
        blocks[stimulusIdx] = { role: 'stimulus', text: fromVerses };
      }
    } else {
      const promptIdx = blocks.findIndex((b) => b.role === 'prompt');
      const insertAt = promptIdx >= 0 ? promptIdx : blocks.length;
      blocks.splice(insertAt, 0, { role: 'stimulus', text: fromVerses });
    }
  }

  blocks = blocks.map((block) => {
    let text = block.text;
    if (block.role === 'stimulus') {
      const lineCount = text.split(/\n+/).filter((line) => line.trim()).length;
      if (lineCount >= 2 || poetry) text = formatPoetrySpacing(text);
    }
    return { ...block, text };
  });

  const phrasesFromModel = (q.underlined_phrases ?? [])
    .map((p) => stripUnderlineTags(p).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const phrasesFromMarkup = blocks.flatMap((block) => extractUnderlinedPhrases(block.text));
  const underlinedPhrases = phrasesFromModel.length > 0 ? phrasesFromModel : phrasesFromMarkup;

  if (underlinedPhrases.length > 0) {
    const hasStimulus = blocks.some((block) => block.role === 'stimulus');
    blocks = blocks.map((block) => {
      if (block.role === 'prompt' && hasStimulus) {
        return { ...block, text: stripUnderlineTags(block.text) };
      }
      return { ...block, text: applyExactUnderlines(block.text, underlinedPhrases) };
    });
  }

  const intro_text = emptyToNull(blocks.find((b) => b.role === 'intro')?.text);
  const stimulus_text = emptyToNull(blocks.find((b) => b.role === 'stimulus')?.text);
  const prompt_text = emptyToNull(blocks.find((b) => b.role === 'prompt')?.text);
  const question_text = composeQuestionText(blocks) || sanitizeQuestionFormatting(q.question_text ?? '');

  return {
    intro_text,
    stimulus_text,
    prompt_text,
    display_blocks: blocks,
    underlined_phrases: underlinedPhrases,
    question_text,
    poetry,
    verses: versesFromModel,
  };
}

function normalizeQuestion(q: MistralExtractedQuestion): MistralExtractedQuestion {
  const kept = (q.options ?? [])
    .map((opt, i) => {
      const imageIds = [opt.image_id, ...(opt.image_ids ?? [])]
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id, k, arr) => id && arr.indexOf(id) === k);
      return {
        rawIndex: i,
        label: opt.label ?? '',
        text: sanitizeQuestionFormatting(opt.text ?? ''),
        ...(imageIds.length ? { image_id: imageIds[0] } : {}),
        ...(imageIds.length > 1 ? { image_ids: imageIds } : {}),
      };
    })
    .filter((opt) => cleanOptionLabel(opt.label) || opt.text || opt.image_id);
  // Answer index from the model points at its own option order — follow the option.
  const ordered = orderOptionsByLabel(kept);
  const options = ordered.options.map(({ rawIndex: _rawIndex, ...opt }) => opt);
  const rawAnswerIndex =
    q.correct_answer_index != null && q.correct_answer_index >= 0
      ? kept.findIndex((opt) => opt.rawIndex === q.correct_answer_index)
      : -1;
  const questionImages = (q.question_images ?? [])
    .map((image) => ({
      image_id: image.image_id?.trim(),
      page_index: image.page_index ?? null,
      image_url: image.image_url,
      image_type: image.image_type?.trim(),
      short_description: image.short_description?.trim(),
      summary: image.summary?.trim(),
      educational_relevance: image.educational_relevance?.trim(),
    }))
    .filter((image) => image.image_id) as MistralQuestionImage[];

  let correctAnswerIndex = remapAnswerIndex(rawAnswerIndex, ordered.from);

  if (correctAnswerIndex != null && correctAnswerIndex >= options.length) {
    correctAnswerIndex = null;
  }

  const correctAnswer =
    q.correct_answer?.trim() ||
    (correctAnswerIndex != null ? (options[correctAnswerIndex]?.label ?? null) : null);

  if (correctAnswerIndex == null && correctAnswer) {
    correctAnswerIndex = resolveCorrectIndex(correctAnswer, options);
  }

  const layout = normalizeQuestionLayout(q);

  if (correctAnswerIndex != null && !correctAnswer) {
    const label = options[correctAnswerIndex]?.label ?? null;
    return {
      number: q.number,
      source_number: normalizeEasternDigits(q.source_number?.trim() || '') || String(q.number),
      question_text: layout.question_text,
      intro_text: layout.intro_text,
      stimulus_text: layout.stimulus_text,
      prompt_text: layout.prompt_text,
      display_blocks: layout.display_blocks,
      underlined_phrases: layout.underlined_phrases,
      poetry: layout.poetry,
      verses: layout.verses,
      score:
        q.score == null || Number.isNaN(Number(q.score)) ? null : Number(q.score),
      passage_id: q.passage_id?.trim() || null,
      options,
      question_images: questionImages,
      correct_answer: label,
      correct_answer_index: correctAnswerIndex,
      correct_answer_inferred: q.correct_answer_inferred ?? false,
      confidence: clampConfidence(q.confidence),
    };
  }

  return {
    number: q.number,
    source_number: normalizeEasternDigits(q.source_number?.trim() || '') || String(q.number),
    question_text: layout.question_text,
    intro_text: layout.intro_text,
    stimulus_text: layout.stimulus_text,
    prompt_text: layout.prompt_text,
    display_blocks: layout.display_blocks,
    underlined_phrases: layout.underlined_phrases,
    poetry: layout.poetry,
    verses: layout.verses,
    score: q.score == null || Number.isNaN(Number(q.score)) ? null : Number(q.score),
    passage_id: q.passage_id?.trim() || null,
    options,
    question_images: questionImages,
    correct_answer: correctAnswer ?? null,
    correct_answer_index: correctAnswerIndex,
    correct_answer_inferred: q.correct_answer_inferred ?? false,
    confidence: clampConfidence(q.confidence),
  };
}

function normalizePassages(passages: MistralExtractedPassage[]): MistralExtractedPassage[] {
  const byId = new Map<string, MistralExtractedPassage>();
  for (const passage of passages) {
    const passageId = passage.passage_id?.trim();
    const content = passage.content?.trim();
    if (!passageId || !content) continue;

    const existing = byId.get(passageId);
    if (!existing || content.length > existing.content.length) {
      byId.set(passageId, {
        passage_id: passageId,
        title: passage.title?.trim() || null,
        content,
      });
    }
  }
  return [...byId.values()];
}

function isSameExtractedQuestion(
  a: MistralExtractedQuestion,
  b: MistralExtractedQuestion,
): boolean {
  const aText = a.question_text.trim();
  const bText = b.question_text.trim();
  if (!aText || !bText) return false;
  return aText === bText || aText.includes(bText) || bText.includes(aText);
}

function mergeExtractedQuestion(
  existing: MistralExtractedQuestion,
  normalized: MistralExtractedQuestion,
) {
  if (normalized.question_text.length > existing.question_text.length) {
    existing.question_text = normalized.question_text;
  }
  if (normalized.display_blocks.length > existing.display_blocks.length) {
    existing.display_blocks = normalized.display_blocks;
    existing.intro_text = normalized.intro_text;
    existing.stimulus_text = normalized.stimulus_text;
    existing.prompt_text = normalized.prompt_text;
  }
  if (normalized.underlined_phrases.length > existing.underlined_phrases.length) {
    existing.underlined_phrases = normalized.underlined_phrases;
  }
  if (normalized.source_number && !existing.source_number) {
    existing.source_number = normalized.source_number;
  }
  if (normalized.passage_id && !existing.passage_id) {
    existing.passage_id = normalized.passage_id;
  }
  if (normalized.options.length > existing.options.length) {
    existing.options = normalized.options;
  }
  if (normalized.correct_answer && !existing.correct_answer) {
    existing.correct_answer = normalized.correct_answer;
    existing.correct_answer_index = normalized.correct_answer_index;
    existing.correct_answer_inferred = normalized.correct_answer_inferred;
  }
  const existingImageIds = new Set(existing.question_images.map((image) => image.image_id));
  for (const image of normalized.question_images) {
    if (!existingImageIds.has(image.image_id)) {
      existing.question_images.push(image);
    }
  }
}

function dedupeByNumber(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  const out: MistralExtractedQuestion[] = [];
  const bySourceNumber = new Map<string, number>();

  for (const q of questions) {
    const normalized = normalizeQuestion(q);
    const key = normalized.source_number || String(normalized.number);
    const existingIndex = bySourceNumber.get(key);

    if (existingIndex == null) {
      bySourceNumber.set(key, out.length);
      out.push(normalized);
      continue;
    }

    const existing = out[existingIndex];
    if (isSameExtractedQuestion(existing, normalized)) {
      mergeExtractedQuestion(existing, normalized);
    } else {
      bySourceNumber.set(`${key}#${out.length}`, out.length);
      out.push(normalized);
    }
  }

  return out.map((question, index) => ({ ...question, number: index + 1 }));
}

function fillMissingPassageIds(
  questions: MistralExtractedQuestion[],
  passages: MistralExtractedPassage[],
): MistralExtractedQuestion[] {
  if (passages.length === 0) return questions;

  if (passages.length === 1) {
    const passageId = passages[0].passage_id;
    return questions.map((question) => ({
      ...question,
      passage_id: question.passage_id ?? passageId,
    }));
  }

  return questions.map((question, index) => {
    if (question.passage_id) return question;

    const previousPassageId = questions
      .slice(0, index)
      .reverse()
      .find((q) => q.passage_id)?.passage_id;
    const nextPassageId = questions.slice(index + 1).find((q) => q.passage_id)?.passage_id;

    if (previousPassageId && previousPassageId === nextPassageId) {
      return { ...question, passage_id: previousPassageId };
    }

    return { ...question, passage_id: previousPassageId ?? nextPassageId ?? null };
  });
}

function extractOcrImages(ocr: MistralOcrResult): InternalQuestionImage[] {
  return ocr.pages.flatMap((page) =>
    page.images.map((image) => ({
      image_id: image.id,
      page_index: image.page_index,
      image_type: image.annotation?.image_type,
      short_description: image.annotation?.short_description,
      summary: image.annotation?.summary,
      educational_relevance: image.annotation?.educational_relevance,
      image_base64: image.image_base64,
    })),
  );
}

/** «<table>…</table>» → pipe rows, so table rows read like text under their question. */
function htmlTableToRows(html: string): string {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) =>
    [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)]
      .map((cell) => cell[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      .join(' | '),
  );
  return rows.filter(Boolean).map((r) => `| ${r} |`).join('\n');
}

/** Replaces «[tbl-0.html](tbl-0.html)» placeholders with the table's rows. */
function inlineTables(page: MistralOcrResult['pages'][number]): string {
  let markdown = page.markdown;
  for (const table of page.tables ?? []) {
    if (!table.content) continue;
    const rows = table.format === 'markdown' ? table.content.trim() : htmlTableToRows(table.content);
    if (!rows) continue;
    const id = table.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const placeholder = new RegExp(`\\[[^\\]]*\\]\\(${id}\\)`, 'g');
    if (placeholder.test(markdown)) {
      markdown = markdown.replace(placeholder, `[جدول ${table.id}]\n${rows}`);
    }
  }
  return markdown;
}

/**
 * On photographed pages OCR often misreads the number in a question's badge (e.g. «٤»
 * for a cut «٢٥»). Replace the leading bare number of each line by «#؟» — the question
 * still starts there, but its number is read from the enlarged page strips. Option labels
 * such as «١)» are kept.
 */
function withoutGuessedQuestionNumbers(markdown: string): string {
  return markdown.replace(
    /^([ \t]*(?:#{1,3}[ \t]*)?)(?:\*\*)?[0-9٠-٩]{1,3}(?:\*\*)?[ \t]+(?=[^\s)）.\-:])/gm,
    '$1#؟ ',
  );
}

function buildDocumentContext(ocr: MistralOcrResult): string {
  return ocr.pages
    .map((page) => {
      const imageContext = page.images
        .map((image) => {
          const annotation = image.annotation;
          return [
            `- image_id: ${image.id}`,
            `page_index: ${image.page_index}`,
            annotation?.image_type ? `type: ${annotation.image_type}` : null,
            annotation?.short_description ? `description: ${annotation.short_description}` : null,
            annotation?.summary ? `summary: ${annotation.summary}` : null,
            annotation?.educational_relevance
              ? `educational_relevance: ${annotation.educational_relevance}`
              : null,
            annotation?.extracted_text ? `image_text: ${annotation.extracted_text}` : null,
          ]
            .filter(Boolean)
            .join('; ');
        })
        .join('\n');

      const tableContext = (page.tables ?? [])
        .map((table) =>
          [
            `- table_id: ${table.id}`,
            `page_index: ${table.page_index}`,
            'type: table',
            table.content ? `table_html: ${table.content.slice(0, 800)}` : null,
          ]
            .filter(Boolean)
            .join('; '),
        )
        .join('\n');

      return [
        `PAGE ${page.index}`,
        page.scanned ? withoutGuessedQuestionNumbers(inlineTables(page)) : inlineTables(page),
        imageContext ? `IMAGE_CONTEXT:\n${imageContext}` : null,
        tableContext ? `TABLE_CONTEXT:\n${tableContext}` : null,
      ]
        .filter(Boolean)
        .join('\n\n');
    })
    .join('\n\n---\n\n');
}

function normalizeEasternDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

type QuestionStartMarker = { num: string; y: number; x: number };

function collectQuestionStartMarkers(page: MistralOcrResult['pages'][number]): QuestionStartMarker[] {
  const markers: QuestionStartMarker[] = [];
  for (const block of page.blocks ?? []) {
    if (block.top_left_y == null) continue;
    if (block.type !== 'text' && block.type !== 'header') continue;
    const match = normalizeEasternDigits(block.content || '').match(/^\s*(\d{1,3})\b/);
    if (!match) continue;
    markers.push({
      num: match[1],
      y: block.top_left_y,
      x: block.top_left_x ?? 0,
    });
  }
  markers.sort((a, b) => a.y - b.y || a.x - b.x);
  return markers;
}

function resolveQuestionIndexForTable(opts: {
  tableId: string;
  tableY?: number;
  tableBottom?: number;
  markdownPos?: number;
  normalizedMd?: string;
  markers: QuestionStartMarker[];
  bySourceNumber: Map<string, number>;
  questionsSortedIdx: number[];
  outLength: number;
}): number | undefined {
  const {
    tableY,
    tableBottom,
    markdownPos,
    normalizedMd,
    markers,
    bySourceNumber,
    questionsSortedIdx,
    outLength,
  } = opts;

  if (outLength === 1) return 0;

  if (normalizedMd != null && markdownPos != null) {
    const windowBefore = normalizedMd.slice(Math.max(0, markdownPos - 400), markdownPos);
    const windowAfter = normalizedMd.slice(
      markdownPos,
      Math.min(normalizedMd.length, markdownPos + 500),
    );
    const numberAfter = windowAfter.match(/(?:^|\n)\s*(\d{1,3})\s/);
    const numberBefore = [...windowBefore.matchAll(/(?:^|\n)\s*(\d{1,3})\s/g)].pop();
    if (numberAfter?.[1] && bySourceNumber.has(numberAfter[1])) {
      return bySourceNumber.get(numberAfter[1]);
    }
    if (numberBefore?.[1] && bySourceNumber.has(numberBefore[1])) {
      return bySourceNumber.get(numberBefore[1]);
    }
  }

  // Spatial: nearest question-start block at/above the table
  if (tableY != null && markers.length > 0) {
    const bottom = tableBottom ?? tableY + 1;
    let best: { marker: QuestionStartMarker; score: number } | null = null;
    for (const marker of markers) {
      if (marker.y > bottom + 24) continue;
      const score = Math.abs(marker.y - tableY);
      if (!best || score < best.score) best = { marker, score };
    }
    if (best) {
      if (bySourceNumber.has(best.marker.num)) {
        return bySourceNumber.get(best.marker.num);
      }
      // OCR number may disagree with printed badge — map by reading order
      const markerIdx = markers.indexOf(best.marker);
      if (markerIdx >= 0 && markerIdx < questionsSortedIdx.length) {
        return questionsSortedIdx[markerIdx];
      }
    }
  }

  return undefined;
}

/**
 * Link OCR table crops (tbl-*.html) to the nearest question when the model
 * forgets to put them in question_images.
 */
function attachTablesByMarkdownProximity(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  ocrImages: InternalQuestionImage[],
): MistralExtractedQuestion[] {
  if (questions.length === 0) return questions;

  const tableImages = ocrImages.filter((image) => {
    const type = (image.image_type || '').toLowerCase();
    return (
      type === 'table' ||
      /^tbl[-_]?\d+/i.test(image.image_id) ||
      /\.html$/i.test(image.image_id)
    );
  });
  if (tableImages.length === 0) return questions;

  const assigned = new Set(
    questions.flatMap((q) => (q.question_images ?? []).map((img) => img.image_id)),
  );

  const bySourceNumber = new Map<string, number>();
  questions.forEach((q, idx) => {
    const keys = [q.source_number, String(q.number)]
      .filter(Boolean)
      .map((v) => normalizeEasternDigits(String(v).trim()));
    for (const key of keys) {
      if (key) bySourceNumber.set(key, idx);
    }
  });

  const questionsSortedIdx = [...questions.keys()].sort((a, b) => {
    const na = questions[a].number ?? a;
    const nb = questions[b].number ?? b;
    return na - nb;
  });

  const out = questions.map((q) => ({
    ...q,
    question_images: [...(q.question_images ?? [])],
  }));

  const pushTable = (questionIdx: number, tableImage: InternalQuestionImage, pageIndex: number) => {
    if (questionIdx < 0 || questionIdx >= out.length) return;
    if (assigned.has(tableImage.image_id)) return;
    out[questionIdx].question_images.push({
      image_id: tableImage.image_id,
      page_index: tableImage.page_index ?? pageIndex,
      image_type: tableImage.image_type || 'table',
      short_description: tableImage.short_description,
      summary: tableImage.summary,
      educational_relevance: tableImage.educational_relevance,
    });
    assigned.add(tableImage.image_id);
  };

  for (const page of ocr.pages) {
    const markers = collectQuestionStartMarkers(page);
    const tablesById = new Map((page.tables ?? []).map((table) => [table.id, table]));
    const markdown = page.markdown || '';
    const normalizedMd = normalizeEasternDigits(markdown);
    const tableMatches = [...normalizedMd.matchAll(/\[?(tbl-[^\])\s]+)\]?(?:\([^)]*\))?/gi)];

    for (const match of tableMatches) {
      const rawId = match[1]?.trim();
      if (!rawId) continue;

      const tableImage =
        tableImages.find((img) => img.image_id === rawId) ||
        tableImages.find((img) => img.image_id.endsWith(rawId) || rawId.endsWith(img.image_id));
      if (!tableImage || assigned.has(tableImage.image_id)) continue;

      const tableMeta = tablesById.get(tableImage.image_id) || tablesById.get(rawId);
      const questionIdx = resolveQuestionIndexForTable({
        tableId: tableImage.image_id,
        tableY: tableMeta?.top_left_y,
        tableBottom: tableMeta?.bottom_right_y,
        markdownPos: match.index ?? 0,
        normalizedMd,
        markers,
        bySourceNumber,
        questionsSortedIdx,
        outLength: out.length,
      });

      if (questionIdx != null) {
        pushTable(questionIdx, tableImage, page.index);
      }
    }

    // Remaining tables (no markdown placeholder or unresolved above)
    const remaining = [...(page.tables ?? [])]
      .filter((table) => !assigned.has(table.id))
      .sort((a, b) => (a.top_left_y ?? 0) - (b.top_left_y ?? 0));

    for (const table of remaining) {
      const tableImage = tableImages.find((img) => img.image_id === table.id);
      if (!tableImage) continue;

      let questionIdx = resolveQuestionIndexForTable({
        tableId: table.id,
        tableY: table.top_left_y,
        tableBottom: table.bottom_right_y,
        markers,
        bySourceNumber,
        questionsSortedIdx,
        outLength: out.length,
      });

      if (questionIdx == null) {
        // Last resort: later questions on the page that still lack table images
        const withoutTable = questionsSortedIdx.filter(
          (idx) => !(out[idx].question_images ?? []).some((img) => (img.image_type || '').includes('table')),
        );
        questionIdx = withoutTable[withoutTable.length - remaining.indexOf(table) - 1] ?? withoutTable.at(-1);
      }

      if (questionIdx != null) pushTable(questionIdx, tableImage, page.index);
    }
  }

  return out;
}

function attachOcrImages(
  questions: MistralExtractedQuestion[],
  ocrImages: InternalQuestionImage[],
): MistralExtractedQuestion[] {
  const imagesById = new Map(ocrImages.map((image) => [image.image_id, image]));

  return questions.map((question) => {
    const refs = [...(question.question_images ?? [])];
    const seen = new Set(refs.map((r) => r.image_id).filter(Boolean));

    // أضف صور الاختيارات المشار إليها بـ options[].image_id حتى تُرفع وتُربط
    for (const opt of question.options ?? []) {
      for (const rawId of [opt.image_id, ...(opt.image_ids ?? [])]) {
        const imageId = rawId?.trim();
        if (!imageId || seen.has(imageId)) continue;
        const ocrImage = imagesById.get(imageId);
        refs.push({
          image_id: imageId,
          page_index: ocrImage?.page_index ?? null,
          // A picture used as an answer choice is a choice image, whatever OCR called it.
          image_type: 'choice_option',
          short_description: ocrImage?.short_description,
          summary: ocrImage?.summary,
          educational_relevance: ocrImage?.educational_relevance,
        });
        seen.add(imageId);
      }
    }

    const usedByOptions = optionImageIds(question);
    return {
      ...question,
      question_images: refs
        .map((ref) => {
          const image = imagesById.get(ref.image_id);
          if (!image) return usedByOptions.has(ref.image_id) ? { ...ref, image_type: 'choice_option' } : ref;
          return {
            ...image,
            ...ref,
            image_base64: image.image_base64,
            page_index: ref.page_index ?? image.page_index ?? null,
            image_url: ref.image_url || image.image_url,
            image_type: usedByOptions.has(ref.image_id) ? 'choice_option' : ref.image_type || image.image_type,
            short_description: ref.short_description || image.short_description,
            summary: ref.summary || image.summary,
            educational_relevance: ref.educational_relevance || image.educational_relevance,
          };
        })
        .filter((image) => image.image_id),
    };
  });
}

function parseDataUri(dataUri: string): { buffer: Buffer; mime: string; ext: string } {
  const match = dataUri.match(/^data:([^;]+);base64,(.+)$/);
  const mime = match?.[1] ?? 'image/jpeg';
  const base64 = match?.[2] ?? dataUri;
  const extFromMime = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
  return {
    buffer: Buffer.from(base64, 'base64'),
    mime,
    ext: extFromMime,
  };
}

async function uploadQuestionImagesToCloudinary(
  questions: MistralExtractedQuestion[],
): Promise<{ questions: MistralExtractedQuestion[]; warnings: string[] }> {
  const warnings: string[] = [];
  const uploadCache = new Map<string, Promise<string>>();

  const uploadImage = (image: InternalQuestionImage) => {
    if (image.image_url) return Promise.resolve(image.image_url);
    if (!image.image_base64) return Promise.resolve('');

    const cacheKey = image.image_id;
    const cached = uploadCache.get(cacheKey);
    if (cached) return cached;

    const uploadPromise = (async () => {
      const { buffer, ext } = parseDataUri(image.image_base64 as string);
      const safeId = image.image_id.replace(/[^a-zA-Z0-9.-]/g, '_');
      const result = await uploadBufferToCloudinary(
        buffer,
        `${Date.now()}-${safeId}.${ext}`,
        { resource_type: 'image' },
      );
      return result.secure_url as string;
    })();

    uploadCache.set(cacheKey, uploadPromise);
    return uploadPromise;
  };

  const out = await Promise.all(
    questions.map(async (question) => {
      const uploadedImages: MistralQuestionImage[] = [];
      for (const image of question.question_images as InternalQuestionImage[]) {
        try {
          const imageUrl = await uploadImage(image);
          uploadedImages.push({
            image_id: image.image_id,
            page_index: image.page_index,
            image_type: image.image_type,
            short_description: image.short_description,
            summary: image.summary,
            educational_relevance: image.educational_relevance,
            image_url: imageUrl || image.image_url,
          });
        } catch (error: any) {
          const message = error?.message || 'unknown upload error';
          warnings.push(`تعذر رفع الصورة ${image.image_id}: ${message}`);
          logger.warn(`OCR question image upload failed (${image.image_id}):`, message);
          uploadedImages.push({
            image_id: image.image_id,
            page_index: image.page_index,
            image_type: image.image_type,
            short_description: image.short_description,
            summary: image.summary,
            educational_relevance: image.educational_relevance,
            image_url: image.image_url,
          });
        }
      }

      return {
        ...question,
        question_images: uploadedImages,
      };
    }),
  );

  return { questions: out, warnings };
}

const ARABIC_INDIC_DIGITS: Record<string, string> = {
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
};

function toWesternDigits(value: string): string {
  return String(value || '').replace(/[٠-٩]/g, (ch) => ARABIC_INDIC_DIGITS[ch] || ch);
}

type OcrNumberedBlock = {
  num: number;
  text: string;
  matchStart: number;
  textStart: number;
};

/** يفكك نص OCR إلى كتل مرقّمة (١) / 1) / ٢) …) */
function parseOcrNumberedBlocks(documentText: string): OcrNumberedBlock[] {
  const source = documentText || '';
  const re =
    /(?:^|\n)\s*(?:#{1,3}\s*)?(?:\*\*)?([0-9٠-٩]{1,3})(?:\*\*)?\s*[)）．.\-:]\s*/g;
  const marks: Array<{ num: number; matchStart: number; textStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const num = Number(toWesternDigits(match[1]));
    if (!Number.isInteger(num) || num <= 0) continue;
    marks.push({
      num,
      matchStart: match.index,
      textStart: match.index + match[0].length,
    });
  }

  return marks.map((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].matchStart : source.length;
    let text = source.slice(mark.textStart, end);
    text = text.replace(/\nIMAGE_CONTEXT:[\s\S]*$/i, '').trim();
    return { num: mark.num, text, matchStart: mark.matchStart, textStart: mark.textStart };
  });
}

function stripMarkdownImages(text: string): string {
  return text.replace(/!\[[^\]]*]\([^)]+\)/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractMarkdownImageIds(text: string): string[] {
  const ids: string[] = [];
  const re = /!\[[^\]]*]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = (match[1] || '').trim();
    if (!raw) continue;
    const id = raw.split('/').pop() || raw;
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** نص يبدو كسؤال مسحوب بالخطأ داخل options (مش اختيار). */
function looksLikeLeakedQuestionStem(text: string): boolean {
  const t = stripMarkdownImages(text || '').trim();
  if (!t) return false;
  if (/[؟?]\s*$/.test(t) && t.length > 35) return true;
  if (t.length > 85 && /[؟?]/.test(t)) return true;
  if (
    /^(?:أي|ما(?!\s+المادة\b)|ماذا|من خلال|ادرس|ادرسى|اختر|حد[دّ]|فيما|في\s+الشكل|الشكل\s+المقابل)/u.test(
      t,
    ) &&
    t.length > 45
  ) {
    return true;
  }
  if (/تتواجد في جدر|الأكثر تأثراً|تحول دون فقد|المادة التي تُرَسَب/u.test(t) && t.length > 40) {
    return true;
  }
  return false;
}

/**
 * عندما OCR يرقّم السؤال والاختيارات بأرقام متسلسلة (١ سؤال، ٢–٥ اختيارات):
 * استخرج حتى 4 اختيارات نصية متتالية بعد رقم السؤال — بدون سحب سؤال لاحق.
 */
function extractOptionsFromFalseNumberedSlice(
  slice: string,
  stemSourceNumber?: string | number | null,
): Array<{ label: string; text: string }> {
  const blocks = parseOcrNumberedBlocks(slice);
  if (blocks.length < 2) return [];

  let stemIdx = 0;
  const stemNum = Number(toWesternDigits(String(stemSourceNumber ?? '')));
  if (Number.isInteger(stemNum) && stemNum > 0) {
    const found = blocks.findIndex((b) => b.num === stemNum);
    if (found >= 0) stemIdx = found;
  }

  const labels = ['أ', 'ب', 'ج', 'د'] as const;
  const options: Array<{ label: string; text: string }> = [];
  for (let i = stemIdx + 1; i < blocks.length && options.length < 4; i++) {
    const expected = blocks[stemIdx].num + options.length + 1;
    if (blocks[i].num !== expected) break;
    const text = stripMarkdownImages(blocks[i].text);
    if (!text) break;
    // أي سطر يشبه سؤالًا — توقّف فورًا (لا تأخذه كاختيار)
    if (looksLikeLeakedQuestionStem(text)) break;
    options.push({ label: labels[options.length], text: text.slice(0, 400) });
  }
  return options;
}

/**
 * تنظيف options: احذف أسئلة مسحوبة والتكرار، ورتّب حسب الوسم المطبوع (أ→د، 1→4، a→d)
 * بدون تغيير نوع الوسم. الإجابة الصحيحة تتبع اختيارها بعد الحذف/الترتيب.
 */
function sanitizeMcqOptions(
  question: MistralExtractedQuestion,
  allQuestions: MistralExtractedQuestion[],
): MistralExtractedQuestion {
  const otherStems = allQuestions
    .filter((q) => q.number !== question.number)
    .flatMap((q) => [q.prompt_text || '', q.question_text || ''])
    .map((s) => stripMarkdownImages(s).trim())
    .filter((s) => s.length > 24);

  const raw = [...(question.options || [])];
  const kept: Array<{ opt: (typeof raw)[number]; rawIndex: number }> = [];
  const seenText = new Set<string>();

  raw.forEach((opt, rawIndex) => {
    const label = normalizeOptionLabel(opt.label);
    if (opt.image_id) {
      kept.push({ opt: { ...opt, label: label || opt.label }, rawIndex });
      return;
    }

    const text = (opt.text || '').trim();
    if (!text) return;
    if (looksLikeLeakedQuestionStem(text)) return;
    if (otherStems.some((stem) => text === stem || (text.length > 60 && stem.includes(text)) || (stem.length > 30 && text.includes(stem.slice(0, 48))))) {
      return;
    }
    // Same text twice is a model duplicate unless the labels differ (exams do repeat
    // a value under two labels).
    const key = `${label}|${text.replace(/\s+/g, ' ')}`;
    if (seenText.has(key) || (!label && seenText.has(`|${text.replace(/\s+/g, ' ')}`))) return;
    seenText.add(key);
    kept.push({ opt: { ...opt, label: label || opt.label, text }, rawIndex });
  });

  const ordered = orderOptionsByLabel(kept.map((k) => k.opt));
  const options = ordered.options.slice(0, MAX_MCQ_OPTIONS);
  const oldAnswer = question.correct_answer_index;
  let correctAnswerIndex: number | null = null;
  if (oldAnswer != null && oldAnswer >= 0) {
    const j = ordered.from.findIndex((k) => kept[k].rawIndex === oldAnswer);
    correctAnswerIndex = j >= 0 && j < options.length ? j : null;
  }

  return {
    ...question,
    options,
    correct_answer_index: correctAnswerIndex,
    correct_answer:
      correctAnswerIndex != null ? options[correctAnswerIndex].label : oldAnswer != null ? null : question.correct_answer ?? null,
  };
}

function hydrateOptionImageUrls(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  return questions.map((q) => {
    const urlById = new Map<string, string>();
    for (const im of q.question_images || []) {
      if (im.image_id && im.image_url) urlById.set(im.image_id, im.image_url);
    }
    return {
      ...q,
      options: (q.options || []).map((opt) => {
        if (!opt.image_id) return opt;
        const image_url = opt.image_url || urlById.get(opt.image_id);
        const image_urls = (opt.image_ids ?? [])
          .map((id) => urlById.get(id))
          .filter((url): url is string => Boolean(url));
        return {
          ...opt,
          ...(image_url ? { image_url } : {}),
          ...(image_urls.length > 1 ? { image_urls } : {}),
        };
      }),
    };
  });
}

/**
 * Options that only name a labelled figure («الشكل (أ)», «(ب)») while the question has
 * exactly that many figures: give each option its figure, matched by position on the
 * page (first label = rightmost in RTL).
 */
function bindFigureReferenceOptions(
  questions: MistralExtractedQuestion[],
  positions: Map<string, FigurePosition>,
): MistralExtractedQuestion[] {
  return questions.map((q) => {
    const options = q.options ?? [];
    if (options.length < MIN_MCQ_OPTIONS || options.some((o) => o.image_id)) return q;
    const refersToFigure = (text: string, label: string) => {
      const t = text.replace(/\s+/g, ' ').trim();
      if (!t) return true;
      const l = cleanOptionLabel(label);
      const inner = cleanOptionLabel(t.replace(/^(?:ال)?(?:شكل|رسم|figure|fig\.?)\s*/i, ''));
      return inner === l || inner === '';
    };
    // «الشكل (ج)» under label أ: the model numbered figures by position. When the option
    // texts are just the labels in another order, each option means its own label's figure.
    const figureLabel = (text: string) =>
      cleanOptionLabel(text.replace(/\s+/g, ' ').trim().replace(/^(?:ال)?(?:شكل|رسم|figure|fig\.?)\s*/i, ''));
    const labels = options.map((o) => cleanOptionLabel(o.label));
    const named = options.map((o) => figureLabel(o.text ?? ''));
    const isPermutation =
      named.every(Boolean) &&
      [...named].sort().join('|') === [...labels].sort().join('|') &&
      options.every((o) => /^(?:ال)?(?:شكل|رسم|figure|fig\.?)\s*/i.test((o.text ?? '').trim()) || (o.text ?? '').trim().length <= 5);
    if (isPermutation) {
      options.forEach((o, i) => {
        o.text = (o.text ?? '').replace(/\(?\s*[^\s()]+\s*\)?\s*$/, `(${labels[i]})`);
      });
    }
    if (!options.every((o) => refersToFigure(o.text ?? '', o.label))) return q;
    const figures = (q.question_images ?? []).filter(
      (img) => !(img.image_type || '').toLowerCase().includes('table') && positions.has(img.image_id),
    );
    if (figures.length !== options.length) return q;
    const scheme = detectLabelScheme(options.map((o) => o.label));
    const rtl = scheme !== 'latin' && scheme !== 'LATIN' && scheme !== 'roman' && scheme !== 'ROMAN';
    const ordered = orderImagesSpatially(figures, positions, rtl);
    const ids = new Set(ordered.map((img) => img.image_id));
    return {
      ...q,
      options: options.map((o, i) => ({ ...o, image_id: ordered[i].image_id })),
      question_images: (q.question_images ?? []).map((img) =>
        ids.has(img.image_id) ? { ...img, image_type: 'choice_option' } : img,
      ),
    };
  });
}

/** Drops repeated questions first, so printed numbers are matched to one copy each. */
function applyPrintedNumbersAfterDedupe(
  questions: MistralExtractedQuestion[],
  printed: PrintedNumber[],
): MistralExtractedQuestion[] {
  return applyPrintedNumbers(dropFragmentQuestions(dropDuplicateQuestions(questions)), printed);
}

/**
 * A few words with no options and no picture are a line cut at the edge of a photo
 * (the neighbour page), not a question.
 */
function dropFragmentQuestions(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  const kept = questions.filter((q) => {
    if ((q.options ?? []).length > 0 || q.passage_id) return true;
    const words = normalizeForMatch(q.prompt_text || q.question_text || '').split(' ').filter(Boolean);
    if (words.length >= 4) return true;
    logger.warn({ source_number: q.source_number }, 'dropping question fragment');
    return false;
  });
  return kept.map((q, i) => ({ ...q, number: i + 1 }));
}

/**
 * The model sometimes repeats a question (same text, nearly the same options) — e.g. from
 * faint show-through of the back of the sheet. Keep the first one.
 */
function dropDuplicateQuestions(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  const kept: MistralExtractedQuestion[] = [];
  for (const q of questions) {
    const stem = q.prompt_text || q.question_text || '';
    const opts = (q.options ?? []).map((o) => o.text ?? '').filter((t) => normalizeForMatch(t));
    const dup = kept.find((k) => {
      const stemScore = normalizeForMatch(stem)
        ? optionSimilarity(k.prompt_text || k.question_text || '', stem)
        : 0;
      if (stemScore < 0.6) return false;
      // Same text again without options: a repeat of the question above.
      if (opts.length === 0 && (k.options ?? []).length > 0) return stemScore >= 0.85;
      const other = (k.options ?? []).map((o) => o.text ?? '');
      const same = opts.filter((o) => other.some((x) => optionSimilarity(o, x) >= 0.8)).length;
      if (opts.length === 0) return false;
      // All options the same: a reworded copy of the stem still is the same question.
      if (same === opts.length && opts.length >= 3) return true;
      return stemScore >= 0.85 && same >= Math.ceil(opts.length * 0.75);
    });
    if (dup) {
      logger.warn({ source_number: q.source_number }, 'dropping repeated question');
      continue;
    }
    kept.push(q);
  }
  return kept.map((q, i) => ({ ...q, number: i + 1 }));
}

/**
 * An image option with no text gets the short caption printed under its picture
 * («(١)», «أ», «Y»), so the option still reads like the source.
 */
function captionImageOptions(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  positions: Map<string, FigurePosition>,
): MistralExtractedQuestion[] {
  return questions.map((q) => ({
    ...q,
    options: (q.options ?? []).map((opt) => {
      if (!opt.image_id || (opt.text ?? '').trim()) return opt;
      const pos = positions.get(opt.image_id);
      const page = pos ? ocr.pages.find((p) => p.index === pos.page) : undefined;
      if (!pos || !page) return opt;
      const h = pos.box.y1 - pos.box.y0;
      const caption = (page.blocks ?? [])
        .filter((b) => b.type === 'text' && b.top_left_y != null && b.top_left_x != null)
        .map((b) => ({
          text: String(b.content ?? '').replace(/[ⓐ-ⓩⓘ①-⑳⊕⊖]/g, '').trim(),
          x0: b.top_left_x!,
          x1: b.bottom_right_x ?? b.top_left_x!,
          y0: b.top_left_y!,
        }))
        .filter(
          (b) =>
            b.text &&
            b.text.replace(/[\s()]/g, '').length <= 4 &&
            b.y0 >= pos.box.y1 - h * 0.15 &&
            b.y0 <= pos.box.y1 + h * 0.6 &&
            Math.min(b.x1, pos.box.x1) - Math.max(b.x0, pos.box.x0) > 0,
        )
        .sort((a, b) => a.y0 - b.y0)[0];
      return caption ? { ...opt, text: caption.text } : opt;
    }),
  }));
}

/** «choice_option» images no option uses are figures of the question itself. */
function retypeOrphanChoiceImages(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  return questions.map((q) => {
    const used = optionImageIds(q);
    return {
      ...q,
      question_images: (q.question_images ?? []).map((img) =>
        !used.has(img.image_id) && (img.image_type || '').toLowerCase().includes('choice')
          ? { ...img, image_type: 'question_figure' }
          : img,
      ),
    };
  });
}

/**
 * Photographed books print أ/ب/ج/د inside coloured badges the model cannot always read,
 * so it falls back to 1/2/3/4. When the OCR text of that question shows no printed
 * number markers and the rest of the document uses Arabic letters, use letters too.
 */
function fixUnprintedDigitLabels(
  questions: MistralExtractedQuestion[],
  documentTextWithContext: string,
): MistralExtractedQuestion[] {
  const documentText = stripContextSections(documentTextWithContext);
  const schemes = questions
    .filter((q) => (q.options ?? []).length >= MIN_MCQ_OPTIONS)
    .map((q) => detectLabelScheme((q.options ?? []).map((o) => o.label)));
  const arabic = schemes.filter((s) => s === 'arabic').length;
  // Without OCR badge evidence, only relabel when the document is mostly arabic-lettered.
  const arabicDominant = schemes.length > 0 && arabic / schemes.length >= 0.6;

  return questions.map((q, index) => {
    const options = q.options ?? [];
    if (options.length < MIN_MCQ_OPTIONS) return q;
    if (detectLabelScheme(options.map((o) => o.label)) !== 'digit') return q;
    if (!options.every((o, i) => cleanOptionLabel(o.label) === String(i + 1))) return q;
    // Look in this question's OCR text; if it cannot be located, in the whole document.
    const slice = findQuestionSlice(documentText, q, questions[index + 1]);
    // Lines that are arrow chains («(١) ← (٢)») hold content, not option labels.
    const body = normalizeEasternDigits(slice ? slice.slice(slice.indexOf('\n') + 1) : documentText)
      .split('\n')
      .filter((line) => !/[←→]/.test(line))
      .join('\n');
    // OCR writes circled option letters as circled digits («① ② ③») inside a numbered
    // markdown list («1. ①»): those are badges, not printed digit labels.
    if (/[①-⑳]/.test(body)) {
      return {
        ...q,
        options: options.map((o, i) => ({ ...o, label: labelAt(i, 'arabic') })),
        correct_answer:
          q.correct_answer_index != null ? labelAt(q.correct_answer_index, 'arabic') : q.correct_answer,
      };
    }
    if (!arabicDominant) return q;
    const printed = (n: number) =>
      new RegExp(`(?:^|\\n)[ \\t]*[-*]?[ \\t]*[(\\[]?${n}[ \\t]*[)\\].\\-:][ \\t]*\\S`).test(body);
    if (printed(1) && printed(2)) return q;
    return {
      ...q,
      options: options.map((o, i) => ({ ...o, label: labelAt(i, 'arabic') })),
      correct_answer:
        q.correct_answer_index != null ? labelAt(q.correct_answer_index, 'arabic') : q.correct_answer,
    };
  });
}

function questionReferencesFigure(question: MistralExtractedQuestion): boolean {
  const text = `${question.question_text || ''} ${question.prompt_text || ''} ${question.intro_text || ''}`;
  return /الشكل|المقابل|الموضح|الرسوم|مخطط/u.test(text);
}

/** انقل question_figure من سؤال لا يذكر شكلًا إلى أقرب سؤال يذكر الشكل المقابل. */
function relocateMisplacedFigures(questions: MistralExtractedQuestion[]): MistralExtractedQuestion[] {
  const next = questions.map((q) => ({
    ...q,
    question_images: [...(q.question_images || [])],
    options: [...(q.options || [])],
  }));

  for (let qi = 0; qi < next.length; qi++) {
    const q = next[qi];
    if (questionReferencesFigure(q)) continue;
    const figures = (q.question_images || []).filter((im) => {
      if ((q.options || []).some((o) => o.image_id === im.image_id)) return false;
      const type = (im.image_type || '').toLowerCase();
      return (
        type === 'question_figure' ||
        /فين|venn|مخطط/i.test(`${im.short_description || ''} ${im.summary || ''}`)
      );
    });
    if (!figures.length) continue;

    const targetIdx = next.findIndex(
      (cand, idx) =>
        idx !== qi &&
        questionReferencesFigure(cand) &&
        !(cand.question_images || []).some((im) => figures.some((f) => f.image_id === im.image_id)),
    );
    if (targetIdx < 0) continue;

    const moveIds = new Set(figures.map((f) => f.image_id));
    next[qi] = {
      ...next[qi],
      question_images: (next[qi].question_images || []).filter((im) => !moveIds.has(im.image_id)),
    };
    next[targetIdx] = {
      ...next[targetIdx],
      question_images: [...(next[targetIdx].question_images || []), ...figures],
    };
  }

  return next;
}

function cleanQuestionTextFromOptionLeak(
  questionText: string,
  options: Array<{ text?: string | null }>,
): string {
  let text = (questionText || '').trim();
  if (!text) return text;
  text = text.replace(/\nIMAGE_CONTEXT:[\s\S]*$/i, '').trim();
  text = text.replace(/(?:\n|^)\s*!\[[^\]]*]\([^)]+\)\s*/g, '\n').trim();

  for (const opt of options) {
    const optText = (opt.text || '').trim();
    if (optText.length < 3) continue;
    const escaped = optText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`(?:\\n|^)\\s*[0-9٠-٩]{1,3}\\s*[)）．.\\-:]\\s*${escaped}\\s*`, 'g'), '\n');
    text = text.replace(new RegExp(`(?:\\n|^)\\s*${escaped}\\s*(?=\\n|$)`, 'g'), '\n');
  }

  // أزل أسطر الاختيارات المرقّمة بعد سطر السؤال الأول
  const lines = text.split(/\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) {
    const kept = [lines[0].replace(/^\s*[0-9٠-٩]{1,3}\s*[)）．.\-:]\s*/, '').trim() || lines[0]];
    for (let i = 1; i < lines.length; i++) {
      if (/^[0-9٠-٩]{1,3}\s*[)）．.\-:]/.test(lines[i])) continue;
      if (/^[أابجدهـABCDE]\s*[)）．.\-:]/.test(lines[i])) continue;
      kept.push(lines[i]);
    }
    text = kept.join('\n\n');
  }

  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function extractArabicMcqOptionsFromSlice(slice: string): Array<{ label: string; text: string }> {
  const source = slice
    .replace(/[Ⓐⓐ🄐]/g, 'أ) ')
    .replace(/[Ⓑⓑ🄑]/g, 'ب) ')
    .replace(/[Ⓒⓒ🄒]/g, 'ج) ')
    .replace(/[Ⓓⓓ🄓]/g, 'د) ');

  // يدعم: (أ) / أ) / أ. / أ: وأيضًا صفّين في شبكة 2×2 على سطر واحد أو سطرين
  const labelRe =
    /(?:^|[\s\n\r\t\|]| {2,})(?:\(|\[)?([أابجدهـABCDE])(?:\)|\]|[)）.\-:])\s*/gu;
  const marks: Array<{ label: string; matchStart: number; textStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = labelRe.exec(source)) !== null) {
    const raw = match[1];
    const label =
      LATIN_TO_AR_OPTION[raw] ||
      LATIN_TO_AR_OPTION[raw.toLowerCase()] ||
      normalizeOptionLabel(raw);
    marks.push({
      label,
      matchStart: match.index,
      textStart: match.index + match[0].length,
    });
  }

  const found = new Map<string, string>();
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].matchStart : source.length;
    let text = source.slice(marks[i].textStart, end);
    // لا تقطع عند سطر جديد داخل شبكة 2×2 — اقطع فقط عند رقم سؤال لاحق
    text = text.split(/\n\s*\d{1,3}\s*[)）．.\-:]\s/)[0];
    text = text.replace(/!\[[^\]]*]\([^)]+\)/g, ' ').replace(/\s+/g, ' ').trim();
    // اختيار صوري بدون نص OCR — اعتبره موجودًا بنص فارغ ليُربط لاحقًا بالصورة
    if (!text) {
      if (!found.has(marks[i].label)) found.set(marks[i].label, '');
      continue;
    }
    if (text.length > 400) text = text.slice(0, 400).trim();
    const prev = found.get(marks[i].label);
    if (!prev || text.length > prev.length) found.set(marks[i].label, text);
  }

  const order = ['أ', 'ب', 'ج', 'د'];
  return order
    .filter((label) => found.has(label))
    .map((label) => ({ label, text: found.get(label)! }))
    .filter((o) => !looksLikeLeakedQuestionStem(o.text));
}

function toArabicIndicDigits(value: string | number): string {
  const map = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  return String(value).replace(/\d/g, (d) => map[Number(d)] || d);
}

function findNumberedBlockStart(documentText: string, sourceNo: string): number {
  const western = toWesternDigits(sourceNo).trim();
  const arabic = toArabicIndicDigits(western);
  const variants = [...new Set([sourceNo.trim(), western, arabic].filter(Boolean))];
  for (const variant of variants) {
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startRe = new RegExp(
      `(?:^|\\n)\\s*(?:#{1,3}\\s*)?(?:\\*\\*)?(?<![0-9٠-٩])${escaped}(?![0-9٠-٩])(?:\\*\\*)?\\s*[)）．.\\-:]*`,
      'm',
    );
    const startMatch = documentText.match(startRe);
    if (startMatch?.index != null) return startMatch.index;
  }
  return -1;
}

function findQuestionSlice(
  documentText: string,
  question: MistralExtractedQuestion,
  nextQuestion?: MistralExtractedQuestion,
): string | null {
  const sourceNo = (question.source_number || String(question.number)).trim();
  let start = findNumberedBlockStart(documentText, sourceNo);

  if (start < 0) {
    const needle = stripMarkdownImages((question.prompt_text || question.question_text || '').trim()).slice(
      0,
      40,
    );
    if (needle.length >= 10) start = documentText.indexOf(needle);
  }
  if (start < 0) return null;

  let end = Math.min(documentText.length, start + 2200);
  if (nextQuestion) {
    const nextNo = (nextQuestion.source_number || String(nextQuestion.number)).trim();
    const nextStart = findNumberedBlockStart(documentText.slice(start + 1), nextNo);
    if (nextStart >= 0) {
      end = start + 1 + nextStart;
    }
  }

  return documentText.slice(start, end);
}

function extractQuestionStemFromSlice(slice: string): string {
  // Options start at a label «أ)» or at a markdown list item (OCR turns option badges into «- »).
  const labelRe = /(?:^|[\s\n])(?:\(|\[)?[أابجدهـ](?:\)|\]|[)）.\-:])|\n\s*[-*•]\s/;
  const idx = slice.search(labelRe);
  let stem = (idx >= 0 ? slice.slice(0, idx) : slice).trim();
  stem = stem.replace(/^\s*\d{1,3}\s*[)）．.\-:]*\s*/, '').trim();
  stem = stem.replace(/^تخير البديل الصحيح[^\n]*\n?/u, '').trim();
  if (stem.length > 900) stem = stem.slice(0, 900).trim();
  return stem;
}

function mergeTextOptions(
  current: Array<{ label: string; text?: string | null }>,
  recovered: Array<{ label: string; text: string }>,
): Array<{ label: string; text: string }> {
  const byLabel = new Map<string, { label: string; text: string }>();
  for (const opt of current) {
    const label = normalizeOptionLabel(opt.label);
    const text = (opt.text || '').trim();
    if (label && text) byLabel.set(label, { label, text });
  }
  for (const opt of recovered) {
    const label = normalizeOptionLabel(opt.label);
    const text = (opt.text || '').trim();
    if (!label || !text) continue;
    const existing = byLabel.get(label);
    // تجنّب تكرار نفس النص على أ وب بالخطأ من OCR
    const duplicate = [...byLabel.values()].some(
      (o) => o.label !== label && o.text === text && text.length > 12,
    );
    if (duplicate && existing) continue;
    if (!existing || text.length > existing.text.length) {
      byLabel.set(label, { label, text });
    }
  }
  return sortMcqOptions([...byLabel.values()]);
}

/**
 * إذا رجّع النموذج اختيارين فقط (مثل صف علوي من شبكة 2×2) أو أسقط نصًا — أكمل/ادمج من مقطع OCR.
 * يدعم أيضًا خطأ OCR الشائع: ترقيم الاختيارات ٢)٣)٤)٥) بدل أ)ب)ج)د).
 */
/** Page markdown only — drops the IMAGE_CONTEXT / TABLE_CONTEXT description sections. */
function stripContextSections(documentText: string): string {
  return documentText.replace(/\n\n(?:IMAGE_CONTEXT|TABLE_CONTEXT):\n[\s\S]*?(?=\n\n---\n\n|$)/g, '');
}

function repairSparseTextOptions(
  questions: MistralExtractedQuestion[],
  documentTextWithContext: string,
  opts: { repairOptions?: boolean } = {},
): MistralExtractedQuestion[] {
  const documentText = stripContextSections(documentTextWithContext);
  const repairOptions = opts.repairOptions ?? true;
  return questions.map((question, index) => {
    if ((question.options || []).some((o) => o.image_id)) return question;
    // The OCR-slice repair only understands أ/ب/ج/د — leave 1/2/3/4, a/b/c/d alone.
    const scheme = detectLabelScheme((question.options || []).map((o) => o.label));
    if (scheme && scheme !== 'arabic') return question;

    const slice =
      findQuestionSlice(documentText, question, questions[index + 1]) ||
      question.question_text ||
      '';
    if (!slice) return question;

    let next = question;
    const textOpts = (question.options || []).filter((o) => (o.text || '').trim());
    const uniqueTexts = new Set(textOpts.map((o) => (o.text || '').trim()));
    // Recovering options from raw OCR text is a fallback for text-only parsing; a model
    // that saw the page images already reported the options it saw.
    const needsRepair =
      repairOptions && (textOpts.length < 4 || uniqueTexts.size < Math.min(3, textOpts.length));

    if (needsRepair) {
      const keepClean = (opts: Array<{ label: string; text: string }>) =>
        opts.filter((o) => (o.text || '').trim() && !looksLikeLeakedQuestionStem(o.text));

      const fromLetters = keepClean(extractArabicMcqOptionsFromSlice(slice));
      const fromNumbers = keepClean(
        extractOptionsFromFalseNumberedSlice(slice, question.source_number || question.number),
      );
      // لا تستخدم كامل المستند هنا — يلتقط أسئلة لاحقة كاختيارات بالخطأ

      const currentClean = (question.options || []).filter(
        (o) => (o.text || '').trim() && !looksLikeLeakedQuestionStem(o.text || ''),
      );
      let merged = mergeTextOptions(currentClean, fromLetters);
      merged = mergeTextOptions(merged, fromNumbers);
      merged = keepClean(merged).slice(0, 4);

      if (merged.length > currentClean.length && merged.length >= 3) {
        next = { ...next, options: merged };
      } else if (currentClean.length >= 2 && currentClean.length < (question.options || []).length) {
        // النموذج رجّع اختيارات ملوّثة — أبقِ النظيفة فقط
        next = { ...next, options: currentClean.slice(0, 4) };
      }
    }

    const cleanedText = cleanQuestionTextFromOptionLeak(
      next.question_text || '',
      next.options || [],
    );
    if (cleanedText && cleanedText !== (next.question_text || '').trim()) {
      next = {
        ...next,
        question_text: cleanedText,
        prompt_text: next.prompt_text || cleanedText,
      };
    }

    // Rebuilding the stem from raw OCR is also a text-only fallback: a model that saw the
    // page wrote the stem it saw, even a short one («الأمبير»).
    if (!repairOptions) return next;

    const recoveredStem = extractQuestionStemFromSlice(slice);
    const current = (next.question_text || '').trim();
    if (
      hasUnderlineMarkup(current) ||
      (next.underlined_phrases?.length ?? 0) > 0 ||
      (next.display_blocks?.length ?? 0) > 1
    ) {
      return next;
    }
    const currentHead = current.slice(0, 20);
    const recoveredHead = recoveredStem.slice(0, 20);
    // Only rebuild when the model's own text is clearly cut short; the OCR slice runs to
    // the next question and is noisier than a complete model answer.
    if (
      current.length < 25 &&
      recoveredStem.length >= 24 &&
      recoveredStem.length > current.length + 8 &&
      (current.length < 40 ||
        (currentHead && recoveredStem.includes(currentHead)) ||
        (recoveredHead && current.includes(recoveredHead)))
    ) {
      next = {
        ...next,
        question_text: cleanQuestionTextFromOptionLeak(recoveredStem, next.options || []),
      };
    }

    return next;
  });
}

function isChoiceOptionImage(image: {
  image_type?: string | null;
  short_description?: string | null;
  summary?: string | null;
}): boolean {
  const type = (image.image_type || '').toLowerCase();
  if (type === 'choice_option' || type.includes('choice')) return true;
  const blob = `${image.short_description || ''} ${image.summary || ''}`.toLowerCase();
  return /choice_option|answer choice|option thumbnail|اختيار|بديل\s*[أبجدهa-d]/i.test(blob);
}

function isLikelyImageChoicesQuestion(question: MistralExtractedQuestion): boolean {
  const opts = question.options || [];
  if (opts.some((o) => o.image_id)) return true;
  const textOpts = opts.filter((o) => (o.text || '').trim());
  // لا اختيارات نصية — جرّب ربط صور choice_option إن وُجدت في المقطع
  if (textOpts.length === 0) return true;
  // نص اختيار ضعيف جدًا مع بقاء أقل من 3 — غالبًا صف اختيارات مصوّرة
  if (textOpts.length < 3) {
    const avgLen =
      textOpts.reduce((sum, o) => sum + (o.text || '').trim().length, 0) / textOpts.length;
    if (avgLen <= 8) return true;
  }
  const stem = `${question.question_text || ''} ${question.prompt_text || ''}`;
  if (
    textOpts.length < 3 &&
    /(?:الأشكال|الرسومات|الشكل\s+الموضح|أي\s+الأشكال|الخيارات\s+التالية\s+تمثل)/u.test(stem)
  ) {
    return true;
  }
  return false;
}

function resolveOcrImageById(
  ocrImages: InternalQuestionImage[],
  imageId: string,
): InternalQuestionImage | undefined {
  const needle = imageId.trim();
  if (!needle) return undefined;
  return (
    ocrImages.find((img) => img.image_id === needle) ||
    ocrImages.find((img) => img.image_id.replace(/\.(jpeg|jpg|png|webp)$/i, '') === needle.replace(/\.(jpeg|jpg|png|webp)$/i, '')) ||
    ocrImages.find((img) => needle.includes(img.image_id) || img.image_id.includes(needle))
  );
}

/**
 * يربط صور OCR / مراجع markdown باختيارات أ–د عندما تكون الاختيارات رسومات.
 */
/** Reading order on the page: rows top→bottom, right→left in RTL (left→right otherwise). */
function orderImagesSpatially<T extends { image_id: string }>(
  images: T[],
  positions: Map<string, FigurePosition>,
  rtl: boolean,
): T[] {
  const placed = images.map((img, order) => ({ img, order, pos: positions.get(img.image_id) }));
  if (placed.some((p) => !p.pos)) return images;
  placed.sort((a, b) => a.pos!.page - b.pos!.page || a.pos!.box.y0 - b.pos!.box.y0);
  const rows: Array<typeof placed> = [];
  for (const p of placed) {
    const row = rows[rows.length - 1];
    const head = row?.[0]?.pos;
    const overlap = head
      ? Math.min(head.box.y1, p.pos!.box.y1) - Math.max(head.box.y0, p.pos!.box.y0)
      : -1;
    if (head && head.page === p.pos!.page && overlap > 0.4 * Math.min(head.box.y1 - head.box.y0, p.pos!.box.y1 - p.pos!.box.y0)) {
      row.push(p);
    } else {
      rows.push([p]);
    }
  }
  return rows.flatMap((row) =>
    row.sort((a, b) => (rtl ? b.pos!.box.x0 - a.pos!.box.x0 : a.pos!.box.x0 - b.pos!.box.x0)).map((p) => p.img),
  );
}

function repairImageChoiceOptions(
  questions: MistralExtractedQuestion[],
  ocrImages: InternalQuestionImage[],
  documentText: string,
  positions: Map<string, FigurePosition> = new Map(),
): MistralExtractedQuestion[] {
  const usedImageIds = new Set<string>();
  for (const q of questions) {
    for (const o of q.options || []) {
      if (o.image_id) usedImageIds.add(o.image_id);
    }
  }

  // Figures / tables the model already attached to a question as its own drawing. They
  // are not another question's choices (a last question with plain text options must not
  // collect the page's figures).
  const ownedByQuestion = new Map<string, Set<number>>();
  questions.forEach((q, qi) => {
    for (const im of q.question_images || []) {
      if (!im.image_id || isChoiceOptionImage(im)) continue;
      const owners = ownedByQuestion.get(im.image_id) ?? new Set<number>();
      owners.add(qi);
      ownedByQuestion.set(im.image_id, owners);
    }
  });

  return questions.map((question, index) => {
    // Open questions (explain / calculate) have no options — never invent image choices.
    if ((question.options || []).length < MIN_MCQ_OPTIONS) return question;
    const scheme = detectLabelScheme((question.options || []).map((o) => o.label));
    const rtl = scheme !== 'latin' && scheme !== 'LATIN' && scheme !== 'roman' && scheme !== 'ROMAN';
    const textOpts = (question.options || []).filter((o) => (o.text || '').trim());
    const existingImageOpts = (question.options || []).filter((o) => o.image_id);

    if (existingImageOpts.length >= 4) {
      return question;
    }
    // اختيارات نصية مكتملة (3+) بدون صور — اتركها
    if (textOpts.length >= 3 && existingImageOpts.length === 0) {
      return question;
    }

    const slice =
      findQuestionSlice(documentText, question, questions[index + 1]) ||
      question.question_text ||
      '';
    const markdownIds = extractMarkdownImageIds(`${slice}\n${question.question_text || ''}`);
    const sliceImages = ocrImages.filter((img) => {
      if (!img.image_id || usedImageIds.has(img.image_id)) return false;
      if (slice && slice.includes(img.image_id)) return true;
      return markdownIds.some(
        (id) =>
          id === img.image_id ||
          id.replace(/\.(jpeg|jpg|png|webp)$/i, '') ===
            img.image_id.replace(/\.(jpeg|jpg|png|webp)$/i, ''),
      );
    });

    // صور مذكورة في markdown حتى لو ناقصة من ocrImages (نضيف مرجعًا؛ الرفع لاحقًا إن وُجد base64)
    const markdownOnly = markdownIds
      .filter((id) => !usedImageIds.has(id))
      .filter((id) => !sliceImages.some((img) => img.image_id === id || id.includes(img.image_id)))
      .map(
        (id) =>
          resolveOcrImageById(ocrImages, id) ||
          ({
            image_id: id,
            page_index: null,
            image_type: 'choice_option',
          } as InternalQuestionImage),
      );

    let candidates = [...sliceImages, ...markdownOnly]
      .filter((img, i, arr) => arr.findIndex((x) => x.image_id === img.image_id) === i)
      .filter((img) => {
        if (isChoiceOptionImage(img)) return true;
        const owners = ownedByQuestion.get(img.image_id);
        return !owners || owners.has(index) || owners.size === 0;
      });

    const choiceTyped = candidates.filter(isChoiceOptionImage);
    if (choiceTyped.length >= 2) {
      candidates = choiceTyped;
    } else {
      const stemIds = new Set(
        (question.question_images || [])
          .filter((im) => (im.image_type || '').toLowerCase() === 'question_figure')
          .map((im) => im.image_id),
      );
      candidates = candidates.filter((img) => !stemIds.has(img.image_id));
    }

    // سؤال نصي ناقص + عدة صور في المقطع = اختيارات مصوّرة (أو سؤال تالٍ اندمج)
    const shouldBindImages =
      isLikelyImageChoicesQuestion(question) ||
      (textOpts.length < 3 && candidates.length >= 2) ||
      (textOpts.length <= 2 && markdownIds.length >= 2);

    if (!shouldBindImages || candidates.length < 2) {
      return question;
    }

    const already = new Map(
      existingImageOpts.map((o) => [normalizeOptionLabel(o.label), o.image_id!]),
    );
    const remaining = candidates.filter((img) => ![...already.values()].includes(img.image_id));
    if (already.size + remaining.length < 2) {
      return question;
    }

    remaining.splice(0, remaining.length, ...orderImagesSpatially(remaining, positions, rtl));
    const count = Math.min(MAX_MCQ_OPTIONS, Math.max(4, (question.options || []).length));
    const labels = Array.from(
      { length: count },
      (_, i) => normalizeOptionLabel(question.options?.[i]?.label ?? '') || labelAt(i, scheme),
    );
    const assigned: Array<{ label: string; text: string; image_id: string }> = [];
    for (const label of labels) {
      const existingId = already.get(label);
      if (existingId) {
        assigned.push({ label, text: '', image_id: existingId });
        continue;
      }
      const nextImg = remaining.shift();
      if (!nextImg) break;
      assigned.push({ label, text: '', image_id: nextImg.image_id });
      usedImageIds.add(nextImg.image_id);
    }

    if (assigned.length < 2) return question;
    for (const opt of assigned) usedImageIds.add(opt.image_id);

    const optionImageRefs = assigned.map((opt) => {
      const ocrImage = resolveOcrImageById(ocrImages, opt.image_id);
      return {
        image_id: opt.image_id,
        page_index: ocrImage?.page_index ?? null,
        image_type: ocrImage?.image_type || 'choice_option',
        short_description: ocrImage?.short_description,
        summary: ocrImage?.summary,
        educational_relevance: ocrImage?.educational_relevance,
        image_base64: ocrImage?.image_base64,
        image_url: ocrImage?.image_url,
      };
    });

    const keptStemImages = (question.question_images || []).filter(
      (im) => !assigned.some((o) => o.image_id === im.image_id),
    );

    // إن كانت هناك اختيارات نصية جيدة (3+) لا تستبدلها بالصور
    if (textOpts.length >= 3) {
      return {
        ...question,
        question_images: [...keptStemImages, ...optionImageRefs],
      };
    }

    return {
      ...question,
      options: assigned,
      question_images: [...keptStemImages, ...optionImageRefs],
      question_text: cleanQuestionTextFromOptionLeak(question.question_text || '', assigned),
    };
  });
}

type FigurePosition = { page: number; box: Box };

/**
 * 2–4 figures in one horizontal row, and the question has no real option text:
 * each figure is a choice (rightmost = أ). A row that belongs to a question which
 * already has text choices is left alone.
 */
function promoteRowFiguresToChoices(
  questions: MistralExtractedQuestion[],
  positions: Map<string, FigurePosition>,
): MistralExtractedQuestion[] {
  const labels = ['أ', 'ب', 'ج', 'د'];
  return questions.map((q) => {
    const options = q.options ?? [];
    const hasRealText = options.some((opt) => (opt.text || '').trim().length > 1 || opt.image_id);
    if (hasRealText) return q;
    const figures = ((q.question_images ?? []) as InternalQuestionImage[]).filter(
      (img) =>
        !isChoiceOptionImage(img) &&
        !(img.image_type || '').toLowerCase().includes('table') &&
        positions.has(img.image_id),
    );
    if (figures.length < 2 || figures.length > 4) return q;
    const placed = figures.map((img) => ({ img, pos: positions.get(img.image_id)! }));
    if (new Set(placed.map((item) => item.pos.page)).size !== 1) return q;
    const midY = placed.map((item) => (item.pos.box.y0 + item.pos.box.y1) / 2);
    const avgH =
      placed.reduce((sum, item) => sum + (item.pos.box.y1 - item.pos.box.y0), 0) / placed.length;
    if (Math.max(...midY) - Math.min(...midY) > avgH * 0.75) return q;
    const order = [...placed].sort(
      (a, b) => (b.pos.box.x0 + b.pos.box.x1) / 2 - (a.pos.box.x0 + a.pos.box.x1) / 2,
    );
    const ids = new Set(order.map((item) => item.img.image_id));
    return {
      ...q,
      options: order.map((item, i) => ({
        label: labels[i],
        text: '',
        image_id: item.img.image_id,
      })),
      question_images: (q.question_images ?? []).map((img) =>
        ids.has(img.image_id) ? { ...img, image_type: 'choice_option' } : img,
      ),
      correct_answer_index: null,
      correct_answer: null,
    };
  });
}

/** Page + box (OCR coords) of every OCR image/table crop, by image id. */
function collectFigurePositions(ocr: MistralOcrResult): Map<string, FigurePosition> {
  const out = new Map<string, FigurePosition>();
  for (const page of ocr.pages) {
    for (const image of page.images) {
      const box = boxFromOcr(image);
      if (box) out.set(image.id, { page: page.index, box });
    }
  }
  return out;
}

/** Image ids the model wrote («img-0», «p1-img-0.jpeg») → the exact OCR ids. */
function canonicalizeImageIds(
  questions: MistralExtractedQuestion[],
  ocrImages: InternalQuestionImage[],
): MistralExtractedQuestion[] {
  const fix = (id: string | undefined) => {
    if (!id) return id;
    return resolveOcrImageById(ocrImages, id)?.image_id ?? id;
  };
  return questions.map((q) => {
    const seen = new Set<string>();
    const questionImages = (q.question_images ?? [])
      .map((img) => ({ ...img, image_id: fix(img.image_id) as string }))
      .filter((img) => img.image_id && !seen.has(img.image_id) && seen.add(img.image_id));
    return {
      ...q,
      question_images: questionImages,
      options: (q.options ?? []).map((opt) => {
        const ids = [opt.image_id, ...(opt.image_ids ?? [])]
          .map((id) => fix(id))
          .filter((id, k, arr): id is string => Boolean(id) && arr.indexOf(id) === k);
        const rest = { ...opt };
        delete rest.image_id;
        delete rest.image_ids;
        return {
          ...rest,
          ...(ids.length ? { image_id: ids[0] } : {}),
          ...(ids.length > 1 ? { image_ids: ids } : {}),
        };
      }),
    };
  });
}

/** Image ids used by options (all parts when an option has several pictures). */
function optionImageIds(question: MistralExtractedQuestion): Set<string> {
  const ids = new Set<string>();
  for (const opt of question.options ?? []) {
    for (const id of [opt.image_id, ...(opt.image_ids ?? [])]) if (id) ids.add(id);
  }
  return ids;
}

/**
 * Photographed pages: a question's figures cut as one area of the page.
 *
 * Separate OCR picture crops lose what lies between and under them — the names and
 * «(١) … (٤)» labels the options refer to, or a picture OCR did not detect — and the
 * model sometimes adds a figure of an earlier question. Pictures above the previous
 * question's stem are dropped; the rest, with the short captions next to them, are cut
 * from the page raster as one image.
 */
function regionCropStemFigures(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  positions: Map<string, FigurePosition>,
  rasters: Map<number, PageRaster> | undefined,
): Promise<MistralExtractedQuestion[]> {
  if (!rasters || rasters.size === 0) return Promise.resolve(questions);
  const pages = new Map(ocr.pages.filter((p) => p.scanned && rasters.has(p.index)).map((p) => [p.index, p]));
  if (pages.size === 0) return Promise.resolve(questions);
  const stems = questions.map((q) => {
    for (const page of pages.values()) {
      const box = findStemBlock(page, q);
      if (box) return { page: page.index, box };
    }
    return null;
  });

  return Promise.all(
    questions.map(async (question, qi) => {
      const optionIds = optionImageIds(question);
      const images = (question.question_images ?? []) as InternalQuestionImage[];
      const stemImages = images.filter(
        (img) => !optionIds.has(img.image_id) && !isChoiceOptionImage(img) && positions.has(img.image_id),
      );
      const stem = stems[qi];
      if (!stem || stemImages.length === 0) return question;
      const page = pages.get(stem.page)!;
      const prev = stems
        .slice(0, qi)
        .reverse()
        .find((s) => s && s.page === stem.page && s.box.y0 < stem.box.y0);
      const next = stems.slice(qi + 1).find((s) => s && s.page === stem.page && s.box.y0 > stem.box.y0);
      const onPage = stemImages.filter((img) => positions.get(img.image_id)!.page === stem.page);
      // Figure of the shared head of a multi-part question: it sits above the previous
      // point on purpose.
      const sharedIds = sharedHeadFigureIds(questions, qi);
      // Above the previous question's stem: a figure of an earlier question.
      const stale = new Set(
        onPage
          .filter((img) => !sharedIds.has(img.image_id))
          .filter((img) => prev && positions.get(img.image_id)!.box.y1 < prev.box.y0)
          .map((img) => img.image_id),
      );
      const kept = onPage.filter((img) => !stale.has(img.image_id));
      const bottomLimit = next ? next.box.y0 : (page.dimensions?.height ?? 0);
      // Only a row of pictures under the question text: tables, figures beside the stem
      // or reaching into the next question keep their own crops.
      const simpleRow = kept.every((img) => {
        const box = positions.get(img.image_id)!.box;
        return (
          !(img.image_type || '').toLowerCase().includes('table') &&
          box.y0 >= stem.box.y1 - 2 &&
          box.y1 <= bottomLimit
        );
      });
      if (kept.length < 2 || !simpleRow) {
        return stale.size
          ? { ...question, question_images: images.filter((img) => !stale.has(img.image_id)) }
          : question;
      }

      const W = page.dimensions?.width ?? 0;
      const H = page.dimensions?.height ?? 0;
      let area = kept
        .map((img) => positions.get(img.image_id)!.box)
        .reduce((u, b) => ({
          x0: Math.min(u.x0, b.x0),
          y0: Math.min(u.y0, b.y0),
          x1: Math.max(u.x1, b.x1),
          y1: Math.max(u.y1, b.y1),
        }));
      // Short captions / labels touching the area (names, «(٣)»), never option lines.
      const captions = (page.blocks ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => ({ box: boxFromOcr(b), text: String(b.content ?? '').trim() }))
        .filter(
          (c): c is { box: Box; text: string } =>
            !!c.box &&
            c.text.length > 0 &&
            c.text.length <= 24 &&
            !/[←→①-⑳ⓐ-ⓩ]/.test(c.text) &&
            c.box.y0 >= stem.box.y1 - 2 &&
            c.box.y1 <= bottomLimit,
        );
      for (let pass = 0; pass < 3; pass++) {
        const lineH = 22;
        for (const c of captions) {
          const touches = c.box.y0 <= area.y1 + lineH && c.box.y1 >= area.y0 - 4;
          if (!touches) continue;
          area = {
            x0: Math.min(area.x0, c.box.x0),
            y0: Math.min(area.y0, c.box.y0),
            x1: Math.max(area.x1, c.box.x1),
            y1: Math.max(area.y1, c.box.y1),
          };
        }
      }
      const padX = W * 0.04;
      area = {
        x0: Math.max(0, area.x0 - padX),
        y0: Math.max(0, area.y0 - 4),
        x1: Math.min(W || area.x1, area.x1 + padX),
        y1: Math.min(bottomLimit - 1, area.y1 + 4),
      };
      const raster = rasters.get(stem.page)!.buffer;
      const meta = await sharp(raster).metadata();
      const sx = (meta.width ?? W) / (W || 1);
      const sy = (meta.height ?? H) / (H || 1);
      const crop = await cropRasterToJpegDataUri(raster, {
        x0: Math.round(area.x0 * sx),
        y0: Math.round(area.y0 * sy),
        x1: Math.round(area.x1 * sx),
        y1: Math.round(area.y1 * sy),
      });
      if (!crop) return question;
      const replaced = new Set([...kept.map((img) => img.image_id), ...stale]);
      const id = `q${question.number}-figures.jpeg`;
      positions.set(id, { page: stem.page, box: area });
      return {
        ...question,
        question_images: [
          {
            image_id: id,
            page_index: stem.page,
            image_type: 'question_figure',
            short_description:
              kept.map((img) => img.short_description).filter(Boolean).join(' + ') || 'أشكال السؤال',
            image_base64: crop,
          } as InternalQuestionImage,
          ...images.filter((img) => !replaced.has(img.image_id)),
        ],
      };
    }),
  );
}

/**
 * Question Bank stores one picture per question and one per option. When a question
 * has several figures/tables, or an option several pictures, combine them into one
 * image laid out like the page; the combined image is what gets stored.
 */
async function combineMultiImageFigures(
  questions: MistralExtractedQuestion[],
  positions: Map<string, FigurePosition>,
): Promise<MistralExtractedQuestion[]> {
  const out: MistralExtractedQuestion[] = [];
  for (const question of questions) {
    let images = [...(question.question_images ?? [])] as InternalQuestionImage[];
    const byId = new Map(images.map((img) => [img.image_id, img]));
    const part = (id: string): ComposePart | null => {
      const img = byId.get(id);
      if (!img?.image_base64) return null;
      const pos = positions.get(id);
      return { dataUri: img.image_base64, page: pos?.page ?? img.page_index ?? null, box: pos?.box ?? null };
    };
    const pageOf = (ids: string[]) => {
      const first = ids.map((id) => positions.get(id)?.page ?? byId.get(id)?.page_index).find((v) => v != null);
      return first ?? null;
    };

    const options = await Promise.all(
      (question.options ?? []).map(async (opt) => {
        const ids = opt.image_ids ?? [];
        if (ids.length < 2) return opt;
        const parts = ids.map(part).filter((x): x is ComposePart => x != null);
        if (parts.length < 2) return opt;
        const combined = await composeFiguresDataUri(parts);
        if (!combined) return opt;
        const id = `q${question.number}-opt-${cleanOptionLabel(opt.label) || 'x'}-combined.jpeg`;
        images.push({
          image_id: id,
          page_index: pageOf(ids),
          image_type: 'choice_option',
          short_description: 'صور الاختيار مجمّعة',
          image_base64: combined,
        });
        return { ...opt, image_id: id, image_ids: ids };
      }),
    );

    const optionIds = optionImageIds({ ...question, options });
    const stem = images.filter(
      (img) => !optionIds.has(img.image_id) && !isChoiceOptionImage(img) && img.image_base64,
    );
    if (stem.length >= 2) {
      const parts = stem.map((img) => part(img.image_id)).filter((x): x is ComposePart => x != null);
      const combined = parts.length >= 2 ? await composeFiguresDataUri(parts) : null;
      if (combined) {
        const stemIds = new Set(stem.map((img) => img.image_id));
        const hasTable = stem.some((img) => (img.image_type || '').toLowerCase().includes('table'));
        images = [
          {
            image_id: `q${question.number}-figures.jpeg`,
            page_index: pageOf(stem.map((img) => img.image_id)),
            image_type: hasTable && stem.every((img) => (img.image_type || '').includes('table')) ? 'table' : 'question_figure',
            short_description: stem.map((img) => img.short_description).filter(Boolean).join(' + ') || 'أشكال السؤال',
            image_base64: combined,
          },
          ...images.filter((img) => !stemIds.has(img.image_id)),
        ];
      }
    }

    out.push({ ...question, options, question_images: images });
  }
  return out;
}

function collectQuestionImages(questions: MistralExtractedQuestion[]): MistralQuestionImage[] {
  const byId = new Map<string, MistralQuestionImage>();
  for (const question of questions) {
    for (const image of question.question_images) {
      if (!byId.has(image.image_id)) {
        byId.set(image.image_id, image);
      }
    }
  }
  return [...byId.values()];
}

const LATIN_TO_AR_OPTION: Record<string, string> = {
  a: 'أ',
  b: 'ب',
  c: 'ج',
  d: 'د',
  e: 'هـ',
  A: 'أ',
  B: 'ب',
  C: 'ج',
  D: 'د',
  E: 'هـ',
};

/**
 * يحوّل مخطط قطعة القراءة البديل إلى مخطط النظام الداخلي.
 * يقبل أيضًا: type/reading_passage + passage_text + question_number + options[].id
 */
function normalizeExtractionPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const data = raw as Record<string, unknown>;

  // مخطط reading_passage المبسّط (قبل الشكل العام)
  const isReadingAlt =
    data.type === 'reading_passage' ||
    typeof data.passage_text === 'string' ||
    typeof data.passageText === 'string';

  if (isReadingAlt && !Array.isArray(data.passages)) {
    const passageText = String(data.passage_text ?? data.passageText ?? '').trim();
    const passageTitleRaw = data.passage_title ?? data.passageTitle ?? null;
    const passageTitle =
      typeof passageTitleRaw === 'string' && passageTitleRaw.trim()
        ? passageTitleRaw.trim()
        : null;
    const passageId = 'p1';
    const passages = passageText
      ? [{ passage_id: passageId, title: passageTitle, content: passageText }]
      : [];

    const rawQuestions = Array.isArray(data.questions) ? data.questions : [];
    const questions = rawQuestions.map((q, index) =>
      normalizeLooseQuestion(q, index, passages.length ? passageId : null),
    );

    return {
      subject: data.subject,
      extraction_mode: data.extraction_mode,
      content_type: 'reading_passage',
      passages,
      questions,
      notes: typeof data.notes === 'string' ? data.notes : undefined,
    };
  }

  if (Array.isArray(data.questions)) {
    const questions = (data.questions as unknown[]).map((q, index) =>
      normalizeLooseQuestion(q, index, null),
    );
    return {
      ...data,
      content_type:
        data.content_type ??
        data.document_type ??
        (Array.isArray(data.passages) && (data.passages as unknown[]).length > 0
          ? 'reading_passage'
          : 'general'),
      passages: Array.isArray(data.passages) ? data.passages : [],
      questions,
      notes: typeof data.notes === 'string' ? data.notes : undefined,
    };
  }

  return data;
}

type LooseQuestionImage = {
  image_id: string;
  page_index?: number | null;
  image_url?: string;
  image_type?: string;
  short_description?: string;
  summary?: string;
  educational_relevance?: string;
  [key: string]: unknown;
};

/**
 * Mistral/DeepSeek أحياناً ترجع question_images كمصفوفة strings (image_id)
 * بدل objects — نحوّلها للشكل المتوقع قبل Zod.
 */
function normalizeLooseQuestionImages(raw: unknown): LooseQuestionImage[] {
  if (!Array.isArray(raw)) return [];
  const out: LooseQuestionImage[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const image_id = item.trim();
      if (image_id) out.push({ image_id });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const image_id = String(o.image_id ?? o.id ?? o.imageId ?? '').trim();
    if (!image_id) continue;
    const pageRaw = o.page_index ?? o.pageIndex;
    const page_index =
      pageRaw == null || pageRaw === ''
        ? null
        : Number.isFinite(Number(pageRaw))
          ? Number(pageRaw)
          : null;
    out.push({
      ...o,
      image_id,
      page_index,
      ...(typeof o.image_url === 'string'
        ? { image_url: o.image_url }
        : typeof o.imageUrl === 'string'
          ? { image_url: o.imageUrl }
          : {}),
      ...(typeof o.image_type === 'string'
        ? { image_type: o.image_type }
        : typeof o.imageType === 'string'
          ? { image_type: o.imageType }
          : {}),
    });
  }
  return out;
}

function normalizeLooseQuestion(
  raw: unknown,
  index: number,
  defaultPassageId: string | null,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') {
    return {
      number: index + 1,
      question_text: '',
      options: [],
      passage_id: defaultPassageId,
    };
  }
  const q = raw as Record<string, unknown>;
  const number =
    Number(q.number ?? q.question_number ?? q.questionNumber ?? index + 1) || index + 1;
  const questionText = String(
    q.question_text ?? q.questionText ?? q.prompt_text ?? q.promptText ?? '',
  ).trim();
  const scoreRaw = q.score ?? q.marks ?? q.mark;
  const score =
    scoreRaw == null || scoreRaw === ''
      ? null
      : Number.isFinite(Number(scoreRaw))
        ? Number(scoreRaw)
        : null;

  const rawOptions = Array.isArray(q.options) ? q.options : [];
  const options = rawOptions.map((opt) => {
    if (!opt || typeof opt !== 'object') {
      return { label: '', text: String(opt ?? '') } as { label: string; text: string; image_id?: string };
    }
    const o = opt as Record<string, unknown>;
    // Keep the printed label style (1/2/3, a/b/c, أ/ب/ج); only missing labels get a default.
    const label = cleanOptionLabel(o.label ?? o.id ?? '');
    const imageIds = (Array.isArray(o.image_ids) ? o.image_ids : [])
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
      .map((id) => id.trim());
    const imageId = typeof o.image_id === 'string' && o.image_id.trim() ? o.image_id.trim() : imageIds[0];
    return {
      label,
      text: String(o.text ?? '').trim(),
      ...(imageId ? { image_id: imageId } : {}),
      ...(imageIds.length > 1 ? { image_ids: imageIds } : {}),
    };
  });

  const questionImages = normalizeLooseQuestionImages(q.question_images ?? q.questionImages);

  // Image-only MCQ: model returns question_images as choice diagrams but options=[].
  // Synthesize أ/ب/ج/د options from those images so import/UI still work.
  let resolvedOptions = options;
  if (
    resolvedOptions.length === 0 &&
    questionImages.length >= MIN_MCQ_OPTIONS &&
    questionImages.length <= MAX_MCQ_OPTIONS
  ) {
    const choiceLike = questionImages.every((img) => {
      const t = String(img.image_type ?? '').toLowerCase();
      return !t || t.includes('choice') || t.includes('option') || t.includes('diagram');
    });
    if (choiceLike) {
      resolvedOptions = questionImages.map((img, i) => ({
        label: ARABIC_OPTION_LABELS[i] || String(i + 1),
        text: '',
        image_id: img.image_id,
      }));
      for (const img of questionImages) {
        if (!img.image_type) img.image_type = 'choice_option';
      }
    }
  }

  // If options are image-choice placeholders without image_id, attach ids from question_images in order.
  if (questionImages.length > 0) {
    for (let i = 0; i < resolvedOptions.length; i++) {
      const opt = resolvedOptions[i];
      if (opt.image_id) continue;
      const text = (opt.text || '').trim();
      const looksEmptyOrImagePlaceholder =
        !text ||
        /^[\[(]?(image|صورة|شكل|diagram|img)[\])]?$/i.test(text) ||
        questionImages.some((img) => img.image_id === text);
      if (!looksEmptyOrImagePlaceholder) continue;
      const img = questionImages[i];
      if (!img) continue;
      opt.image_id = img.image_id;
      if (questionImages.some((candidate) => candidate.image_id === text)) {
        opt.text = '';
      }
    }
  }

  const promptCandidate = q.prompt_text ?? q.promptText ?? questionText;
  return {
    ...q,
    number,
    source_number: String(q.source_number ?? q.question_number ?? q.questionNumber ?? number),
    question_text: questionText,
    prompt_text: String(promptCandidate ?? '').trim() || null,
    passage_id: q.passage_id ?? q.passageId ?? defaultPassageId,
    score,
    options: resolvedOptions,
    question_images: questionImages,
    // One empty block/verse must not fail the schema check for the whole document.
    display_blocks: Array.isArray(q.display_blocks)
      ? q.display_blocks.filter(
          (b) =>
            b &&
            typeof b === 'object' &&
            typeof (b as { text?: unknown }).text === 'string' &&
            (b as { text: string }).text.trim() &&
            ['intro', 'stimulus', 'prompt'].includes(String((b as { role?: unknown }).role)),
        )
      : q.display_blocks,
    poetry: q.poetry ?? false,
    verses: Array.isArray(q.verses)
      ? q.verses.filter(
          (v) =>
            v &&
            typeof v === 'object' &&
            String((v as { firstHemistich?: unknown }).firstHemistich ?? '').trim() &&
            String((v as { secondHemistich?: unknown }).secondHemistich ?? '').trim(),
        )
      : [],
  };
}

function applyContentModePostProcess(
  passages: MistralExtractedPassage[],
  questions: MistralExtractedQuestion[],
  contentMode: ExtractionContentMode,
): { passages: MistralExtractedPassage[]; questions: MistralExtractedQuestion[] } {
  const expanded = expandMultiPartQuestions(
    normalizePassages(passages),
    propagateSharedQuestionStem(dedupeByNumber(questions)),
  );

  if (contentMode === 'general') {
    return {
      passages: [],
      questions: expanded.questions.map((q) => ({ ...q, passage_id: null })),
    };
  }

  if (contentMode === 'reading_passage') {
    // لا تطوي القطعة حتى لو ارتبط بها سؤال واحد — المدرس اختار وضع القطع صراحةً
    return { passages: expanded.passages, questions: expanded.questions };
  }

  // auto = السلوك السابق
  return foldSingletonPassages(expanded.passages, expanded.questions);
}

async function parseQuestionsWithChat(
  documentText: string,
  filename: string,
  inferCorrectAnswer: boolean,
  chatModelOverride?: string,
  pageImages: VisionPageImage[] = [],
  subject?: string | null,
  contentMode: ExtractionContentMode = 'auto',
  userNotes: string | null = null,
): Promise<{
  passages: MistralExtractedPassage[];
  questions: MistralExtractedQuestion[];
  notes?: string;
  chatModel: string;
}> {
  const { apiKey, apiBaseUrl } = getMistralConfig();
  let chatModel = resolveChatModel(chatModelOverride);
  // DeepSeek نصّي فقط — لصفحات الصور (2×2 / اختيارات رسومية) نستخدم Mistral Vision تلقائيًا
  if (pageImages.length > 0 && isDeepSeekChatModel(chatModel)) {
    logger.warn(
      { requested: chatModel, fallback: DEFAULT_MISTRAL_CHAT_MODEL, pages: pageImages.length },
      'question extraction: DeepSeek is text-only; using Mistral vision for page images',
    );
    chatModel = DEFAULT_MISTRAL_CHAT_MODEL;
  }
  const useDeepSeek = isDeepSeekChatModel(chatModel);
  const hasPageImages = pageImages.length > 0 && !useDeepSeek;
  const mode = resolveExtractionMode(subject);

  if (useDeepSeek && !config.DEEPSEEK_API_KEY?.trim()) {
    throw new HttpError(503, 'DEEPSEEK_API_KEY غير مُعد في البيئة');
  }

  const prompt = buildQuestionExtractionPrompt(documentText, filename, {
    inferCorrectAnswer,
    hasPageImages,
    subject,
    contentMode,
    userNotes,
  });

  const userContent: unknown = hasPageImages
    ? [
        { type: 'text', text: prompt },
        ...pageImages.slice(0, 6).map((image) => ({
          type: 'image_url' as const,
          image_url: `data:${image.mime};base64,${image.base64}`,
        })),
      ]
    : prompt;

  const systemContent =
    contentMode === 'reading_passage'
      ? 'أنت AI متخصص في استخراج قطع القراءة وأسئلة الفهم من الصور. ضع نص القطعة كاملاً في passages[] واربط كل سؤال تابع بـ passage_id. لا تختصر القطعة ولا تخترع نصاً. أخرج JSON صالح فقط بلا markdown.'
      : contentMode === 'general'
        ? 'أنت AI متخصص في استخراج الأسئلة المستقلة من الصور. لا تستخدم passages[] — أي تمهيد قصير داخل stimulus_text. أخرج JSON صالح فقط بلا markdown.'
        : mode === 'ARABIC_HIGH_ACCURACY_MODE'
          ? 'أنت AI متخصص في تحليل واقتطاع أسئلة الامتحانات من الصور. للغة العربية: دقة قصوى في التشكيل والهمزات وبيوت الشعر. اكتشف قطعة القراءة إن وُجدت وضعها في passages[] مرة واحدة مع passage_id. أخرج JSON صالح فقط بلا markdown.'
          : 'أنت AI متخصص في تحليل واقتطاع أسئلة الامتحانات من الصور وتحويلها إلى JSON. اكتشف قطعة القراءة إن وُجدت وضعها في passages[] مرة واحدة مع passage_id. افهم حدود كل سؤال ثم أخرج JSON صالح فقط بلا markdown.';

  const runChat = async (model: string, content: unknown) => {
    const deepseek = isDeepSeekChatModel(model);
    const endpoint = deepseek
      ? `${config.DEEPSEEK_API_URL}/v1/chat/completions`
      : `${apiBaseUrl}/chat/completions`;
    const bearer = deepseek ? config.DEEPSEEK_API_KEY : apiKey;
    const response = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: inferCorrectAnswer ? 0.2 : mode === 'ARABIC_HIGH_ACCURACY_MODE' ? 0.05 : 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: systemContent,
          },
          { role: 'user', content },
        ],
      }),
    }, { label: deepseek ? 'deepseek-chat' : 'mistral-chat', timeoutMs: 180000 });
    return response;
  };

  let response = await runChat(chatModel, userContent);
  let usedModel = chatModel;
  const textOnlyPrompt = buildQuestionExtractionPrompt(documentText, filename, {
    inferCorrectAnswer,
    hasPageImages: false,
    subject,
    contentMode,
    userNotes,
  });

  if (!response.ok && hasPageImages && response.status >= 400 && response.status < 500) {
    const errBody = await response.text();
    logger.warn(
      { status: response.status, body: errBody.slice(0, 300) },
      'vision question extraction failed — retrying text-only OCR',
    );
    usedModel = resolveChatModel(chatModelOverride);
    response = await runChat(usedModel, textOnlyPrompt);
  }

  if (
    !response.ok &&
    response.status === 403 &&
    !isDeepSeekChatModel(usedModel) &&
    usedModel !== DEFAULT_MISTRAL_CHAT_MODEL
  ) {
    const errBody = await response.text();
    logger.warn(
      { status: response.status, model: usedModel, body: errBody.slice(0, 300) },
      'chat model not allowed on this Mistral tier — retrying with medium',
    );
    usedModel = DEFAULT_MISTRAL_CHAT_MODEL;
    response = await runChat(usedModel, hasPageImages ? userContent : textOnlyPrompt);
  }

  if (!response.ok) {
    const errBody = await response.text();
    const provider = isDeepSeekChatModel(usedModel) ? 'DeepSeek' : 'Mistral';
    if (response.status === 401) {
      throw new HttpError(
        502,
        isDeepSeekChatModel(usedModel)
          ? 'DeepSeek رفض مفتاح API (401). تحقق من DEEPSEEK_API_KEY'
          : 'Mistral رفض مفتاح API (401). تحقق من MISTRAL_API_KEY في https://console.mistral.ai',
      );
    }
    throw new HttpError(
      response.status >= 500 ? 502 : 400,
      `${provider} Chat failed (${response.status}): ${errBody.slice(0, 500)}`,
    );
  }

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
  };
  if (json.choices?.[0]?.finish_reason === 'length') {
    // The JSON was cut at the output-token limit; the caller retries with fewer pages.
    throw new HttpError(502, CHAT_OUTPUT_TRUNCATED);
  }
  const content = json.choices?.[0]?.message?.content;
  if (!content) {
    throw new HttpError(
      502,
      `${isDeepSeekChatModel(usedModel) ? 'DeepSeek' : 'Mistral'} Chat returned empty response`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new HttpError(502, 'Mistral Chat returned invalid JSON');
  }

  parsed = normalizeExtractionPayload(parsed);

  const validatedResult = MistralQuestionExtractionSchema.safeParse(parsed);
  if (!validatedResult.success) {
    const issueSummary = validatedResult.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .slice(0, 5)
      .join('; ');
    throw new HttpError(502, `Mistral Chat returned invalid question structure: ${issueSummary}`);
  }

  const validated = validatedResult.data;
  const folded = applyContentModePostProcess(
    normalizePassages(validated.passages),
    dedupeByNumber(validated.questions),
    contentMode,
  );
  const repairedQuestions = repairSparseTextOptions(folded.questions, documentText, {
    repairOptions: !hasPageImages,
  });
  let sanitizedQuestions = repairedQuestions.map((q, _i, arr) => sanitizeMcqOptions(q, arr));
  // بعد حذف الاختيارات الملوّثة: أعد المحاولة لاستكمال أ–د من الـ slice فقط
  sanitizedQuestions = repairSparseTextOptions(sanitizedQuestions, documentText, {
    repairOptions: !hasPageImages,
  }).map((q, _i, arr) =>
    sanitizeMcqOptions(q, arr),
  );
  return {
    passages: folded.passages,
    questions: sanitizedQuestions,
    notes: validated.notes,
    chatModel: usedModel,
  };
}

type VisionPageImage = { pageIndex: number; mime: string; base64: string };

function readUploadedFileBuffer(file: Express.Multer.File): Buffer | null {
  if (file.buffer?.length) return file.buffer;
  if (file.path && fs.existsSync(file.path)) return fs.readFileSync(file.path);
  return null;
}

/**
 * High-resolution page rasters for figure crops, keyed by OCR page.index.
 * PDF: pages that have OCR images/tables, plus scanned pages (no text layer) where
 * OCR may have missed figures. Images: every uploaded photo.
 */
async function collectPageRasters(
  files: Express.Multer.File[],
  ocr: MistralOcrResult,
): Promise<Map<number, PageRaster>> {
  const map = new Map<number, PageRaster>();
  if (files.length === 0) return map;

  const primary = files[0];
  if (files.length === 1 && MistralOcrService.resolveSupportedMime(primary).includes('pdf')) {
    const pdf = readUploadedFileBuffer(primary);
    if (!pdf) return map;
    const allPages = ocr.pages.map((page) => page.index);
    const withFigures = ocr.pages
      .filter((page) => page.images.length > 0 || (page.tables?.length ?? 0) > 0)
      .map((page) => page.index);
    const scanned = await pdfPagesWithoutText(pdf, allPages);
    const rendered = await renderPdfPages(pdf, [...new Set([...withFigures, ...scanned])]);
    for (const [index, raster] of rendered) {
      map.set(index, { ...raster, scanned: raster.scanned || scanned.has(index) });
    }
    return map;
  }

  // One page per image (multi-image uploads use sequential page indices 0..n-1).
  for (let i = 0; i < files.length; i++) {
    const page = ocr.pages.find((p) => p.index === i) ?? (files.length === 1 ? ocr.pages[0] : undefined);
    if (!page) continue;
    const buffer = readUploadedFileBuffer(files[i]);
    if (!buffer) continue;
    const raster = await imageRaster(buffer, page.dimensions);
    if (raster) map.set(page.index, raster);
  }
  return map;
}

const MAX_VISION_FILE_BYTES = 5 * 1024 * 1024;

function collectVisionPagesFromFiles(files: Express.Multer.File[]): VisionPageImage[] {
  const out: VisionPageImage[] = [];
  let pageIndex = 0;
  for (const file of files) {
    const mime = MistralOcrService.resolveSupportedMime(file);
    if (mime.includes('pdf')) return [];

    let buffer = file.buffer;
    if (!buffer?.length && file.path && fs.existsSync(file.path)) {
      buffer = fs.readFileSync(file.path);
    }
    if (buffer?.length && buffer.length <= MAX_VISION_FILE_BYTES) {
      out.push({ pageIndex, mime, base64: buffer.toString('base64') });
    }
    pageIndex += 1;
  }
  return out;
}

/** Soft limits so huge PDFs don't blow the chat context window or the output limit. */
const CHAT_BATCH_MAX_PAGES = 8;
const CHAT_OUTPUT_TRUNCATED = 'CHAT_OUTPUT_TRUNCATED';
const CHAT_BATCH_MAX_PAGES_WITH_VISION = 6;
const CHAT_BATCH_MAX_CHARS = 90_000;

function chunkOcrPagesForChat(ocr: MistralOcrResult, imagesPerPage = 0): MistralOcrResult[] {
  // Vision requests carry at most CHAT_BATCH_MAX_PAGES_WITH_VISION images.
  const maxPages =
    imagesPerPage > 0
      ? Math.max(1, Math.floor(CHAT_BATCH_MAX_PAGES_WITH_VISION / imagesPerPage))
      : CHAT_BATCH_MAX_PAGES;
  if (ocr.pages.length <= maxPages) {
    const chars = buildDocumentContext(ocr).length;
    if (chars <= CHAT_BATCH_MAX_CHARS) return [ocr];
  }

  const batches: MistralOcrResult[] = [];
  let currentPages: MistralOcrResult['pages'] = [];
  let currentChars = 0;

  const flush = () => {
    if (currentPages.length === 0) return;
    const pages = currentPages;
    const text = pages
      .map((p) => p.markdown.trim())
      .filter(Boolean)
      .join('\n\n---\n\n');
    batches.push({
      ...ocr,
      pages,
      text,
      page_count: pages.length,
    });
    currentPages = [];
    currentChars = 0;
  };

  for (const page of ocr.pages) {
    const pageChars = (page.markdown?.length ?? 0) + 64;
    if (
      currentPages.length > 0 &&
      (currentPages.length >= maxPages ||
        currentChars + pageChars > CHAT_BATCH_MAX_CHARS)
    ) {
      flush();
    }
    currentPages.push(page);
    currentChars += pageChars;
  }
  flush();

  return batches.length > 0 ? batches : [ocr];
}

function prefixPassageIds(
  passages: MistralExtractedPassage[],
  questions: MistralExtractedQuestion[],
  prefix: string,
): { passages: MistralExtractedPassage[]; questions: MistralExtractedQuestion[] } {
  if (!prefix) return { passages, questions };
  return {
    passages: passages.map((p) => ({
      ...p,
      passage_id: `${prefix}${p.passage_id}`,
    })),
    questions: questions.map((q) => ({
      ...q,
      passage_id: q.passage_id ? `${prefix}${q.passage_id}` : q.passage_id,
    })),
  };
}

async function parseQuestionsWithChatBatched(
  ocr: MistralOcrResult,
  inferCorrectAnswer: boolean,
  chatModelOverride?: string,
  pageImages: VisionPageImage[] = [],
  subject?: string | null,
  contentMode: ExtractionContentMode = 'auto',
  userNotes: string | null = null,
): Promise<{
  passages: MistralExtractedPassage[];
  questions: MistralExtractedQuestion[];
  notes?: string;
  chatModel: string;
}> {
  const imagesPerPage = pageImages.reduce((max, image, _i, all) => {
    const count = all.filter((other) => other.pageIndex === image.pageIndex).length;
    return Math.max(max, count);
  }, 0);
  const batches = chunkOcrPagesForChat(ocr, imagesPerPage);
  const imagesForBatch = (batch: MistralOcrResult) => {
    const indexes = new Set(batch.pages.map((page) => page.index));
    return pageImages.filter((image) => indexes.has(image.pageIndex)).slice(0, 6);
  };
  const sliceBatch = (batch: MistralOcrResult, pages: MistralOcrResult['pages']): MistralOcrResult => ({
    ...batch,
    pages,
    page_count: pages.length,
    text: pages.map((p) => p.markdown.trim()).filter(Boolean).join('\n\n---\n\n'),
  });

  type ChatResult = Awaited<ReturnType<typeof parseQuestionsWithChat>>;
  // A batch whose answer hits the output limit is split in half and retried.
  const runBatch = async (batch: MistralOcrResult, label: string): Promise<ChatResult[]> => {
    try {
      return [
        await parseQuestionsWithChat(
          buildDocumentContext(batch),
          label,
          inferCorrectAnswer,
          chatModelOverride,
          imagesForBatch(batch),
          subject,
          contentMode,
          userNotes,
        ),
      ];
    } catch (error) {
      if (!(error instanceof HttpError) || error.message !== CHAT_OUTPUT_TRUNCATED) throw error;
      if (batch.pages.length < 2) {
        throw new HttpError(502, 'الصفحة فيها أسئلة أكثر من حد رد النموذج — جرّب نطاق صفحات أصغر أو صورًا منفصلة');
      }
      const mid = Math.ceil(batch.pages.length / 2);
      logger.warn({ pages: batch.pages.length }, 'question extraction output truncated — splitting batch');
      return [
        ...(await runBatch(sliceBatch(batch, batch.pages.slice(0, mid)), `${label} [a]`)),
        ...(await runBatch(sliceBatch(batch, batch.pages.slice(mid)), `${label} [b]`)),
      ];
    }
  };

  // Two batches at a time; results keep page order.
  const perBatch: ChatResult[][] = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const i = next++;
      if (!buildDocumentContext(batches[i]).trim()) {
        perBatch[i] = [];
        continue;
      }
      const label =
        batches.length === 1 ? ocr.filename : `${ocr.filename} [pages-batch ${i + 1}/${batches.length}]`;
      perBatch[i] = await runBatch(batches[i], label);
    }
  };
  await Promise.all([worker(), worker()]);
  const results = perBatch.flat();

  if (results.length === 1) return results[0];

  const allPassages: MistralExtractedPassage[] = [];
  const allQuestions: MistralExtractedQuestion[] = [];
  const notesParts: string[] = [];
  let chatModel = '';

  results.forEach((result, i) => {
    chatModel = result.chatModel;
    const remapped = prefixPassageIds(result.passages, result.questions, `b${i + 1}_`);
    allPassages.push(...remapped.passages);
    allQuestions.push(...remapped.questions);
    if (result.notes?.trim()) notesParts.push(result.notes.trim());
  });

  if (allQuestions.length === 0 && allPassages.length === 0) {
    throw new HttpError(400, 'لم يُستخرج أي أسئلة من الملف');
  }

  const folded = applyContentModePostProcess(allPassages, allQuestions, contentMode);

  return {
    passages: folded.passages,
    questions: folded.questions,
    notes: notesParts.length ? notesParts.join('\n') : undefined,
    chatModel: chatModel || resolveChatModel(),
  };
}

export class MistralQuestionExtractionService {
  /**
   * Pipeline: OCR → فهم تخطيط الصفحة (صور إن وُجدت + markdown) → أسئلة JSON
   */
  static async extractQuestionsFromFile(
    file: Express.Multer.File,
    options: MistralQuestionExtractionOptions = {},
  ): Promise<MistralQuestionExtractionResult> {
    return this.extractQuestionsFromFiles([file], options);
  }

  static async extractQuestionsFromFiles(
    files: Express.Multer.File[],
    options: MistralQuestionExtractionOptions = {},
  ): Promise<MistralQuestionExtractionResult> {
    assertMistralConfigured();

    if (files.length === 0) {
      throw new HttpError(400, 'يجب رفع ملف واحد على الأقل');
    }

    const inferCorrectAnswer = options.inferCorrectAnswer ?? false;
    const includeQuestionImages = options.includeQuestionImages ?? true;
    const requestedChatModel = options.chatModel?.trim();
    const ocrModel = options.ocrModel?.trim();
    const subject = options.subject?.trim() || null;
    const contentMode = normalizeExtractionContentMode(options.contentMode);

    const pdfFiles = files.filter((f) => {
      const mime = MistralOcrService.resolveSupportedMime(f);
      return mime.includes('pdf');
    });
    const imageFiles = files.filter((f) => {
      const mime = MistralOcrService.resolveSupportedMime(f);
      return !mime.includes('pdf');
    });

    if (pdfFiles.length && imageFiles.length) {
      throw new HttpError(400, 'لا يمكن رفع PDF وصور معاً في طلب واحد');
    }
    if (pdfFiles.length > 1) {
      throw new HttpError(400, 'ارفع ملف PDF واحد فقط');
    }

    const pages =
      pdfFiles.length > 0
        ? parsePdfPageRange(options.startPage, options.endPage)
        : undefined;

    if (pages && imageFiles.length > 0) {
      throw new HttpError(400, 'نطاق الصفحات متاح لملفات PDF فقط');
    }

    const ocrOptions = {
      annotateImages: includeQuestionImages,
      includeImageBase64: includeQuestionImages,
      ocrModel,
      pages,
    };

    let ocr =
      files.length === 1
        ? await MistralOcrService.extractTextFromFile(files[0], ocrOptions)
        : await MistralOcrService.extractTextFromFiles(files, ocrOptions);

    // Vision input: marked page previews (figure ids drawn on the page) when figures
    // are cropped; otherwise the raw photos as before.
    let pageImages = collectVisionPagesFromFiles(files);
    let printedNumbers: Promise<PrintedNumber[]> = Promise.resolve([]);
    let rasters: Map<number, PageRaster> | undefined;
    if (includeQuestionImages) {
      rasters = await collectPageRasters(files, ocr);
      if (rasters.size > 0) {
        const refined = await refineOcrFigures(ocr, rasters);
        ocr = refined.ocr;
        // Printed question numbers of photographed pages — read next to the main call.
        const stripsByPage = new Map<number, string[]>();
        for (const preview of refined.previews) {
          if (preview.kind !== 'strip') continue;
          stripsByPage.set(preview.pageIndex, [...(stripsByPage.get(preview.pageIndex) ?? []), preview.base64]);
        }
        printedNumbers = Promise.all(
          [...stripsByPage].map(([pageIndex, strips]) => readPrintedNumbers(pageIndex, strips)),
        ).then((perPage) => perPage.flat());
        const previewPages = new Set(refined.previews.map((preview) => preview.pageIndex));
        pageImages = [
          ...refined.previews,
          ...pageImages.filter((image) => !previewPages.has(image.pageIndex)),
        ].sort((a, b) => a.pageIndex - b.pageIndex);
      }
    }

    return this.extractQuestionsFromOcr(ocr, {
      inferCorrectAnswer,
      includeQuestionImages,
      requestedChatModel,
      subject,
      contentMode,
      userNotes: options.userNotes,
      sourceFiles: files.map((f) => ({
        filename: f.originalname || f.filename,
        mime_type: MistralOcrService.resolveSupportedMime(f),
      })),
      pageImages,
      printedNumbers,
      rasters,
      pageRange:
        pages && pages.length > 0
          ? {
              start_page: pages[0] + 1,
              end_page: pages[pages.length - 1] + 1,
              pages_processed: pages.length,
            }
          : undefined,
    });
  }

  private static async extractQuestionsFromOcr(
    ocr: MistralOcrResult,
    opts: {
      inferCorrectAnswer: boolean;
      includeQuestionImages: boolean;
      requestedChatModel?: string;
      subject?: string | null;
      contentMode?: ExtractionContentMode;
      userNotes?: string | null;
      sourceFiles?: Array<{ filename: string; mime_type: string }>;
      pageImages?: VisionPageImage[];
      printedNumbers?: Promise<PrintedNumber[]>;
      rasters?: Map<number, PageRaster>;
      pageRange?: MistralQuestionExtractionResult['page_range'];
    },
  ): Promise<MistralQuestionExtractionResult> {
    const documentContext = buildDocumentContext(ocr);
    if (!documentContext.trim()) {
      throw new HttpError(400, 'لم يُستخرج أي نص من الملف — تأكد أن الصورة/PDF واضحة');
    }

    const contentMode = normalizeExtractionContentMode(opts.contentMode);
    const extractedImages = extractOcrImages(ocr);
    const { passages, questions, notes, chatModel } = await parseQuestionsWithChatBatched(
      ocr,
      opts.inferCorrectAnswer,
      opts.requestedChatModel,
      opts.pageImages ?? [],
      opts.subject,
      contentMode,
      sanitizeExtractionUserNotes(opts.userNotes),
    );
    const positions = collectFigurePositions(ocr);
    const printed = opts.printedNumbers ? await opts.printedNumbers.catch(() => []) : [];
    let questionsWithPassages = fillMissingPassageIds(
      canonicalizeImageIds(questions, extractedImages),
      passages,
    );
    if (contentMode === 'general') {
      questionsWithPassages = questionsWithPassages.map((q) => ({ ...q, passage_id: null }));
    }
    // أرفق نص القطعة مع كل سؤال مرتبط (حقل إضافي غير كاسر للتوافق)
    const passageById = new Map(passages.map((p) => [p.passage_id, p]));
    questionsWithPassages = questionsWithPassages.map((q) => {
      const linked = q.passage_id ? passageById.get(q.passage_id) : null;
      if (!linked) return q;
      return {
        ...q,
        passage_text: linked.content,
        passage_title: linked.title ?? null,
      } as MistralExtractedQuestion & { passage_text?: string; passage_title?: string | null };
    });
    const attachedQuestions = opts.includeQuestionImages
      ? repairImageChoiceOptions(
          shareHeadFiguresAcrossPoints(
            attachOcrImages(
              attachTablesByMarkdownProximity(questionsWithPassages, ocr, extractedImages),
              extractedImages,
            ),
          ),
          extractedImages,
          documentContext,
          positions,
        )
      : questionsWithPassages.map((q) => ({ ...q, question_images: [] }));

    const sanitized = retypeOrphanChoiceImages(
      bindFigureReferenceOptions(
        applyPrintedOptionOrder(
          applyPrintedNumbersAfterDedupe(
            fixUnprintedDigitLabels(
              attachedQuestions.map((q, _i, arr) => sanitizeMcqOptions(q, arr)),
              documentContext,
            ),
            printed,
          ),
          ocr,
        ),
        positions,
      ),
    );
    // Short symbol options on photographed pages: re-read from an enlarged crop.
    const regionChecked = await applyMarkedAnswers(
      orderCaptionedImageOptions(
        captionImageOptions(await refineSymbolOptionsFromRegions(sanitized, ocr, opts.rasters), ocr, positions),
        ocr,
      ),
      ocr,
      opts.rasters,
      positions,
    );
    // With page images the model matched figures by sight (marked previews); the text
    // heuristic that moves figures between questions would only undo that.
    let questionsWithImages = (opts.pageImages?.length ?? 0) > 0
      ? regionChecked
      : relocateMisplacedFigures(regionChecked);
    let imageUploadWarnings: string[] = [];
    if (opts.includeQuestionImages) {
      // A row of figures with no real option text is the choices themselves
      // (two cell drawings labeled ١ / ٢). Don't merge them into the question image.
      questionsWithImages = promoteRowFiguresToChoices(questionsWithImages, positions);
      questionsWithImages = await combineMultiImageFigures(
        await regionCropStemFigures(questionsWithImages, ocr, positions, opts.rasters),
        positions,
      );
      const uploadResult = await uploadQuestionImagesToCloudinary(questionsWithImages);
      questionsWithImages = hydrateOptionImageUrls(uploadResult.questions);
      imageUploadWarnings = uploadResult.warnings;
    }

    // Question boundaries from OCR geometry + semantic checks. Flags only: the
    // extracted text, options and crops are never rewritten here.
    const bounds = computeQuestionBounds(questionsWithImages, ocr, positions);
    const pageSizes = new Map(
      ocr.pages.map((p) => [p.index, { width: p.dimensions?.width, height: p.dimensions?.height }] as const),
    );
    questionsWithImages = validateExtractedQuestions(
      questionsWithImages.map((q, i) => ({ ...q, bounding_box: bounds[i] })),
      { expectImageUrls: opts.includeQuestionImages, pageSizes },
    );

    const resolvedContentType =
      contentMode === 'general'
        ? 'general'
        : contentMode === 'reading_passage' || passages.length > 0
          ? 'reading_passage'
          : 'general';

    return {
      filename: ocr.filename,
      mime_type: ocr.mime_type,
      document_type: ocr.document_type,
      page_count: ocr.page_count,
      question_count: questionsWithImages.length,
      ocr_model: ocr.model,
      chat_model: chatModel,
      infer_correct_answer: opts.inferCorrectAnswer,
      subject: opts.subject?.trim() || undefined,
      extraction_mode: resolveExtractionMode(opts.subject),
      extraction_content_mode: contentMode,
      content_type: resolvedContentType,
      passages: contentMode === 'general' ? [] : passages,
      extracted_images: opts.includeQuestionImages ? collectQuestionImages(questionsWithImages) : [],
      questions: questionsWithImages,
      notes,
      ...(opts.sourceFiles && opts.sourceFiles.length > 1 && { source_files: opts.sourceFiles }),
      ...(opts.pageRange && { page_range: opts.pageRange }),
      ...(imageUploadWarnings.length > 0 && { image_upload_warnings: imageUploadWarnings }),
    };
  }
}
