/** Week helpers for center attendance (ISO date strings YYYY-MM-DD). */

export function parseIsoDate(dateStr: string): Date {
  const d = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date: ${dateStr}`);
  }
  return d;
}

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Resolve week range containing `dateStr`.
 * `weekStartsOn`: 0=Sunday … 6=Saturday (JS getDay()).
 */
export function weekRangeContaining(
  dateStr: string,
  weekStartsOn = 6,
): { week_start: string; week_end: string } {
  const d = parseIsoDate(dateStr);
  const day = d.getDay();
  const diff = (day - weekStartsOn + 7) % 7;
  const start = new Date(d);
  start.setDate(d.getDate() - diff);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return { week_start: toIsoDate(start), week_end: toIsoDate(end) };
}

export function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const idx = year * 12 + (month - 1) + delta;
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}
