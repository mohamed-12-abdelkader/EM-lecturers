import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  type Box,
  bodyTextBoxes,
  buildPageInk,
  composeFiguresDataUri,
  expandBoxOverInk,
  workBoxToRaster,
} from '../ocrFigureCrop';

const W = 1000;
const H = 1400;

/** White page: a drawing, a short label under it, a question line, a frame line. */
async function page(): Promise<Buffer> {
  const rect = (x: number, y: number, w: number, h: number) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#000"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
    <rect width="${W}" height="${H}" fill="#fff"/>
    ${rect(200, 300, 300, 200)}
    ${rect(320, 515, 60, 18)}
    ${rect(150, 600, 700, 22)}
    ${rect(100, 280, 4, 600)}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

describe('expandBoxOverInk', () => {
  it('takes in the label under a figure but not the question line or the frame', async () => {
    const ink = await buildPageInk(await page());
    const s = 1 / ink.scale;
    // OCR box: the drawing only.
    const seed: Box = { x0: 200 * s, y0: 300 * s, x1: 500 * s, y1: 500 * s };
    const question = {
      x0: 150 * s,
      y0: 600 * s,
      x1: 850 * s,
      y1: 622 * s,
      text: 'نص سؤال طويل جدًا هنا',
    };
    const grown = workBoxToRaster(
      expandBoxOverInk(ink, seed, { bodyText: bodyTextBoxes([question], seed) }),
      ink,
    );
    expect(grown.y1).toBeGreaterThanOrEqual(530); // label (515–533) kept
    expect(grown.y1).toBeLessThan(600); // question line left out
    expect(grown.x0).toBeGreaterThan(104); // frame line at x=100–104 left out
  });
});

describe('composeFiguresDataUri', () => {
  it('keeps side-by-side parts in one row and stacked parts in two', async () => {
    const part = async (w: number, h: number) =>
      `data:image/jpeg;base64,${(
        await sharp({ create: { width: w, height: h, channels: 3, background: '#888' } })
          .jpeg()
          .toBuffer()
      ).toString('base64')}`;
    const a = await part(100, 80);
    const b = await part(120, 80);
    const row = await composeFiguresDataUri([
      { dataUri: a, page: 0, box: { x0: 0, y0: 0, x1: 100, y1: 80 } },
      { dataUri: b, page: 0, box: { x0: 150, y0: 5, x1: 270, y1: 85 } },
    ]);
    const stacked = await composeFiguresDataUri([
      { dataUri: a, page: 0, box: { x0: 0, y0: 0, x1: 100, y1: 80 } },
      { dataUri: b, page: 0, box: { x0: 0, y0: 300, x1: 120, y1: 380 } },
    ]);
    const size = async (uri: string | null) =>
      sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata();
    expect((await size(row)).width).toBeGreaterThan(200);
    expect((await size(row)).height).toBeLessThan(100);
    expect((await size(stacked)).height).toBeGreaterThan(150);
  });
});
