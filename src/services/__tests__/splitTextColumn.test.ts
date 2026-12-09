import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { buildPageInk, splitTextColumn } from '../ocrFigureCrop';

/** White page, a drawing on the left, right-aligned text lines on the right. */
async function page(withFigure: boolean, leftColumn = false): Promise<Buffer> {
  const W = 600;
  const H = 360;
  const rects: string[] = [];
  // 11 text lines right-aligned at x=580, varying length, word gaps.
  for (let i = 0; i < 11; i++) {
    const y = 14 + i * 30;
    const len = 150 + ((i * 37) % 70);
    let x = 580;
    while (x > 580 - len) {
      const w = 28 + ((i + x) % 10);
      rects.push(`<rect x="${x - w}" y="${y}" width="${w}" height="10" fill="#111"/>`);
      x -= w + 8;
    }
  }
  if (withFigure) {
    // Two boxes joined by an arrow, plus a circle.
    rects.push('<rect x="40" y="40" width="110" height="50" fill="none" stroke="#111" stroke-width="3"/>');
    rects.push('<rect x="200" y="150" width="110" height="50" fill="none" stroke="#111" stroke-width="3"/>');
    rects.push('<circle cx="120" cy="260" r="40" fill="none" stroke="#111" stroke-width="3"/>');
    rects.push('<line x1="150" y1="65" x2="200" y2="170" stroke="#111" stroke-width="3"/>');
    rects.push('<line x1="255" y1="200" x2="150" y2="250" stroke="#111" stroke-width="3"/>');
  }
  if (leftColumn) {
    // A second column of option lines under the drawing (left-aligned stack of text).
    for (let i = 0; i < 2; i++) {      for (let k = 0; k < 3; k++) {
        rects.push(`<rect x="${20 + k * 40}" y="${328 + i * 14}" width="32" height="8" fill="#111"/>`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#fff"/>${rects.join('')}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe('splitTextColumn', () => {
  it('finds a drawing beside a right-aligned text column', async () => {
    const ink = await buildPageInk(await page(true));
    const split = splitTextColumn(ink, { x0: 0, y0: 0, x1: ink.width, y1: ink.height }, 11);
    expect(split).not.toBeNull();
    expect(split!.figures[0].x1).toBeLessThan(340);
    expect(split!.figures[0].x0).toBeLessThan(60);
    expect(split!.figures[0].y1 - split!.figures[0].y0).toBeGreaterThan(200);
    expect(split!.lines.length).toBeGreaterThanOrEqual(8);
  });

  it('does not take a second column of text for a drawing', async () => {
    const ink = await buildPageInk(await page(true, true));
    const split = splitTextColumn(ink, { x0: 0, y0: 0, x1: ink.width, y1: ink.height }, 11);
    expect(split).not.toBeNull();
    expect(split!.figures).toHaveLength(1);
    expect(split!.figures[0].y1).toBeLessThan(310);
  });

  it('returns null when the block is only text', async () => {
    const ink = await buildPageInk(await page(false));
    expect(splitTextColumn(ink, { x0: 0, y0: 0, x1: ink.width, y1: ink.height }, 11)).toBeNull();
  });

  it('ignores short blocks', async () => {
    const ink = await buildPageInk(await page(true));
    expect(splitTextColumn(ink, { x0: 0, y0: 0, x1: ink.width, y1: ink.height }, 2)).toBeNull();
  });
});



