import { describe, expect, it } from 'vitest';

import {
  cleanOptionLabel,
  detectLabelScheme,
  orderOptionsByLabel,
  remapAnswerIndex,
} from '../optionLabels';

const opts = (labels: string[]) => labels.map((label, i) => ({ label, text: `t${i}` }));

describe('cleanOptionLabel', () => {
  it('removes brackets, punctuation and tatweel', () => {
    expect(cleanOptionLabel('(أ)')).toBe('أ');
    expect(cleanOptionLabel('جـ')).toBe('ج');
    expect(cleanOptionLabel('ب -')).toBe('ب');
    expect(cleanOptionLabel('ا')).toBe('أ');
    expect(cleanOptionLabel('ه')).toBe('هـ');
  });

  it('turns Arabic-Indic digits into western digits', () => {
    expect(cleanOptionLabel('٣)')).toBe('3');
  });
});

describe('detectLabelScheme', () => {
  it('detects each printed style', () => {
    expect(detectLabelScheme(['أ', 'ب', 'ج', 'د'])).toBe('arabic');
    expect(detectLabelScheme(['1', '2', '3'])).toBe('digit');
    expect(detectLabelScheme(['a', 'b', 'c'])).toBe('latin');
    expect(detectLabelScheme(['A', 'B', 'C'])).toBe('LATIN');
    expect(detectLabelScheme(['i', 'ii', 'iii'])).toBe('roman');
  });

  it('treats a lone «i» as a letter, not a roman numeral', () => {
    expect(detectLabelScheme(['h', 'i', 'j'])).toBe('latin');
  });
});

describe('orderOptionsByLabel', () => {
  it('orders by label and keeps the printed style', () => {
    const r = orderOptionsByLabel(opts(['3', '1', '٢', '4']));
    expect(r.options.map((o) => o.label)).toEqual(['1', '2', '3', '4']);
    expect(r.options.map((o) => o.text)).toEqual(['t1', 't2', 't0', 't3']);
  });

  it('keeps a fifth option', () => {
    const r = orderOptionsByLabel(opts(['هـ', 'د', 'أ', 'ب', 'ج']));
    expect(r.options.map((o) => o.label)).toEqual(['أ', 'ب', 'ج', 'د', 'هـ']);
  });

  it('keeps the given order when labels repeat or mix schemes', () => {
    expect(orderOptionsByLabel(opts(['أ', 'ب', 'أ'])).from).toEqual([0, 1, 2]);
    expect(orderOptionsByLabel(opts(['b', 'أ', '3'])).from).toEqual([0, 1, 2]);
  });

  it('fills missing labels in the scheme of the others', () => {
    const r = orderOptionsByLabel(opts(['', 'b', 'c']));
    expect(r.options.map((o) => o.label)).toEqual(['a', 'b', 'c']);
  });

  it('moves the answer index with its option', () => {
    const r = orderOptionsByLabel(opts(['ج', 'أ', 'ب']));
    // Answer was the option labelled «أ» (old index 1) → now first.
    expect(remapAnswerIndex(1, r.from)).toBe(0);
  });
});
