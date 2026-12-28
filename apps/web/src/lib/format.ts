const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** "23 Dec 2026", in UTC, so that a date does not depend on who is looking. */
export const formatDay = (iso: string) => DAY.format(new Date(iso));

export const count = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
