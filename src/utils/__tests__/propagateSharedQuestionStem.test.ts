import { describe, expect, it } from 'vitest';

import { propagateSharedQuestionStem } from '../expandMultiPartQuestions';
import type { MistralExtractedQuestion } from '../../types/mistralQuestionExtraction';

const options = [
  { label: 'أ', text: 'الأول' },
  { label: 'ب', text: 'الثاني' },
  { label: 'ج', text: 'الثالث' },
  { label: 'د', text: 'الرابع' },
];

function q(partial: Partial<MistralExtractedQuestion> & Pick<MistralExtractedQuestion, 'number' | 'question_text'>): MistralExtractedQuestion {
  return {
    options,
    question_images: [],
    display_blocks: [],
    underlined_phrases: [],
    verses: [],
    poetry: false,
    correct_answer_inferred: false,
    ...partial,
  };
}

const STEM =
  'الشكل المقابل يوضح بعض الخصائص المشتركة بين ثلاث خلايا نباتية مختلفة، فإذا علمت أن (١) خلية بشرة، (ب) خلية كولنشيمية، (ج) خلية إسكلرنشيمية، في ضوء ذلك أجب:';

describe('propagateSharedQuestionStem', () => {
  it('copies the shared head onto every later point of the same question', () => {
    const result = propagateSharedQuestionStem([
      q({
        number: 9,
        question_text: `${STEM} أي مما يلي يعبر عن (س)؟`,
        question_images: [{ image_id: 'fig.jpeg' }],
      }),
      q({ number: 10, question_text: 'أي مما يلي يمثل (ص)؟' }),
      q({ number: 11, question_text: 'أي مما يلي يمثل (ع)؟' }),
    ]);

    expect(result[1].question_text.startsWith(STEM)).toBe(true);
    expect(result[1].question_text).toContain('أي مما يلي يمثل (ص)؟');
    expect(result[2].question_text).toContain('أي مما يلي يمثل (ع)؟');
    expect(result[1].question_images?.[0]?.image_id).toBe('fig.jpeg');
    expect(result[0].question_text).toContain('يعبر عن (س)');
  });

  it('links differently worded points when they mention a label from the head', () => {
    const head =
      'ادرس القطاع المقابل للنسيج (س) والنسيج (ع) ثم أجب:';
    const result = propagateSharedQuestionStem([
      q({ number: 4, question_text: `${head} ما المواد التي تترسب على (س)؟` }),
      q({
        number: 5,
        question_text: 'العبارات التالية غير صحيحة؟',
        options: [
          { label: 'أ', text: 'خلايا (س) صلبة' },
          { label: 'ب', text: 'خلايا (ع) ميتة' },
        ],
      }),
      q({ number: 6, question_text: 'ما المادة التي تغطي بشرة سيقان نبات الفول؟' }),
    ]);

    expect(result[1].question_text.startsWith(head)).toBe(true);
    expect(result[2].question_text).toBe('ما المادة التي تغطي بشرة سيقان نبات الفول؟');
  });

  it('gives the head figure to every point, also past a point that has only a table', () => {
    const head = 'ادرس الشكل المقابل والذي يوضح بعض مكونات الجهاز الهضمي، ثم أجب :';
    const result = propagateSharedQuestionStem([
      q({
        number: 1,
        question_text: `${head} أي مما يلي يعتبر صحيحاً ؟`,
        options: [
          { label: 'أ', text: '(س) تعبر عن إنزيمات هضم ، (ص) تعبر عن مواد منشطة' },
          { label: 'ب', text: '(ص) تعبر عن إنزيمات هضم ، (س) تعبر عن مواد منشطة' },
        ],
        question_images: [{ image_id: 'img-0.jpeg', image_type: 'question_figure' }],
      }),
      q({
        number: 2,
        question_text: 'أي الاختيارات في الجدول التالي يمكن أن يعبر عن المواد (س) ، (ص) بشكل صحيح ؟',
        question_images: [{ image_id: 'tbl-0.html', image_type: 'table' }],
      }),
      q({ number: 3, question_text: 'أي مما يلي يفرز المواد (س) ، (ص) ؟' }),
      q({ number: 4, question_text: 'أي مما يلي يحفز إفراز المواد (س) ، (ص) ؟' }),
      q({ number: 5, question_text: 'ما الهرمون الذي يفرز بمجرد وصول الطعام إلى المعدة ؟' }),
    ]);

    const ids = (i: number) => (result[i].question_images ?? []).map((image) => image.image_id);
    expect(ids(0)).toEqual(['img-0.jpeg']);
    expect(ids(1)).toEqual(['img-0.jpeg', 'tbl-0.html']);
    expect(ids(2)).toEqual(['img-0.jpeg']);
    expect(ids(3)).toEqual(['img-0.jpeg']);
    expect(result[3].question_text.startsWith(head)).toBe(true);
    // The next numbered question is not a point of this one.
    expect(ids(4)).toEqual([]);
    expect(result[4].question_text.startsWith(head)).toBe(false);
  });

  it('keeps a point that has its own drawing apart', () => {
    const head = 'ادرس الشكل المقابل ثم أجب :';
    const result = propagateSharedQuestionStem([
      q({
        number: 1,
        question_text: `${head} ما وظيفة (س)؟`,
        question_images: [{ image_id: 'a.jpeg', image_type: 'question_figure' }],
      }),
      q({
        number: 2,
        question_text: 'ما وظيفة (س) في الشكل الآخر؟',
        question_images: [{ image_id: 'b.jpeg', image_type: 'question_figure' }],
      }),
    ]);
    expect((result[1].question_images ?? []).map((image) => image.image_id)).toEqual(['b.jpeg']);
    expect(result[1].question_text.startsWith(head)).toBe(false);
  });

  it('does not repeat the head when the point already contains it', () => {
    const result = propagateSharedQuestionStem([
      q({ number: 1, question_text: `${STEM} أي مما يلي يعبر عن (س)؟` }),
      q({ number: 2, question_text: `${STEM}\nأي مما يلي يمثل (ص)؟` }),
    ]);
    expect(result[1].question_text.match(/الشكل المقابل/g)?.length).toBe(1);
  });
});
