const cache = new Map<string, Intl.DateTimeFormat>();

export interface LocalBucket {
  day: string; // YYYY-MM-DD
  month: string; // YYYY-MM
  year: number;
  hour: number;
}

/** Calendar bucket of an instant in the given IANA timezone. */
export function localBucket(ms: number, timeZone: string): LocalBucket {
  let fmt = cache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    cache.set(timeZone, fmt);
  }
  let y = '';
  let m = '';
  let d = '';
  let h = '';
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') d = p.value;
    else if (p.type === 'hour') h = p.value;
  }
  return { day: `${y}-${m}-${d}`, month: `${y}-${m}`, year: Number(y), hour: Number(h) };
}
