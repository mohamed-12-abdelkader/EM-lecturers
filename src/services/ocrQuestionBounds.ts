import type { MistralExtractedQuestion, MistralQuestionImage } from '../types/mistralQuestionExtraction';
import type { MistralOcrResult } from './mistralOcr';
import type { Box } from './ocrFigureCrop';
import { findStemBlock } from './ocrOptionRegions';
import type { QuestionBoundingBox } from './questionExtractionValidation';

type FigurePosition = { page: number; box: Box };

function union(a: Box, b: Box): Box {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

/**
 * Question boundary in page coordinates: the question's opening block (stem), the
 * figures and option pictures that belong to it, and an end line at the next
 * question's opening block on the same page. Returns null when the stem cannot be
 * located on the OCR page (the question is then left without a box, not guessed).
 *
 * Only reads OCR data; it does not change the questions or the crops.
 */
export function computeQuestionBounds(
  questions: MistralExtractedQuestion[],
  ocr: MistralOcrResult,
  positions: Map<string, FigurePosition>,
): Array<QuestionBoundingBox | null> {
  const stems = questions.map((q) => {
    for (const page of ocr.pages) {
      const box = findStemBlock(page, q);
      if (box) return { page: page.index, box };
    }
    return null;
  });

  return questions.map((q, qi) => {
    const stem = stems[qi];
    if (!stem) return null;

    let box: Box = { ...stem.box };
    const attached: MistralQuestionImage[] = [
      ...(q.question_images ?? []),
      ...(q.options ?? []).flatMap((o) => {
        const ids = [o.image_id, ...(o.image_ids ?? [])].filter((id): id is string => Boolean(id));
        return ids.map((image_id) => ({ image_id } as MistralQuestionImage));
      }),
    ];
    const seen = new Set<string>();
    for (const img of attached) {
      if (seen.has(img.image_id)) continue;
      seen.add(img.image_id);
      const pos = positions.get(img.image_id);
      if (pos && pos.page === stem.page) box = union(box, pos.box);
    }

    const next = stems
      .slice(qi + 1)
      .find((s) => s && s.page === stem.page && s.box.y0 > stem.box.y0);
    if (next) {
      // End boundary: just above the next question's opening block, unless our own
      // figures already reach further (then the overlap check reports it).
      box = { ...box, y1: Math.max(box.y1, next.box.y0 - 1) };
    }

    const pageDims = ocr.pages.find((p) => p.index === stem.page)?.dimensions;
    const W = pageDims?.width ?? null;
    const H = pageDims?.height ?? null;
    const x = Math.max(0, box.x0);
    const y = Math.max(0, box.y0);
    const x1 = W != null ? Math.min(W, box.x1) : box.x1;
    const y1 = H != null ? Math.min(H, box.y1) : box.y1;

    return {
      page_index: stem.page,
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(Math.max(0, x1 - x)),
      height: Math.round(Math.max(0, y1 - y)),
    };
  });
}
