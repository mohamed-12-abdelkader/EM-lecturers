import { describe, expect, it } from 'vitest';

import { isParentheticalChoice, restoreParentheticalOptions } from '../ocrOptionLayout';
import type { MistralOcrResult } from '../mistralOcr';
import type { MistralExtractedQuestion } from '../../types/mistralQuestionExtraction';

function block(text: string, y0: number, y1: number) {
  return {
    type: 'text',
    content: text,
    top_left_x: 80,
    top_left_y: y0,
    bottom_right_x: 520,
    bottom_right_y: y1,
  };
}

const STEM = 'أي البادرات استجابتها غير صحيحة بالنسبة للمؤثر';

function question(
  number: number,
  text: string,
  options: string[],
): MistralExtractedQuestion {
  return {
    number,
    question_text: text,
    options: options.map((option, i) => ({
      label: ['أ', 'ب', 'ج', 'د'][i],
      text: option,
    })),
    question_images: [],
    display_blocks: [],
    underlined_phrases: [],
    verses: [],
    poetry: false,
    correct_answer_inferred: false,
    correct_answer_index: 0,
    correct_answer: 'أ',
  };
}

describe('isParentheticalChoice', () => {
  it('accepts bracketed symbols and فقط, and rejects sentences', () => {
    expect(isParentheticalChoice('(س) فقط')).toBe(true);
    expect(isParentheticalChoice('(أ)، (ج)')).toBe(true);
    expect(isParentheticalChoice('(١)، (٢) فقط')).toBe(true);
    expect(isParentheticalChoice('① (ع)، (ل)')).toBe(true);
    expect(isParentheticalChoice('أي البادرات يحدث لها انتحاء')).toBe(false);
  });
});

describe('restoreParentheticalOptions', () => {
  it('replaces rewritten أ/ب/ج/د choices with the printed OCR lines', () => {
    const ocr = {
      pages: [
        {
          index: 0,
          markdown: '',
          images: [],
          tables: [],
          blocks: [
            block(STEM, 100, 140),
            block('① (أ)، (ج)', 160, 190),
            block('② (س) فقط', 200, 230),
            block('③ (س)، (ص)', 240, 270),
            block('④ (ع)، (ل)', 280, 310),
            block('أي البادرات يحدث لها انتحاء من الأشكال', 400, 440),
            block('(١)، (٢) فقط', 460, 490),
            block('(٣)، (٤)، (٥)', 500, 530),
            block('(١)، (٣) فقط', 540, 570),
            block('(٢)، (٤)', 580, 610),
          ],
        },
      ],
    } as unknown as MistralOcrResult;

    const [first, second] = restoreParentheticalOptions(
      [
        question(1, STEM, ['فقط (أ)', 'فقط (ب)', '(أ)، (ب)', '(ج)، (د)']),
        question(2, 'أي البادرات يحدث لها انتحاء من الأشكال', ['(ب)، (أ)', '(أ)، (ج)', '(ب)، (د)', '(ج)، (د)']),
      ],
      ocr,
    );

    expect(first.options.map((o) => o.text)).toEqual(['(أ)، (ج)', '(س) فقط', '(س)، (ص)', '(ع)، (ل)']);
    expect(first.correct_answer_index).toBeNull();
    expect(second.options.map((o) => o.text)).toEqual([
      '(١)، (٢) فقط',
      '(٣)، (٤)، (٥)',
      '(١)، (٣) فقط',
      '(٢)، (٤)',
    ]);
  });

  it('leaves ordinary word choices unchanged', () => {
    const text = 'ما عاصمة مصر';
    const ocr = {
      pages: [
        {
          index: 0,
          markdown: '',
          images: [],
          tables: [],
          blocks: [
            block(text, 10, 40),
            block('(س) فقط', 50, 70),
            block('(ص) فقط', 80, 100),
          ],
        },
      ],
    } as unknown as MistralOcrResult;
    const [kept] = restoreParentheticalOptions(
      [question(1, text, ['القاهرة', 'الإسكندرية', 'أسوان', 'الأقصر'])],
      ocr,
    );
    expect(kept.options.map((o) => o.text)).toEqual(['القاهرة', 'الإسكندرية', 'أسوان', 'الأقصر']);
    expect(kept.correct_answer_index).toBe(0);
  });
});
