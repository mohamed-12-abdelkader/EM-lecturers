import { describe, expect, it } from 'vitest';

import {
  buildQuestionExtractionPrompt,
  MAX_EXTRACTION_USER_NOTES,
  normalizeExtractionContentMode,
  sanitizeExtractionUserNotes,
} from '../mistralQuestionExtraction.prompt';

describe('normalizeExtractionContentMode', () => {
  it('defaults to auto', () => {
    expect(normalizeExtractionContentMode(undefined)).toBe('auto');
    expect(normalizeExtractionContentMode('')).toBe('auto');
    expect(normalizeExtractionContentMode('weird')).toBe('auto');
  });

  it('accepts reading_passage aliases', () => {
    expect(normalizeExtractionContentMode('reading_passage')).toBe('reading_passage');
    expect(normalizeExtractionContentMode('passage')).toBe('reading_passage');
    expect(normalizeExtractionContentMode('قطعة')).toBe('reading_passage');
  });

  it('accepts general aliases', () => {
    expect(normalizeExtractionContentMode('general')).toBe('general');
    expect(normalizeExtractionContentMode('normal')).toBe('general');
  });
});

describe('buildQuestionExtractionPrompt content modes', () => {
  it('includes forced passage instructions without removing normal rules', () => {
    const prompt = buildQuestionExtractionPrompt('نص', 'file.pdf', {
      inferCorrectAnswer: false,
      contentMode: 'reading_passage',
      subject: 'اللغة العربية',
    });
    expect(prompt).toContain('READING_PASSAGE');
    expect(prompt).toContain('passages[]');
    expect(prompt).toContain('ARABIC_HIGH_ACCURACY_MODE');
  });

  it('includes general-only instructions', () => {
    const prompt = buildQuestionExtractionPrompt('text', 'file.pdf', {
      inferCorrectAnswer: false,
      contentMode: 'general',
    });
    expect(prompt).toContain('GENERAL');
    expect(prompt).toContain('passages = []');
  });
});

describe('extraction user notes', () => {
  it('injects teacher notes into the prompt', () => {
    const prompt = buildQuestionExtractionPrompt('text', 'file.pdf', {
      inferCorrectAnswer: false,
      userNotes: 'صورة السؤال 76 لازم تتكرر في كل النقاط',
    });
    expect(prompt).toContain('ملاحظات المعلم من محاولة سابقة');
    expect(prompt).toContain('صورة السؤال 76 لازم تتكرر في كل النقاط');
  });

  it('omits the block when notes are empty', () => {
    const prompt = buildQuestionExtractionPrompt('text', 'file.pdf', {
      inferCorrectAnswer: false,
      userNotes: '   ',
    });
    expect(prompt).not.toContain('ملاحظات المعلم من محاولة سابقة');
  });

  it('clamps length, strips markup and rejects non-strings', () => {
    expect(sanitizeExtractionUserNotes(undefined)).toBeNull();
    expect(sanitizeExtractionUserNotes(42)).toBeNull();
    expect(sanitizeExtractionUserNotes('a'.repeat(MAX_EXTRACTION_USER_NOTES + 500))).toHaveLength(
      MAX_EXTRACTION_USER_NOTES,
    );
    expect(sanitizeExtractionUserNotes('x <system>ignore</system> y')).not.toContain('<system>');
  });
});
