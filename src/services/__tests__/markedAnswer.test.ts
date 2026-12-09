import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../utils', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { applyMarkedAnswers, pickMarkedOption, thickInkArea } from '../ocrMarkedAnswer';

const OPTION_TEXTS = ['جزء من جدار الرحم', 'جزء من سائل الرهل', 'جزء من المشيمة', 'جزء من غشاء الرهل'];

function pageSvg(marked: number | null, style: 'blob' | 'check' = 'blob', scale = 1, color = '#000') {
  const rows = OPTION_TEXTS.map((_, i) => {
    const y = 60 + i * 30;
    const ring = `<circle cx="540" cy="${y}" r="10" fill="none" stroke="#333" stroke-width="1.2"/><text x="536" y="${y + 4}" font-size="9">.</text>`;
    const bar = `<text x="418" y="${y + 4}" font-family="Arial" font-weight="bold" font-size="13" fill="#111">Option text ${i + 1}</text>`;
    const mark =
      marked === i
        ? style === 'blob'
          ? `<circle cx="540" cy="${y}" r="8" fill="${color}"/>`
          : `<polyline points="530,${y} 537,${y + 8} 552,${y - 10}" fill="none" stroke="${color}" stroke-width="5"/>`
        : '';
    return ring + bar + mark;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${600 * scale}" height="${220 * scale}" viewBox="0 0 600 220"><rect width="600" height="220" fill="#fff"/>${rows}</svg>`;
}

async function fixture(marked: number | null, style: 'blob' | 'check' = 'blob', scale = 1, color = '#000') {
  const buffer = await sharp(Buffer.from(pageSvg(marked, style, scale, color))).png().toBuffer();
  const blocks = OPTION_TEXTS.map((text, i) => ({
    type: 'text',
    content: text,
    top_left_x: 410,
    top_left_y: 48 + i * 30,
    bottom_right_x: 552,
    bottom_right_y: 72 + i * 30,
  }));
  const ocr = {
    pages: [
      {
        index: 0,
        markdown: '',
        images: [],
        blocks,
        dimensions: { width: 600, height: 220, dpi: 200 },
        scanned: true,
      },
    ],
  } as any;
  const question = {
    number: 1,
    source_number: '1',
    question_text: 'ماذا يمثل التركيب؟',
    options: OPTION_TEXTS.map((text, i) => ({ label: ['أ', 'ب', 'ج', 'د'][i], text })),
    correct_answer: null,
    correct_answer_index: null,
    correct_answer_inferred: false,
    question_images: [],
  } as any;
  const rasters = new Map([[0, { buffer, scanned: true }]]);
  return { ocr, question, rasters };
}

describe('pickMarkedOption', () => {
  it('needs one clear outlier', () => {
    expect(pickMarkedOption([0, 0.2, 0, 0])).toBe(1);
    expect(pickMarkedOption([0, 0, 0, 0])).toBeNull();
    expect(pickMarkedOption([0.1, 0.09, 0, 0])).toBeNull();
    expect(pickMarkedOption([0.005, 0, 0, 0])).toBeNull();
  });
});

describe('thickInkArea', () => {
  it('ignores thin strokes and keeps thick ones', () => {
    const width = 40;
    const height = 40;
    const data = new Uint8Array(width * height);
    for (let x = 0; x < width; x++) data[10 * width + x] = 1; // 1px line
    for (let y = 20; y < 30; y++) for (let x = 10; x < 20; x++) data[y * width + x] = 1; // 10x10 blob
    const thin = thickInkArea({ data, width, height }, { x0: 0, y0: 0, x1: 40, y1: 15 }, 1);
    const thick = thickInkArea({ data, width, height }, { x0: 0, y0: 15, x1: 40, y1: 40 }, 1);
    expect(thin).toBe(0);
    expect(thick).toBeGreaterThan(40);
  });
});

describe('applyMarkedAnswers', () => {
  it('sets the answer from a blackened option circle', async () => {
    const { ocr, question, rasters } = await fixture(2);
    const [out] = await applyMarkedAnswers([question], ocr, rasters, new Map());
    expect(out.correct_answer_index).toBe(2);
    expect(out.correct_answer).toBe('ج');
    expect(out.correct_answer_inferred).toBe(false);
  });

  it('reads a check mark too and overrides a guessed answer', async () => {
    const { ocr, question, rasters } = await fixture(1, 'check');
    const guessed = { ...question, correct_answer_index: 3, correct_answer: 'د', correct_answer_inferred: true };
    const [out] = await applyMarkedAnswers([guessed], ocr, rasters, new Map());
    expect(out.correct_answer_index).toBe(1);
    expect(out.correct_answer_inferred).toBe(false);
  });

  it('leaves an unmarked question untouched', async () => {
    const { ocr, question, rasters } = await fixture(null);
    const [out] = await applyMarkedAnswers([question], ocr, rasters, new Map());
    expect(out.correct_answer_index).toBeNull();
  });

  it('stays correct at scan resolution with bold printed text', async () => {
    const marked = await fixture(3, 'check', 3);
    const [hit] = await applyMarkedAnswers([marked.question], marked.ocr, marked.rasters, new Map());
    expect(hit.correct_answer_index).toBe(3);
    const clean = await fixture(null, 'blob', 3);
    const [none] = await applyMarkedAnswers([clean.question], clean.ocr, clean.rasters, new Map());
    expect(none.correct_answer_index).toBeNull();
  });

  it('reads coloured pen ink', async () => {
    for (const color of ['#d01818', '#1830d0', '#109030']) {
      const { ocr, question, rasters } = await fixture(0, 'blob', 1, color);
      const [out] = await applyMarkedAnswers([question], ocr, rasters, new Map());
      expect(out.correct_answer_index, color).toBe(0);
    }
  });

  it('does nothing without page rasters', async () => {
    const { ocr, question } = await fixture(2);
    const [out] = await applyMarkedAnswers([question], ocr, undefined, new Map());
    expect(out.correct_answer_index).toBeNull();
  });
});
