import { cleanOptionLabel, detectLabelScheme, labelRank } from '../utils/optionLabels';

/**
 * Semantic validation for extracted exam questions.
 *
 * Schema (zod) only checks shapes. This layer checks whether the extraction is
 * trustworthy: numbering, option order, missing images, figure ownership, and
 * question boundaries. It never rewrites content; it only marks questions with
 * `needs_review` and records the reasons so a teacher can check them.
 */

export type QuestionKind = 'text' | 'image' | 'mixed';

/** Page coordinates in OCR work units (same space as the page dimensions). */
export type QuestionBoundingBox = {
  page_index: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ValidatableOption = {
  label?: string | null;
  text?: string | null;
  image_id?: string | null;
  image_ids?: string[] | null;
  image_url?: string | null;
  image_urls?: string[] | null;
};

export type ValidatableImage = {
  image_id: string;
  image_url?: string | null;
  image_type?: string | null;
  page_index?: number | null;
};

export type ValidatableQuestion = {
  number: number;
  source_number?: string | null;
  question_text?: string | null;
  prompt_text?: string | null;
  options?: ValidatableOption[] | null;
  question_images?: ValidatableImage[] | null;
  correct_answer_index?: number | null;
  confidence?: number | null;
  bounding_box?: QuestionBoundingBox | null;
};

export type PageSize = { width?: number | null; height?: number | null };

export type QuestionReviewReason =
  | 'empty_question'
  | 'number_duplicate'
  | 'number_out_of_order'
  | 'number_gap_before'
  | 'options_count_invalid'
  | 'option_label_missing'
  | 'option_labels_unrecognized'
  | 'options_out_of_order'
  | 'option_empty'
  | 'option_image_not_uploaded'
  | 'question_image_not_uploaded'
  | 'answer_index_out_of_range'
  | 'low_confidence'
  | 'duplicate_question_text'
  | 'image_shared_with_other_question'
  | 'bbox_out_of_page'
  | 'bbox_overlap';

export type ReviewedQuestion<T extends ValidatableQuestion> = T & {
  question_kind: QuestionKind;
  needs_review: boolean;
  review_reasons: QuestionReviewReason[];
};

export const LOW_CONFIDENCE_THRESHOLD = 0.6;
/** Two question boxes on one page overlapping by more than this share of the smaller one. */
const BBOX_OVERLAP_RATIO = 0.1;

/** Choice thumbnails are options, not part of the question stem. */
export function isChoiceImage(image: Pick<ValidatableImage, 'image_type'>): boolean {
  const t = (image.image_type || '').toLowerCase();
  return t === 'choice_option' || t.includes('choice') || t.includes('option');
}

export function classifyQuestionKind(question: ValidatableQuestion): QuestionKind {
  const stemImages = (question.question_images ?? []).filter((img) => !isChoiceImage(img));
  if (stemImages.length === 0) return 'text';
  const hasText = Boolean((question.question_text || question.prompt_text || '').trim());
  return hasText ? 'mixed' : 'image';
}

function normalizeText(text: string | null | undefined): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .trim()
    .toLowerCase();
}

function optionImageIds(option: ValidatableOption): string[] {
  return [option.image_id, ...(option.image_ids ?? [])].filter(
    (id, i, arr): id is string => Boolean(id) && arr.indexOf(id) === i,
  );
}

function optionHasUpload(option: ValidatableOption): boolean {
  return Boolean(option.image_url || (option.image_urls ?? []).length);
}

function boxArea(b: { x: number; y: number; width: number; height: number }): number {
  return Math.max(0, b.width) * Math.max(0, b.height);
}

function boxIntersectionArea(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export type ValidateOptions = {
  /** True when the caller uploads crops; then a missing image_url is a real failure. */
  expectImageUrls: boolean;
  /** Page sizes by page_index, used to detect boxes that leave the page. */
  pageSizes?: Map<number, PageSize>;
};

/**
 * Validates a whole exam in source order. Returns the same questions (same content)
 * with `question_kind`, `needs_review` and `review_reasons` added.
 */
export function validateExtractedQuestions<T extends ValidatableQuestion>(
  questions: T[],
  opts: ValidateOptions,
): ReviewedQuestion<T>[] {
  const reasons: QuestionReviewReason[][] = questions.map(() => []);
  const add = (i: number, reason: QuestionReviewReason) => {
    if (!reasons[i].includes(reason)) reasons[i].push(reason);
  };

  // --- numbering (source order) ---
  let prev: number | null = null;
  questions.forEach((q, i) => {
    if (prev != null) {
      if (q.number === prev) add(i, 'number_duplicate');
      else if (q.number < prev) add(i, 'number_out_of_order');
      else if (q.number > prev + 1) add(i, 'number_gap_before');
    }
    prev = q.number;
  });

  // --- per-question checks ---
  const textOwners = new Map<string, number[]>();
  const imageOwners = new Map<string, number[]>();

  questions.forEach((q, i) => {
    const options = q.options ?? [];
    const stemImages = (q.question_images ?? []).filter((img) => !isChoiceImage(img));
    const hasText = Boolean((q.question_text || q.prompt_text || '').trim());

    if (!hasText && stemImages.length === 0 && options.length === 0) add(i, 'empty_question');

    // Options
    if (options.length > 0 && (options.length < 2 || options.length > 5)) {
      add(i, 'options_count_invalid');
    }
    if (options.length >= 2) {
      const labels = options.map((o) => cleanOptionLabel(o.label));
      if (labels.some((l) => !l)) {
        add(i, 'option_label_missing');
      } else {
        const scheme = detectLabelScheme(labels);
        if (!scheme) {
          add(i, 'option_labels_unrecognized');
        } else {
          const ranks = labels.map((l) => labelRank(l, scheme));
          if (ranks.some((r) => r == null)) add(i, 'option_labels_unrecognized');
          else {
            for (let k = 1; k < ranks.length; k++) {
              if ((ranks[k] as number) <= (ranks[k - 1] as number)) {
                add(i, 'options_out_of_order');
                break;
              }
            }
          }
        }
      }
    }
    for (const opt of options) {
      const ids = optionImageIds(opt);
      const hasText = Boolean((opt.text || '').trim());
      if (!hasText && ids.length === 0 && !optionHasUpload(opt)) add(i, 'option_empty');
      if (opt.image_id || (opt.image_ids ?? []).length) {
        if (opt.image_id && !optionHasUpload(opt) && opts.expectImageUrls) {
          add(i, 'option_image_not_uploaded');
        }
      }
    }

    // Stem images
    for (const img of stemImages) {
      if (opts.expectImageUrls && !img.image_url) add(i, 'question_image_not_uploaded');
      const owners = imageOwners.get(img.image_id) ?? [];
      owners.push(i);
      imageOwners.set(img.image_id, owners);
    }
    for (const opt of options) {
      for (const id of optionImageIds(opt)) {
        const owners = imageOwners.get(id) ?? [];
        if (!owners.includes(i)) owners.push(i);
        imageOwners.set(id, owners);
      }
    }

    // Answer
    const n = options.length;
    if (q.correct_answer_index != null && (q.correct_answer_index < 0 || q.correct_answer_index >= n)) {
      add(i, 'answer_index_out_of_range');
    }

    if (q.confidence != null && q.confidence < LOW_CONFIDENCE_THRESHOLD) add(i, 'low_confidence');

    const key = normalizeText(q.question_text || q.prompt_text);
    if (key.length >= 8) {
      const owners = textOwners.get(key) ?? [];
      owners.push(i);
      textOwners.set(key, owners);
    }
  });

  for (const owners of textOwners.values()) {
    if (owners.length > 1) owners.forEach((i) => add(i, 'duplicate_question_text'));
  }
  // Parts of one multi-part question («35-1», «35-2») share their figure on purpose.
  const familyOf = (i: number) => {
    const raw = String(questions[i].source_number ?? '').trim();
    const base = raw.match(/^(.+?)\s*[-–.]\s*[0-9٠-٩]+$/u)?.[1];
    return base ? `family:${base}` : `own:${i}`;
  };
  for (const owners of imageOwners.values()) {
    if (owners.length > 1 && new Set(owners.map(familyOf)).size > 1) {
      owners.forEach((i) => add(i, 'image_shared_with_other_question'));
    }
  }

  // --- boundaries ---
  questions.forEach((q, i) => {
    const b = q.bounding_box;
    if (!b) return;
    const size = opts.pageSizes?.get(b.page_index);
    if (size?.width && size?.height) {
      const W = size.width;
      const H = size.height;
      const tolerance = 2;
      if (
        b.x < -tolerance ||
        b.y < -tolerance ||
        b.x + b.width > W + tolerance ||
        b.y + b.height > H + tolerance
      ) {
        add(i, 'bbox_out_of_page');
      }
    }
  });

  questions.forEach((a, i) => {
    const ba = a.bounding_box;
    if (!ba) return;
    for (let j = i + 1; j < questions.length; j++) {
      const bb = questions[j].bounding_box;
      if (!bb || bb.page_index !== ba.page_index) continue;
      const inter = boxIntersectionArea(ba, bb);
      if (inter <= 0) continue;
      const smaller = Math.min(boxArea(ba), boxArea(bb));
      if (smaller > 0 && inter / smaller > BBOX_OVERLAP_RATIO) {
        add(i, 'bbox_overlap');
        add(j, 'bbox_overlap');
      }
    }
  });

  return questions.map((q, i) => ({
    ...q,
    question_kind: classifyQuestionKind(q),
    needs_review: reasons[i].length > 0,
    review_reasons: reasons[i],
  }));
}
