import type {
  MistralExtractedPassage,
  MistralExtractedQuestion,
} from '../types/mistralQuestionExtraction';
import { isValidMistralOptionCount, MIN_MCQ_OPTIONS } from '../types/mistralQuestionExtraction';

function isSubQuestionSourceNumber(sourceNumber?: string | null): boolean {
  if (!sourceNumber?.trim()) return false;
  return /^\d+\s*[-–]\s*\d+/.test(sourceNumber.trim());
}

function combineStemWithPart(stem: string, part: string): string {
  const normalizedStem = stem.trim();
  const normalizedPart = part.trim();
  if (!normalizedPart) return normalizedStem;
  if (!normalizedStem) return normalizedPart;
  if (normalizedPart.includes(normalizedStem)) return normalizedPart;

  if (normalizedStem.endsWith(':') || normalizedStem.endsWith('：')) {
    return `${normalizedStem} ${normalizedPart}`;
  }
  return `${normalizedStem}\n${normalizedPart}`;
}

function looksLikeSharedStemSubQuestions(
  passage: MistralExtractedPassage,
  group: MistralExtractedQuestion[],
): boolean {
  if (group.length < 2) return false;

  const subBySource = group.filter((q) => isSubQuestionSourceNumber(q.source_number));
  if (subBySource.length >= 2) return true;

  const withOptions = group.filter(
    (q) => q.options.length >= MIN_MCQ_OPTIONS && isValidMistralOptionCount(q.options.length),
  );
  if (withOptions.length < 2) return false;

  const stem = passage.content.trim();
  if (!stem) return false;

  const shortFragments = withOptions.filter((q) => {
    const text = q.question_text.trim();
    return text.length > 0 && text.length <= Math.max(120, stem.length * 0.75);
  });

  return shortFragments.length >= 2;
}

/** «في ضوء ذلك أجب:» / «ادرسه ثم أجب:» — نهاية رأس السؤال قبل النقاط. */
const SHARED_STEM_CUE =
  /(?:في\s+ضوء\s+(?:ذلك|ما\s+سبق)\s+)?(?:ادرس(?:ه|ها|هم)?(?:\s+جيداً|\s+جيدًا)?\s+ثم\s+)?أجب(?:\s+عما\s+(?:يلي|يأتي))?(?:\s+عن\s+(?:ال)?أسئلة\s+التالية)?\s*[:：]?/gu;

/**
 * يقسم نص النقطة الأولى إلى رأس مشترك + نص النقطة.
 * الرأس هو كل ما يسبق آخر «أجب:».
 */
export function splitSharedStem(text: string): { stem: string; point: string } | null {
  const source = text.trim();
  if (source.length < 30) return null;
  const matches = [...source.matchAll(SHARED_STEM_CUE)];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  const end = (last.index ?? 0) + last[0].length;
  const stem = source.slice(0, end).trim();
  const point = source.slice(end).trim();
  if (stem.length < 20) return null;
  return { stem, point };
}

function alreadyHasStem(text: string, stem: string): boolean {
  const head = stem.replace(/\s+/g, ' ').trim().slice(0, 48);
  return head.length >= 16 && text.replace(/\s+/g, ' ').includes(head);
}

function openingKey(text: string): string {
  return text
    .replace(/^\(\s*[0-9٠-٩]+\s*\)\s*/, '')
    .replace(/^[0-9٠-٩]+\s*[-–.)]\s*/, '')
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .join(' ');
}

function parenLabels(text: string): Set<string> {
  return new Set([...text.matchAll(/[(\[]\s*([^\s)\]]{1,4})\s*[)\]]/gu)].map((match) => match[1]));
}

type QuestionImageRef = NonNullable<MistralExtractedQuestion['question_images']>[number];

function isTableImage(image: QuestionImageRef): boolean {
  return (
    (image.image_type || '').toLowerCase() === 'table' ||
    /^tbl-|\.html?$/i.test(image.image_id || '')
  );
}

function isChoiceImage(image: QuestionImageRef): boolean {
  return (image.image_type || '').toLowerCase().includes('choice');
}

function questionBlob(question: MistralExtractedQuestion): string {
  return [question.question_text, ...(question.options ?? []).map((option) => option.text)]
    .filter(Boolean)
    .join(' ');
}

/**
 * نقطة تابعة لنفس الرأس: ليست سؤالاً جديداً، وتشترك مع النقطة الأولى
 * في بداية الصياغة أو في رمز من الرأس مثل (س) أو في نفس الصورة.
 */
function looksLikeSubPoint(
  question: MistralExtractedQuestion,
  stem: string,
  pointOpening: string,
  stemLabels: Set<string>,
  headImageIds: string[],
): boolean {
  const text = (question.question_text || '').trim();
  if (!text || text.length > 240) return false;
  if (alreadyHasStem(text, stem)) return true;

  const own = splitSharedStem(text);
  if (own && own.stem.length >= 20 && !alreadyHasStem(stem, own.stem)) return false;
  if (/(?:الشكل\s+المقابل|الشكل\s+التالي|ادرس\s+الشكل)/u.test(text) && text.length > 80) return false;

  const imageIds = (question.question_images ?? []).map((image) => image.image_id);
  if (headImageIds.length && imageIds.length) {
    if (imageIds.some((id) => headImageIds.includes(id))) return true;
    // Its own drawing: a different question. Only a table (the answer grid of this
    // point) is compatible with sharing the head's figure.
    if ((question.question_images ?? []).some((image) => !isTableImage(image))) return false;
  }

  if (pointOpening && openingKey(text) === pointOpening) return true;
  if (/^\(\s*[0-9٠-٩]+\s*\)/.test(text)) return true;
  const labels = parenLabels(questionBlob(question));
  for (const label of labels) {
    if (stemLabels.has(label)) return true;
  }
  return false;
}

function withSharedStem(
  question: MistralExtractedQuestion,
  stem: string,
  headImages: MistralExtractedQuestion['question_images'],
): MistralExtractedQuestion {
  const point = (question.question_text || '').trim();
  // The figure of the head belongs to every point. A point keeps its own drawing, or its
  // own table (answer grid) next to the shared figure.
  const own = question.question_images ?? [];
  const ownIds = new Set(own.map((image) => image.image_id));
  const shared = (headImages ?? []).filter(
    (image) => !ownIds.has(image.image_id) && !isChoiceImage(image),
  );
  const ownHasFigure = own.some((image) => !isTableImage(image));
  const images = ownHasFigure || shared.length === 0 ? own : [...shared, ...own];
  const imagesChanged = images.length !== own.length;
  if (alreadyHasStem(point, stem)) {
    return imagesChanged ? { ...question, question_images: images } : question;
  }

  const questionText = combineStemWithPart(stem, point);
  const blocks = [...(question.display_blocks ?? [])];
  const displayBlocks = blocks.some(
    (block) => block.role === 'stimulus' && alreadyHasStem(block.text, stem),
  )
    ? blocks
    : [{ role: 'stimulus' as const, text: stem }, ...blocks];

  return {
    ...question,
    question_text: questionText,
    stimulus_text: question.stimulus_text?.trim() ? question.stimulus_text : stem,
    prompt_text: question.prompt_text?.trim() || point || question.prompt_text,
    display_blocks: displayBlocks.length ? displayBlocks : question.display_blocks,
    question_images: images,
  };
}

/**
 * سؤال متعدد النقاط يُقسَم لأسئلة مستقلة، والرأس يبقى في الأولى فقط.
 * انسخ الرأس (حتى «أجب:») إلى كل نقطة تابعة.
 */
export function propagateSharedQuestionStem(
  questions: MistralExtractedQuestion[],
): MistralExtractedQuestion[] {
  const out = questions.map((question) => ({ ...question }));
  let i = 0;
  while (i < out.length) {
    const split = splitSharedStem(out[i].question_text || '');
    if (!split) {
      i += 1;
      continue;
    }
    const pointOpening = openingKey(split.point);
    // Symbols of the head: its stem and its own point/choices («(س)، (ص)» of a figure).
    const stemLabels = new Set([...parenLabels(split.stem), ...parenLabels(questionBlob(out[i]))]);
    const headImages = (out[i].question_images ?? []).map((image) => ({ ...image }));
    const headImageIds = headImages.map((image) => image.image_id);
    let j = i + 1;
    while (
      j < out.length &&
      looksLikeSubPoint(out[j], split.stem, pointOpening, stemLabels, headImageIds)
    ) {
      out[j] = withSharedStem(out[j], split.stem, headImages);
      j += 1;
    }
    i = Math.max(j, i + 1);
  }
  return out;
}

/**
 * Ids of the figures question `index` shares with the head of its multi-part question:
 * figures of an earlier question whose shared head this question carries.
 */
export function sharedHeadFigureIds(
  questions: MistralExtractedQuestion[],
  index: number,
): Set<string> {
  const ids = new Set<string>();
  const text = questions[index]?.question_text || '';
  for (let h = 0; h < index; h++) {
    const split = splitSharedStem(questions[h].question_text || '');
    if (!split || !alreadyHasStem(text, split.stem)) continue;
    for (const image of questions[h].question_images ?? []) {
      if (!isChoiceImage(image) && !isTableImage(image)) ids.add(image.image_id);
    }
  }
  return ids;
}

/**
 * Figures reach the points only after OCR images are attached (the model often names the
 * figure just on the first point). Every following point that carries the shared head
 * gets the head's figure; a point keeps its own drawing, or its own table next to it.
 */
export function shareHeadFiguresAcrossPoints(
  questions: MistralExtractedQuestion[],
): MistralExtractedQuestion[] {
  const out = [...questions];
  for (let i = 0; i < out.length; i++) {
    const split = splitSharedStem(out[i].question_text || '');
    if (!split) continue;
    const headFigures = (out[i].question_images ?? []).filter(
      (image) => !isChoiceImage(image) && !isTableImage(image),
    );
    if (headFigures.length === 0) continue;
    for (let j = i + 1; j < out.length; j++) {
      if (!alreadyHasStem(out[j].question_text || '', split.stem)) break;
      const own = out[j].question_images ?? [];
      const ownIds = new Set(own.map((image) => image.image_id));
      const missing = headFigures.filter((image) => !ownIds.has(image.image_id));
      if (missing.length === 0 || own.some((image) => !isTableImage(image) && !isChoiceImage(image))) {
        continue;
      }
      out[j] = {
        ...out[j],
        question_images: [...missing.map((image) => ({ ...image })), ...own],
      };
    }
  }
  return out;
}

/**
 * When one numbered question has multiple MCQ sub-parts (2-1, 2-2, …),
 * merge the shared stem/passage into each sub-question so question_text is complete.
 */
export function expandMultiPartQuestions(
  passages: MistralExtractedPassage[],
  questions: MistralExtractedQuestion[],
): {
  passages: MistralExtractedPassage[];
  questions: MistralExtractedQuestion[];
} {
  const passageById = new Map(passages.map((passage) => [passage.passage_id, passage]));
  const questionsByPassage = new Map<string, MistralExtractedQuestion[]>();

  for (const question of questions) {
    const passageId = question.passage_id?.trim();
    if (!passageId) continue;
    const group = questionsByPassage.get(passageId) ?? [];
    group.push(question);
    questionsByPassage.set(passageId, group);
  }

  const passagesToRemove = new Set<string>();

  for (const [passageId, group] of questionsByPassage) {
    const passage = passageById.get(passageId);
    if (!passage || !looksLikeSharedStemSubQuestions(passage, group)) continue;

    const stem = passage.content.trim();
    for (const question of group) {
      question.question_text = combineStemWithPart(stem, question.question_text);
      question.passage_id = null;
      if (!question.stimulus_text?.trim()) {
        question.stimulus_text = stem;
        const rest = (question.display_blocks ?? []).filter((block) => block.role !== 'stimulus');
        question.display_blocks = [{ role: 'stimulus' as const, text: stem }, ...rest];
      }
    }
    passagesToRemove.add(passageId);
  }

  return {
    passages: passages.filter((passage) => !passagesToRemove.has(passage.passage_id)),
    questions,
  };
}

/**
 * اقتباس/جملة داخل سؤال واحد وُضعت خطأ في passages[] — ادمجها في نص السؤال.
 * القطعة الحقيقية (قراءة) تبقى إذا تبعها أكثر من سؤال.
 */
export function foldSingletonPassages(
  passages: MistralExtractedPassage[],
  questions: MistralExtractedQuestion[],
): {
  passages: MistralExtractedPassage[];
  questions: MistralExtractedQuestion[];
} {
  const questionsByPassage = new Map<string, MistralExtractedQuestion[]>();
  for (const question of questions) {
    const passageId = question.passage_id?.trim();
    if (!passageId) continue;
    const group = questionsByPassage.get(passageId) ?? [];
    group.push(question);
    questionsByPassage.set(passageId, group);
  }

  const passagesToRemove = new Set<string>();
  const passageById = new Map(passages.map((passage) => [passage.passage_id, passage]));

  for (const [passageId, group] of questionsByPassage) {
    if (group.length !== 1) continue;
    const passage = passageById.get(passageId);
    if (!passage?.content.trim()) continue;
    group[0].question_text = combineStemWithPart(passage.content, group[0].question_text);
    group[0].passage_id = null;
    if (!group[0].stimulus_text?.trim()) {
      group[0].stimulus_text = passage.content.trim();
      const rest = (group[0].display_blocks ?? []).filter((block) => block.role !== 'stimulus');
      group[0].display_blocks = [
        { role: 'stimulus' as const, text: passage.content.trim() },
        ...rest,
      ];
    }
    passagesToRemove.add(passageId);
  }

  return {
    passages: passages.filter((passage) => !passagesToRemove.has(passage.passage_id)),
    questions,
  };
}
