import { describe, expect, it } from 'vitest';
import * as XLSX from '../../../../../vendor/xlsx/xlsx';
import { classifySendError, extractProviderMessageId, retryBackoffSeconds } from '../errors';
import { analyzeWorkbook, buildWorkbook, ImportError } from '../excel';
import { advancePacing, effectiveMessageDelay, isOptOutMessage } from '../pacing';
import { analyzePhones, checkCampaignPhone } from '../phone';

const phoneOf = (v: string, c: any = 'EG') => {
  const r = checkCampaignPhone(v, c);
  return r.ok ? r.phone : null;
};

describe('phone normalization', () => {
  it('normalizes Egyptian formats', () => {
    for (const v of [
      '01012345678',
      '1012345678',
      '201012345678',
      '+20 101 234 5678',
      '00201012345678',
      '+2001012345678',
      '٠١٠١٢٣٤٥٦٧٨',
      '1012345678.0',
    ]) {
      expect(phoneOf(v), v).toBe('201012345678');
    }
  });

  it('normalizes international numbers', () => {
    expect(phoneOf('+966 50 123 4567')).toBe('966501234567');
    expect(phoneOf('966501234567')).toBe('966501234567');
    expect(phoneOf('00971501234567')).toBe('971501234567');
    expect(phoneOf('+1 415 555 2671')).toBe('14155552671');
    expect(phoneOf('0501234567', 'SA')).toBe('966501234567');
  });

  it('rejects invalid numbers', () => {
    for (const v of ['123', 'abc', '01312345678', '0223456789', '+999123', '1.01E+11', '0101234']) {
      expect(phoneOf(v), v).toBeNull();
    }
  });

  it('dedupes across formats and counts', () => {
    const { summary } = analyzePhones(
      ['01012345678', '+201012345678', 'x', '', '01112345678'].map((value, i) => ({
        row: i + 1,
        value,
      })),
      'EG',
      new Set(['201112345678']),
    );
    expect(summary).toEqual({
      total: 4,
      valid: 1,
      duplicate: 1,
      invalid: 1,
      opted_out: 1,
      empty: 1,
    });
  });
});

function book(rows: unknown[][], bookType: XLSX.BookType): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'S1');
  return XLSX.write(wb, { type: 'buffer', bookType });
}

describe('excel import', () => {
  const rows = [
    ['الاسم', 'الموبايل', 'بديل'],
    ['أحمد', 1012345678, '01112345678'],
    ['منى', 201212345678, ''],
    ['علي', '01012345678', 'bad'],
  ];

  for (const type of ['xlsx', 'biff8'] as const) {
    it(`reads ${type} and detects the phone column`, () => {
      const name = type === 'xlsx' ? 'a.xlsx' : 'a.xls';
      const a = analyzeWorkbook(book(rows, type), name, { country: 'EG' });
      expect(a.has_header).toBe(true);
      expect(a.column).toBe(1);
      expect(a.summary.valid).toBe(2);
      expect(a.summary.duplicate).toBe(1);
      expect(a.rows[0].row).toBe(2);

      const b = analyzeWorkbook(book(rows, type), name, { country: 'EG', column: 2 });
      expect(b.summary.valid).toBe(1);
      expect(b.summary.invalid).toBe(1);
    });
  }

  it('handles files without a header', () => {
    const a = analyzeWorkbook(book([['01012345678']], 'xlsx'), 'a.xlsx', { country: 'EG' });
    expect(a.has_header).toBe(false);
    expect(a.summary.valid).toBe(1);
  });

  it('rejects other files', () => {
    expect(() =>
      analyzeWorkbook(Buffer.from('a,b\n1,2\n3,4'), 'a.xlsx', { country: 'EG' }),
    ).toThrow(ImportError);
    expect(() => analyzeWorkbook(book(rows, 'xlsx'), 'a.csv', { country: 'EG' })).toThrow(
      ImportError,
    );
  });

  it('exports formula-like text as plain strings', () => {
    const wb = XLSX.read(buildWorkbook([{ name: 'x', rows: [['=1+1']] }]));
    expect(wb.Sheets.x.A1.f).toBeUndefined();
    expect(wb.Sheets.x.A1.v).toBe('=1+1');
  });
});

describe('send errors', () => {
  const http = (status: number, data: unknown) =>
    classifySendError({ response: { status, data } }).kind;
  it('classifies', () => {
    expect(http(429, {})).toBe('halt');
    expect(http(500, { error: 'rate-overlimit' })).toBe('halt');
    expect(http(409, { error: 'Session not ready' })).toBe('halt');
    expect(http(401, {})).toBe('halt');
    expect(http(422, { error: 'Number not registered on WhatsApp' })).toBe('fail');
    expect(http(500, { error: 'boom' })).toBe('fail');
    expect(http(503, {})).toBe('retry');
    expect(http(504, {})).toBe('unknown');
    expect(classifySendError({ code: 'ECONNREFUSED', message: 'x' }).kind).toBe('retry');
    expect(classifySendError({ code: 'ECONNABORTED', message: 'timeout' }).kind).toBe('unknown');
    expect(retryBackoffSeconds(2)).toBe(60);
    expect(extractProviderMessageId({ id: { _serialized: 'abc' } })).toBe('abc');
  });
});

describe('pacing', () => {
  const base = {
    batchSize: 2,
    messageDelaySeconds: 10,
    batchDelaySeconds: 120,
    batchProgress: 0,
    currentBatch: 1,
  };
  it('uses fixed gaps', () => {
    expect(advancePacing(base)).toEqual({ batchProgress: 1, currentBatch: 1, waitSeconds: 10 });
    expect(advancePacing({ ...base, batchProgress: 1 })).toEqual({
      batchProgress: 0,
      currentBatch: 2,
      waitSeconds: 120,
    });
    expect(effectiveMessageDelay(3, 6)).toBe(10);
  });
  it('detects opt-out replies only on exact phrases', () => {
    expect(isOptOutMessage('إيقاف')).toBe(true);
    expect(isOptOutMessage('STOP.')).toBe(true);
    expect(isOptOutMessage('stop by tomorrow')).toBe(false);
  });
});
