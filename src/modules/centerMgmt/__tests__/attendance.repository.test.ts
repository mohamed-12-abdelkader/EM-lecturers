import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../db/pool', () => ({ default: { query } }));

import { AttendanceRepository } from '../repositories/attendance.repository';

/** Postgres يرفض الاستعلام (500) لو عدد القيم لا يساوي عدد $n المستخدمة فعلاً في الـ SQL. */
function expectPlaceholdersMatchParams() {
  for (const [sql, params] of query.mock.calls as Array<[string, unknown[]]>) {
    const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    const expected = new Set(params.map((_, i) => i + 1));
    expect(used, sql).toEqual(expected);
  }
}

describe('AttendanceRepository SQL parameters', () => {
  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  const week = { weekStart: '2026-12-26', weekEnd: '2027-01-01', requiredSessions: 2 };

  it.each([{}, { groupId: 3 }, { search: 'أحمد' }, { groupId: 3, search: 'أحمد' }])(
    'weeklyCompliance %o',
    async (opts) => {
      await AttendanceRepository.weeklyCompliance(1, { ...week, ...opts });
      expectPlaceholdersMatchParams();
    },
  );

  it.each([true, false])(
    'today, period stats and rankings (perStudentDay=%s)',
    async (perStudentDay) => {
      await AttendanceRepository.todaySummary(1, '2026-12-27', { perStudentDay });
      for (const groupId of [undefined, 3]) {
        await AttendanceRepository.periodStats(1, '2026-12-01', '2026-12-31', {
          groupId,
          perStudentDay,
        });
        for (const orderBy of [
          'most_present',
          'most_absent',
          'highest_rate',
          'lowest_rate',
        ] as const) {
          for (const search of [undefined, 'أحمد']) {
            await AttendanceRepository.rankings(1, {
              from: '2026-12-01',
              to: '2026-12-31',
              groupId,
              orderBy,
              search,
              perStudentDay,
            });
          }
        }
      }
      expectPlaceholdersMatchParams();
    },
  );

  it('orders rankings by numbers, never by the text columns', async () => {
    await AttendanceRepository.rankings(1, {
      from: '2026-12-01',
      to: '2026-12-31',
      orderBy: 'most_absent',
    });
    const sql = String(query.mock.calls[0][0]);
    expect(sql.slice(sql.lastIndexOf('ORDER BY'))).toContain('COALESCE(agg.absent, 0) DESC');
  });
});
