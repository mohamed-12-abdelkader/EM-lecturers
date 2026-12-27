import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils', () => ({ config: { PLATFORM_TIMEZONE: 'Africa/Cairo' } }));

import { platformDateIso, platformYearMonth } from '../utils/platformDate';

describe('platform date (Cairo)', () => {
  it('is already the next day after midnight in Cairo while UTC is still yesterday', () => {
    const now = new Date('2026-12-31T22:30:00Z');
    expect(platformDateIso(now)).toBe('2027-01-01');
    expect(platformYearMonth(now)).toEqual({ year: 2027, month: 1 });
  });

  it('follows summer time', () => {
    expect(platformDateIso(new Date('2026-07-01T21:30:00Z'))).toBe('2026-07-02');
    expect(platformDateIso(new Date('2026-07-01T20:30:00Z'))).toBe('2026-07-01');
  });
});
