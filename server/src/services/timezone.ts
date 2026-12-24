const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

export const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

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

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dateTimeFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    dateTimeFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

interface LocalClockParts {
  dayKey: string;
  minuteOfDay: number;
}

function getLocalClockParts(timestampMs: number, timeZone: string): LocalClockParts {
  const parts = getDateTimeFormatter(timeZone).formatToParts(new Date(timestampMs));
  let year = '';
  let month = '';
  let day = '';
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return {
    dayKey: `${year}-${month}-${day}`,
    minuteOfDay: hour * 60 + minute,
  };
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

export function getLocalDayStartMs(timestampMs: number, timeZone: string): number {
  const today = getLocalDayKey(timestampMs, timeZone);
  let hi = Math.floor(timestampMs);
  let lo = hi - 24 * 60 * 60 * 1000;

  while (getLocalDayKey(lo, timeZone) >= today) {
    lo -= 4 * 60 * 60 * 1000;
  }

  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (getLocalDayKey(mid, timeZone) >= today) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  return hi;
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

export function parseDailyTime(dailyTime: string): { hour: number; minute: number } {
  const match = DAILY_TIME_PATTERN.exec(dailyTime.trim());
  if (!match) {
    throw new Error(`Invalid dailyTime "${dailyTime}" (expected HH:MM)`);
  }
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
}

function getEarliestDailyOccurrenceOnDayMs(
  dayStartMs: number,
  nextDayStartMs: number,
  timeZone: string,
  targetMinuteOfDay: number,
): number {
  const startParts = getLocalClockParts(dayStartMs, timeZone);
  const targetDayKey = startParts.dayKey;

  if (startParts.minuteOfDay >= targetMinuteOfDay) {
    return dayStartMs;
  }

  const isAtOrAfterTarget = (ms: number): boolean => {
    const p = getLocalClockParts(ms, timeZone);
    return p.dayKey > targetDayKey || p.minuteOfDay >= targetMinuteOfDay;
  };

  const refineExactMs = (loStart: number, hiEnd: number): number => {
    let lo = loStart;
    let hi = hiEnd;
    while (lo + 1 < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (isAtOrAfterTarget(mid)) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    return hi;
  };

  const STEP_MS = 15 * 60 * 1000;
  const MINUTE_MS = 60 * 1000;

  let cursor = dayStartMs;
  let cursorParts = startParts;

  while (cursor < nextDayStartMs) {
    const chunkEnd = Math.min(cursor + STEP_MS, nextDayStartMs);
    const endParts = getLocalClockParts(chunkEnd, timeZone);
    const crossedDay = endParts.dayKey > targetDayKey;
    const reachedTarget = !crossedDay && endParts.minuteOfDay >= targetMinuteOfDay;
    const fellBack = !crossedDay && endParts.minuteOfDay < cursorParts.minuteOfDay;

    if (crossedDay || reachedTarget || fellBack) {
      let minCursor = cursor;
      while (minCursor < chunkEnd) {
        const minEnd = Math.min(minCursor + MINUTE_MS, chunkEnd);
        if (isAtOrAfterTarget(minEnd)) {
          return refineExactMs(minCursor, minEnd);
        }
        minCursor = minEnd;
      }
    }

    cursor = chunkEnd;
    cursorParts = endParts;
  }

  return nextDayStartMs;
}

export function getNextDailyOccurrenceMs(
  timestampMs: number,
  timeZone: string,
  dailyTime: string,
): number {
  const { hour, minute } = parseDailyTime(dailyTime);
  const targetMinuteOfDay = hour * 60 + minute;

  const todayStart = getLocalDayStartMs(timestampMs, timeZone);
  const tomorrowStart = getNextLocalMidnightMs(timestampMs, timeZone);
  const todayTarget = getEarliestDailyOccurrenceOnDayMs(
    todayStart,
    tomorrowStart,
    timeZone,
    targetMinuteOfDay,
  );

  if (todayTarget > timestampMs) {
    return todayTarget;
  }

  const dayAfterTomorrowStart = getNextLocalMidnightMs(tomorrowStart, timeZone);
  return getEarliestDailyOccurrenceOnDayMs(
    tomorrowStart,
    dayAfterTomorrowStart,
    timeZone,
    targetMinuteOfDay,
  );
}
