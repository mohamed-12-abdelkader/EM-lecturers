import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/mistral', () => ({ getMistralConfig: () => ({}) }));
vi.mock('../../utils', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { mergeLetterPairReads, parseLetterPair } from '../ocrOptionRegions';

describe('parseLetterPair', () => {
  it('reads plain pairs with unknown order', () => {
    expect(parseLetterPair('س / ص')).toEqual({ pair: ['س', 'ص'], order: 'unknown' });
  });

  it('knows a leading circled label means reading order', () => {
    expect(parseLetterPair('① س / ص')).toEqual({ pair: ['س', 'ص'], order: 'reading' });
    expect(parseLetterPair('ب ص / ل')).toEqual({ pair: ['ص', 'ل'], order: 'reading' });
    expect(parseLetterPair('بص / ل')).toEqual({ pair: ['ص', 'ل'], order: 'reading' });
  });

  it('knows a trailing label means visual order', () => {
    expect(parseLetterPair('ل / ص ب')).toEqual({ pair: ['ل', 'ص'], order: 'visual' });
  });

  it('rejects words and other shapes', () => {
    expect(parseLetterPair('طوليًا / عرضيًا')).toBeNull();
    expect(parseLetterPair('4/3')).toBeNull();
    expect(parseLetterPair('س / ص / ع')).toBeNull();
  });
});

describe('mergeLetterPairReads', () => {
  const earlier: Array<[string, string]> = [
    ['س', 'ص'],
    ['س', 'ل'],
    ['ع', 'ص'],
    ['ل', 'س'],
  ];

  it('fixes the one misread letter', () => {
    const merged = mergeLetterPairReads(earlier, [
      ['س', 'ص'],
      ['ص', 'ل'],
      ['ع', 'ص'],
      ['ل', 'س'],
    ]);
    expect(merged?.[1]).toEqual(['ص', 'ل']);
    expect(merged?.[0]).toEqual(['س', 'ص']);
  });

  it('keeps earlier text when reads are missing or unrelated', () => {
    expect(mergeLetterPairReads(earlier, [null, null, null, null])).toBeNull();
    expect(
      mergeLetterPairReads(earlier, [null, ['م', 'ن'], null, null]),
    ).toBeNull();
  });

  it('rejects reads that make options identical', () => {
    expect(
      mergeLetterPairReads(earlier, [null, ['س', 'ص'], null, null]),
    ).toBeNull();
  });
});
