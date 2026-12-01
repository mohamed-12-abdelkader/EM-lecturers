import { describe, expect, it } from 'vitest';

import type { MistralExtractedQuestion } from '../../types/mistralQuestionExtraction';
import type { MistralOcrResult } from '../mistralOcr';
import {
  applyPrintedOptionOrder,
  fixOptionReadingOrder,
  optionSimilarity,
} from '../ocrOptionLayout';
import {
  hasConfusableOptions,
  mergeDuplicateReread,
  mergeWordFixes,
  optionsFromCells,
  parseRegionCells,
  sameChains,
} from '../ocrOptionRegions';
import { applyPrintedNumbers } from '../ocrQuestionNumbers';

const question = (
  number: number,
  text: string,
  options: string[],
  source?: string,
): MistralExtractedQuestion =>
  ({
    number,
    source_number: source ?? String(number),
    question_text: text,
    prompt_text: text,
    options: options.map((t, i) => ({ label: ['أ', 'ب', 'ج', 'د'][i], text: t })),
    question_images: [],
  }) as unknown as MistralExtractedQuestion;

describe('fixOptionReadingOrder', () => {
  it('turns right-to-left symbol options from visual into reading order', () => {
    expect(fixOptionReadingOrder('(٤), (٢)', null, true)).toBe('(٢)، (٤)');
    expect(fixOptionReadingOrder('(Y), (X)', null, true)).toBe('(X)، (Y)');
    expect(fixOptionReadingOrder('(٣) ← (٤) ← (٢) ← (١)', null, true)).toBe(
      '(١) ← (٢) ← (٤) ← (٣)',
    );
    expect(fixOptionReadingOrder('فقط (X)', null, true)).toBe('(X) فقط');
  });

  it('keeps an order the model already reversed from OCR', () => {
    expect(fixOptionReadingOrder('(٢)، (٤)', '(٤) (٢)', true)).toBe('(٢)، (٤)');
  });

  it('leaves words, fractions, ratios and left-to-right maths alone', () => {
    for (const text of [
      'التئام جرح (س)',
      'طوليا فقط / عرضيا فقط',
      '4 / 3',
      '1 : 3 : 2 : 4',
      'H2 + O2 → H2O',
      '(١) فقط',
    ]) {
      expect(fixOptionReadingOrder(text, null, true)).toBe(text);
    }
  });
});

describe('applyPrintedOptionOrder', () => {
  // Two grid rows printed right-to-left; OCR gives one positioned block per option.
  const ocr = {
    pages: [
      {
        index: 0,
        markdown: '',
        images: [],
        tables: [],
        dimensions: { width: 540, height: 760 },
        blocks: [
          {
            type: 'text',
            content: 'يحدث التكاثر بالتجدد إذا قطع',
            top_left_x: 200,
            top_left_y: 7,
            bottom_right_x: 530,
            bottom_right_y: 26,
          },
          {
            type: 'text',
            content: 'ⓘ عرضيا أو طوليا / طوليا فقط',
            top_left_x: 133,
            top_left_y: 28,
            bottom_right_x: 282,
            bottom_right_y: 47,
          },
          {
            type: 'text',
            content: 'ⓘ عرضيا فقط / طوليا فقط',
            top_left_x: 147,
            top_left_y: 50,
            bottom_right_x: 282,
            bottom_right_y: 69,
          },
          {
            type: 'text',
            content: 'ⓘ طوليا فقط / عرضيا فقط',
            top_left_x: 391,
            top_left_y: 30,
            bottom_right_x: 527,
            bottom_right_y: 48,
          },
          {
            type: 'text',
            content: 'ⓘ عرضيا أو طوليا / عرضيا أو طوليا',
            top_left_x: 359,
            top_left_y: 51,
            bottom_right_x: 527,
            bottom_right_y: 71,
          },
        ],
      },
    ],
  } as unknown as MistralOcrResult;

  it('orders options by position: rows top to bottom, right to left', () => {
    const q = question(1, 'يحدث التكاثر بالتجدد إذا قطع', [
      'عرضيا أو طوليا / طوليا فقط',
      'عرضيا فقط / طوليا فقط',
      'طوليا فقط / عرضيا فقط',
      'عرضيا أو طوليا / عرضيا أو طوليا',
    ]);
    const [out] = applyPrintedOptionOrder([q], ocr);
    expect(out.options.map((o) => o.text)).toEqual([
      'طوليا فقط / عرضيا فقط',
      'عرضيا أو طوليا / طوليا فقط',
      'عرضيا أو طوليا / عرضيا أو طوليا',
      'عرضيا فقط / طوليا فقط',
    ]);
    expect(out.options.map((o) => o.label)).toEqual(['أ', 'ب', 'ج', 'د']);
  });
});

describe('option area re-read', () => {
  // Real OCR outputs of enlarged option crops (labels garbled, cells in visual order).
  const reads: Array<[string, string, string[]]> = [
    ['table with labels', '|  Y⊖ | Xⓘ  |\n| --- | --- |\n|  Z,Xⓘ | Z⊖  |', ['X', 'Y', 'Z', 'X، Z']],
    [
      'latex row',
      '$$(Y) \\cdot (X) \\textcircled{1} \\quad (Z) \\cdot (Y) \\textcircled{2} \\quad \\text{فقط} \\quad (Z) \\textcircled{3} \\quad \\text{فقط} \\quad (X) \\textcircled{1}$$',
      ['(X) فقط', '(Z) فقط', '(Y)، (Z)', '(X)، (Y)'],
    ],
    [
      'arrow chains, mixed orders, caption row',
      '|  أمينا (٤) | سحلية (٣) | سمكة (٢) | غوريلا (١)  |\n| --- | --- | --- | --- |\n|   | (١) ← (٣) ← (٤) ← (٢) ⬜ |  | (١) ← (٢) ← (٤) ← (٣)  |\n|   | (٤) ← (٢) ← (٣) ← (١) ⬜ |  | (١) ← (٢) ← (٣) ← (٤)  |',
      [
        '(١) ← (٢) ← (٤) ← (٣)',
        '(٢) ← (٤) ← (٣) ← (١)',
        '(١) ← (٢) ← (٣) ← (٤)',
        '(١) ← (٣) ← (٢) ← (٤)',
      ],
    ],
    [
      'circled ن chains',
      '|  ن←ن←ن2ن | ن2←ن2←ن21  |\n| --- | --- |\n|  ن←ن2←ن2ن | ن2←ن←ن2ن  |',
      ['٢ن ← ٢ن ← ٢ن', '٢ن ← ن ← ن', '٢ن ← ن ← ٢ن', '٢ن ← ٢ن ← ن'],
    ],
  ];

  for (const [name, markdown, expected] of reads) {
    it(`rebuilds the printed options: ${name}`, () => {
      const like = expected.map((t) => (t.includes('←') ? 'x ← y' : 'x'));
      expect(optionsFromCells(parseRegionCells(markdown), 4, like)).toEqual(expected);
    });
  }

  it('rejects a read that makes the options identical', () => {
    const lossy =
      '|  ن ← ن ← ن ٢ ن | ن ← ن ← ن ٢ ن ١  |\n| --- | --- |\n|  ن ← ن ← ن ٢ ن ١ | ن ← ن ← ن ٢ ن  |';
    expect(
      optionsFromCells(parseRegionCells(lossy), 4, ['x ← y', 'x ← y', 'x ← y', 'x ← y']),
    ).toBeNull();
  });
});

describe('applyPrintedNumbers', () => {
  it('uses printed numbers matched by stem and fills the gaps', () => {
    const qs = [
      question(1, 'أي مما يلي صحيح عن نحل العسل', ['a', 'b']),
      question(2, 'أي مما يلي صحيح عن الانشطار الثنائي المتكرر', ['a', 'b']),
      question(3, 'سؤال قرأه النموذج بشكل مختلف تماما هنا', ['a', 'b']),
      question(4, 'أي هذه الكائنات الأعلى قدرة على التجدد', ['a', 'b']),
    ];
    const printed = [
      { pageIndex: 0, number: '17', part: null, stem: 'أي ما يلي صحيح عن نحل العسل' },
      { pageIndex: 0, number: '18', part: null, stem: 'أي مما يلي صحيح عن الانشطار الثنائي' },
      { pageIndex: 0, number: '19', part: null, stem: 'نص غير مقروء' },
      { pageIndex: 0, number: '20', part: null, stem: 'أي هذه الكائنات الأعلى قدرة' },
    ];
    expect(applyPrintedNumbers(qs, printed).map((q) => q.source_number)).toEqual([
      '17',
      '18',
      '19',
      '20',
    ]);
  });

  it('moves a sub-question group off the number of the plain question before it', () => {
    const qs = [
      question(1, 'ما الذي يميز التكاثر عن باقي الوظائف', ['a', 'b']),
      question(2, 'حالة كلاينفلتر حالة وراثية تظهر في ذكر الإنسان', ['a', 'b']),
      question(3, 'أي هذه الأنواع فشلت في القيام بعملية التكاثر', ['a', 'b']),
      question(4, 'أي هذه الأنواع هي الأكثر قدرة على التكاثر', ['a', 'b']),
      question(5, 'أي مما يلي صحيح عن مبيضي دودة الأنكلستوما', ['a', 'b']),
    ];
    const printed = [
      { pageIndex: 0, number: '1', part: null, stem: 'ما الذي يميز التكاثر عن باقي' },
      { pageIndex: 0, number: '2', part: null, stem: 'حالة كلاينفلتر حالة وراثية تظهر' },
      { pageIndex: 0, number: '2', part: '1', stem: 'أي هذه الأنواع فشلت في القيام' },
      { pageIndex: 0, number: '2', part: '2', stem: 'أي هذه الأنواع هي الأكثر قدرة' },
      { pageIndex: 0, number: '4', part: null, stem: 'أي مما يلي صحيح عن مبيضي' },
    ];
    expect(applyPrintedNumbers(qs, printed).map((q) => q.source_number)).toEqual(['1', '2', '3-1', '3-2', '4']);
  });

  it('treats a plain question followed by its parts as part one of the group', () => {
    const qs = [
      question(1, 'عند قطع الكائن الموضح أمامك طوليا إلى جزئين', ['a', 'b']),
      question(2, 'الأشكال التالية توضح أربعة كائنات أي هذه الكائنات يعتبر الأقل قدرة', ['a', 'b']),
      question(3, 'أي هذه الكائنات الأعلى قدرة على التجدد', ['a', 'b']),
    ];
    const printed = [
      { pageIndex: 0, number: '29', part: null, stem: 'عند قطع الكائن الموضح أمامك' },
      { pageIndex: 0, number: '30', part: null, stem: 'الأشكال التالية توضح أربعة كائنات' },
      { pageIndex: 0, number: '30', part: '1', stem: 'أي هذه الكائنات الأعلى قدرة' },
    ];
    expect(applyPrintedNumbers(qs, printed).map((q) => q.source_number)).toEqual(['29', '30-1', '30-2']);
  });

  it('repairs impossible sequences from the numbers around them', () => {
    const qs = [
      question(1, 'الشكل التالي يوضح بعض مراحل التكاثر ما العامل الرئيسي للتحول', ['a', 'b']),
      question(2, 'ما وجه التشابه بين الخلايا الناتجة', ['a', 'b']),
      question(3, 'أي مما يلي ليس من خصائص التكاثر الموضح', ['a', 'b']),
      question(4, 'ما صورة التكاثر اللاجنسي التي يختفي فيها', ['a', 'b']),
      question(5, 'سؤال وحيد له فرع واحد فقط هنا', ['a', 'b']),
      question(6, 'سؤال آخر بعده مباشرة في الصفحة', ['a', 'b']),
    ];
    const printed = [
      { pageIndex: 0, number: '12', part: '1', stem: 'ما العامل الرئيسي للتحول' },
      { pageIndex: 0, number: '12', part: '2', stem: 'ما وجه التشابه بين الخلايا' },
      { pageIndex: 0, number: '12', part: null, stem: 'أي مما يلي ليس من خصائص' },
      { pageIndex: 0, number: '14', part: null, stem: 'ما صورة التكاثر اللاجنسي التي' },
      { pageIndex: 0, number: '22', part: '1', stem: 'سؤال وحيد له فرع واحد' },
      { pageIndex: 0, number: '23', part: null, stem: 'سؤال آخر بعده مباشرة' },
    ];
    expect(applyPrintedNumbers(qs, printed).map((q) => q.source_number)).toEqual(['12-1', '12-2', '13', '14', '22', '23']);
  });

  it('keeps the numbers when too few stems match', () => {
    const qs = [question(1, 'نص أول مختلف', ['a', 'b']), question(2, 'نص ثان مختلف', ['a', 'b'])];
    const printed = [{ pageIndex: 0, number: '40', part: null, stem: 'شيء آخر تماما' }];
    expect(applyPrintedNumbers(qs, printed).map((q) => q.source_number)).toEqual(['1', '2']);
  });
});

describe('optionSimilarity', () => {
  it('ignores order, brackets, labels and digit style', () => {
    expect(optionSimilarity('(٤), (٢)', '(٤) (٢) ⓘ')).toBe(1);
    expect(optionSimilarity('Y', 'Z')).toBe(0);
  });
});

describe('arrow-chain agreement', () => {
  const chains = ['(١) ← (٢) ← (٤) ← (٣)', '(٢) ← (٤) ← (٣) ← (١)', '(١) ← (٢) ← (٣) ← (٤)', '(١) ← (٣) ← (٢) ← (٤)'];
  it('accepts the same chains in another order', () => {
    expect(sameChains(chains, [chains[1], chains[0], chains[3], chains[2]])).toBe(true);
  });
  it('rejects chains with repeated or extra items', () => {
    const misread = ['(١) ← (٢) ← (٣) ← (٤) ← (٥)', '(١) ← (٢) ← (٣) ← (٤) ← (٥)', '(1) ← (3) ← (2) ← (4)', '(1) ← (3) ← (2) ← (4)'];
    expect(sameChains(misread, misread)).toBe(false);
    expect(sameChains(chains, [chains[0], chains[1], chains[2], '(١) ← (٣) ← (٣) ← (٤)'])).toBe(false);
  });
});

describe('close-up option re-reads', () => {
  it('finds one-word distractors and duplicates', () => {
    expect(hasConfusableOptions(['انقسام ميوزي', 'انقسام ميتوزي', 'تكاثر', 'تجدد'])).toBe(true);
    expect(hasConfusableOptions(['الهيدرا', 'فطر الخميرة', 'الأميبا', 'الأسفنج'])).toBe(false);
  });

  it('replaces only duplicated options', () => {
    const earlier = ['انقسام ميثوي / انقسام ميثوي', 'انقسام ميثوي / انقسام ميثوي', 'تكاثر بالتجدد', 'استعاضة للجزء المبتور'];
    const reread = ['انقسام ميوزي / انقسام ميتوزي', 'انقسام ميتوزي / انقسام ميوزي', 'تكاثر بالتجدد', 'استعاضة الجزء المبتور'];
    expect(mergeDuplicateReread(earlier, reread)).toEqual([reread[0], reread[1], earlier[2], earlier[3]]);
    expect(mergeDuplicateReread(['أ', 'ب'], ['أ', 'ب'])).toBeNull();
  });

  it('fixes near spellings word for word and keeps everything else', () => {
    const earlier = ['قدرة خلايا البرمائيات على الانقسام الميوزي', 'قدرة خلايا الفقاريات على الانقسام الميوزي'];
    const read = ['قدرة خلايا البرمائيات على الانقسام الميتوزى', null];
    expect(mergeWordFixes(earlier, read, new Set(['ميتوزي']))).toEqual([
      'قدرة خلايا البرمائيات على الانقسام الميتوزى',
      'قدرة خلايا الفقاريات على الانقسام الميوزي',
    ]);
    // A read of another option, or a different word, changes nothing.
    expect(mergeWordFixes(earlier, ['الهيدرا', null])).toBeNull();
    expect(mergeWordFixes(earlier, ['قدرة خلايا البرمائيات على التكاثر الجنسي', null])).toBeNull();
  });
});
