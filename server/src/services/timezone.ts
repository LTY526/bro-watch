const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDayFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dayFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    return false;
  }
  if (/^[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return false;
  }
  try {
    getDayFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function getLocalDayKey(timestampMs: number, timeZone: string): string {
  const parts = getDayFormatter(timeZone).formatToParts(new Date(timestampMs));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

export function getNextLocalMidnightMs(timestampMs: number, timeZone: string): number {
  const today = getLocalDayKey(timestampMs, timeZone);
  let lo = Math.floor(timestampMs);
  let hi = lo + 24 * 60 * 60 * 1000;

  while (getLocalDayKey(hi, timeZone) <= today) {
    hi += 4 * 60 * 60 * 1000;
  }

  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (getLocalDayKey(mid, timeZone) > today) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  return hi;
}
