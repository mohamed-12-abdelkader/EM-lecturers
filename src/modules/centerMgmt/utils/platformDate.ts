import { config } from '../../../utils';

/**
 * "اليوم" و"الشهر الحالي" بتوقيت المنصة (القاهرة) مش بتوقيت السيرفر (UTC).
 * من غير كده حضور ما بعد نص الليل كان بيتسجل/يتحسب على اليوم اللي قبله.
 */
export function platformDateIso(
  now: Date = new Date(),
  timeZone = config.PLATFORM_TIMEZONE,
): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function platformYearMonth(
  now: Date = new Date(),
  timeZone = config.PLATFORM_TIMEZONE,
): { year: number; month: number } {
  const [year, month] = platformDateIso(now, timeZone).split('-').map(Number);
  return { year, month };
}
