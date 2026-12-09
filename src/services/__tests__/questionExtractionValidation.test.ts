import { describe, expect, it } from 'vitest';

import {
  classifyQuestionKind,
  validateExtractedQuestions,
  type ValidatableQuestion,
} from '../questionExtractionValidation';

const textQ = (number: number, text: string, options: string[] = ['القاهرة', 'الإسكندرية', 'أسوان', 'الأقصر']) => ({
  number,
  question_text: text,
  options: options.map((t, i) => ({ label: ['أ', 'ب', 'ج', 'د'][i], text: t })),
  question_images: [],
  confidence: 0.9,
});

describe('classifyQuestionKind', () => {
  it('text-only question', () => {
    expect(classifyQuestionKind(textQ(1, 'ما عاصمة مصر؟'))).toBe('text');
  });

  it('figure with no text is image', () => {
    const q: ValidatableQuestion = {
      number: 1,
      question_text: '',
      question_images: [{ image_id: 'f1.jpeg', image_url: 'https://x/f1.jpg', image_type: 'question_figure' }],
    };
    expect(classifyQuestionKind(q)).toBe('image');
  });

  it('figure with text is mixed; option thumbnails do not count as stem figures', () => {
    const mixed: ValidatableQuestion = {
      number: 1,
      question_text: 'ادرس الشكل ثم أجب',
      question_images: [{ image_id: 'f1.jpeg', image_url: 'u', image_type: 'question_figure' }],
    };
    expect(classifyQuestionKind(mixed)).toBe('mixed');

    const choiceOnly: ValidatableQuestion = {
      number: 2,
      question_text: 'أي الأشكال يمثل الخلية؟',
      question_images: [{ image_id: 'c1.jpeg', image_url: 'u', image_type: 'choice_option' }],
    };
    expect(classifyQuestionKind(choiceOnly)).toBe('text');
  });
});

describe('validateExtractedQuestions', () => {
  it('clean sequential text questions are not flagged', () => {
    const out = validateExtractedQuestions([textQ(1, 'سؤال أول واضح'), textQ(2, 'سؤال ثان مختلف تماماً')], {
      expectImageUrls: true,
    });
    expect(out.map((q) => q.needs_review)).toEqual([false, false]);
    expect(out[0].review_reasons).toEqual([]);
  });

  it('flags a numbering gap on the question after the gap', () => {
    const out = validateExtractedQuestions([textQ(1, 'سؤال أول واضح'), textQ(3, 'سؤال ثالث مختلف')], {
      expectImageUrls: true,
    });
    expect(out[1].review_reasons).toContain('number_gap_before');
    expect(out[1].needs_review).toBe(true);
    expect(out[0].needs_review).toBe(false);
  });

  it('flags duplicate numbers and out-of-order numbers', () => {
    const dup = validateExtractedQuestions([textQ(2, 'سؤال واحد مكرر'), textQ(2, 'سؤال اثنين مختلف')], {
      expectImageUrls: true,
    });
    expect(dup[1].review_reasons).toContain('number_duplicate');

    const ooo = validateExtractedQuestions([textQ(3, 'سؤال ثلاثة ممتد'), textQ(2, 'سؤال اتنين مختلف')], {
      expectImageUrls: true,
    });
    expect(ooo[1].review_reasons).toContain('number_out_of_order');
  });

  it('flags options that are out of label order and wrong option counts', () => {
    const q = textQ(1, 'سؤال بخيارات مرتبة غلط');
    q.options = [
      { label: 'ب', text: 'الإسكندرية' },
      { label: 'أ', text: 'القاهرة' },
    ];
    const out = validateExtractedQuestions([q], { expectImageUrls: true });
    expect(out[0].review_reasons).toContain('options_out_of_order');

    const one = textQ(2, 'سؤال خيار واحد فقط');
    one.options = [{ label: 'أ', text: 'وحيد' }];
    const out2 = validateExtractedQuestions([one], { expectImageUrls: true });
    expect(out2[0].review_reasons).toContain('options_count_invalid');
  });

  it('flags images that were not uploaded only when uploads are expected', () => {
    const q: ValidatableQuestion = {
      number: 1,
      question_text: 'ادرس الشكل ثم أجب عن السؤال',
      question_images: [{ image_id: 'f1.jpeg', image_url: null, image_type: 'question_figure' }],
    };
    expect(validateExtractedQuestions([q], { expectImageUrls: true })[0].review_reasons).toContain(
      'question_image_not_uploaded',
    );
    expect(validateExtractedQuestions([q], { expectImageUrls: false })[0].review_reasons).not.toContain(
      'question_image_not_uploaded',
    );
  });

  it('flags the same figure used by two questions', () => {
    const shared = { image_id: 'f9.jpeg', image_url: 'u', image_type: 'question_figure' };
    const a: ValidatableQuestion = { number: 1, question_text: 'سؤال أ عن الشكل', question_images: [shared] };
    const b: ValidatableQuestion = { number: 2, question_text: 'سؤال ب عن الشكل', question_images: [shared] };
    const out = validateExtractedQuestions([a, b], { expectImageUrls: true });
    expect(out[0].review_reasons).toContain('image_shared_with_other_question');
    expect(out[1].review_reasons).toContain('image_shared_with_other_question');
  });

  it('does not flag a figure shared by the parts of one multi-part question', () => {
    const shared = { image_id: 'f9.jpeg', image_url: 'u', image_type: 'question_figure' };
    const a: ValidatableQuestion = {
      number: 1,
      source_number: '35-1',
      question_text: 'سؤال أ عن الشكل',
      question_images: [shared],
    };
    const b: ValidatableQuestion = {
      number: 2,
      source_number: '35-2',
      question_text: 'سؤال ب عن الشكل',
      question_images: [shared],
    };
    const out = validateExtractedQuestions([a, b], { expectImageUrls: true });
    expect(out.every((q) => !q.review_reasons.includes('image_shared_with_other_question'))).toBe(true);
  });

  it('flags answer index outside options and low confidence', () => {
    const q = { ...textQ(1, 'سؤال إجابته خارج النطاق'), correct_answer_index: 7, confidence: 0.3 };
    const out = validateExtractedQuestions([q], { expectImageUrls: true });
    expect(out[0].review_reasons).toEqual(expect.arrayContaining(['answer_index_out_of_range', 'low_confidence']));
  });

  it('flags a box that leaves the page and two boxes that overlap', () => {
    const pageSizes = new Map([[1, { width: 1000, height: 1400 }]]);
    const a = {
      ...textQ(1, 'سؤال أول على الصفحة'),
      bounding_box: { page_index: 1, x: 100, y: 100, width: 800, height: 400 },
    };
    const b = {
      ...textQ(2, 'سؤال ثان يتداخل مع الأول'),
      bounding_box: { page_index: 1, x: 100, y: 420, width: 800, height: 400 },
    };
    const overlapping = { ...b, bounding_box: { page_index: 1, x: 100, y: 300, width: 800, height: 400 } };
    const out = validateExtractedQuestions([a, overlapping], { expectImageUrls: true, pageSizes });
    expect(out[0].review_reasons).toContain('bbox_overlap');
    expect(out[1].review_reasons).toContain('bbox_overlap');

    const outside = validateExtractedQuestions(
      [{ ...a, bounding_box: { page_index: 1, x: 900, y: 100, width: 300, height: 100 } }],
      { expectImageUrls: true, pageSizes },
    );
    expect(outside[0].review_reasons).toContain('bbox_out_of_page');
  });

  it('separate boxes on the same page do not count as overlap', () => {
    const a = { ...textQ(1, 'سؤال أول واضح تماماً'), bounding_box: { page_index: 1, x: 0, y: 0, width: 500, height: 300 } };
    const b = { ...textQ(2, 'سؤال ثان بعيد عن الأول'), bounding_box: { page_index: 1, x: 0, y: 320, width: 500, height: 300 } };
    const out = validateExtractedQuestions([a, b], { expectImageUrls: true });
    expect(out.every((q) => !q.review_reasons.includes('bbox_overlap'))).toBe(true);
  });

  it('flags empty questions and does not rewrite content', () => {
    const empty: ValidatableQuestion = { number: 1, question_text: '', options: [], question_images: [] };
    const out = validateExtractedQuestions([empty], { expectImageUrls: true });
    expect(out[0].review_reasons).toContain('empty_question');
    expect(out[0].question_text).toBe('');
  });
});
