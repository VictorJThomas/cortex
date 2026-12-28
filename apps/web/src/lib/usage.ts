export type DayRow = { day: string; costUsd: number; requestCount: number };
export type Usage = { days: DayRow[]; dailyCapUsd: number };

export function pickUsage(body: unknown): Usage | undefined {
  const { days, dailyCapUsd } = (body ?? {}) as Partial<Usage>;
  if (!Array.isArray(days) || !Number.isFinite(dailyCapUsd)) return undefined;
  const valid = days.every((d) => typeof d?.day === 'string' && Number.isFinite(d.costUsd) && Number.isFinite(d.requestCount));
  return valid ? { days, dailyCapUsd: dailyCapUsd as number } : undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `length` UTC days in order. The API returns only days with usage; the others spent nothing. */
export function dailySeries(rows: DayRow[], today: string, length: number): DayRow[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const end = Date.parse(rows.reduce((last, r) => (r.day > last ? r.day : last), today));
  return Array.from({ length }, (_, i) => {
    const day = new Date(end - (length - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return byDay.get(day) ?? { day, costUsd: 0, requestCount: 0 };
  });
}

/** Heights as fractions of the plot, with zero at the bottom. The cap always fits in it. */
export function chartScale(values: number[], cap: number) {
  const top = Math.max(cap, ...values, 0) || 1;
  return {
    ratio: (value: number) => Math.max(0, value) / top,
    capRatio: cap > 0 ? cap / top : null,
  };
}

export function capState(spent: number, cap: number): 'under' | 'near' | 'reached' {
  if (cap <= 0) return 'under';
  if (spent >= cap) return 'reached';
  return spent >= cap * 0.75 ? 'near' : 'under';
}

export function formatDollars(usd: number): string {
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}
