import { ApiError } from './api.service';
import type { CreditLedgerReason, CreditSummaryDTO } from './models';

export const MIN_DAILY_CREDITS = 0;
export const MAX_DAILY_CREDITS = 1000;
export const MIN_CREDIT_ADJUST_DELTA = -100000;
export const MAX_CREDIT_ADJUST_DELTA = 100000;

export const COMMON_IANA_TIMEZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Vancouver',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Europe/Madrid',
  'Europe/Rome',
  'Europe/Stockholm',
  'Europe/Warsaw',
  'Europe/Istanbul',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Bangkok',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Seoul',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Australia/Melbourne',
  'Pacific/Auckland',
];

export interface InsufficientCreditsInfo {
  message: string;
  balance: number;
  required: number;
  dailyAllowance: number | null;
  nextRefillAt: number | null;
}

export function extractCreditSummary(source: CreditSummaryDTO): CreditSummaryDTO {
  return {
    enabled: source.enabled,
    unlimited: source.unlimited,
    balance: source.balance,
    dailyAllowance: source.dailyAllowance,
    dailyAllowanceOverride: source.dailyAllowanceOverride,
    defaultDailyCredits: source.defaultDailyCredits,
    serverTimezone: source.serverTimezone,
    lastRefillDay: source.lastRefillDay,
    nextRefillAt: source.nextRefillAt,
  };
}

export function isRequestBlockedByCredits(
  summary: CreditSummaryDTO | null | undefined,
): boolean {
  if (!summary || !summary.enabled || summary.unlimited) {
    return false;
  }
  return (summary.balance ?? 0) < 1;
}

export function parseInsufficientCreditsError(err: unknown): InsufficientCreditsInfo | null {
  if (!(err instanceof ApiError)) {
    return null;
  }
  if (err.code !== 'INSUFFICIENT_CREDITS') {
    return null;
  }

  const details = err.details ?? {};
  const balance =
    typeof details['balance'] === 'number' && Number.isFinite(details['balance'])
      ? Math.max(0, Math.floor(details['balance']))
      : 0;
  const required =
    typeof details['required'] === 'number' && Number.isFinite(details['required'])
      ? Math.max(1, Math.floor(details['required']))
      : 1;
  const dailyAllowance =
    typeof details['dailyAllowance'] === 'number' && Number.isFinite(details['dailyAllowance'])
      ? Math.max(0, Math.floor(details['dailyAllowance']))
      : null;
  const nextRefillAt =
    typeof details['nextRefillAt'] === 'number' && Number.isFinite(details['nextRefillAt'])
      ? details['nextRefillAt']
      : null;

  return {
    message: err.message || 'Insufficient request credits',
    balance,
    required,
    dailyAllowance,
    nextRefillAt,
  };
}

export function formatCreditDelta(delta: number): string {
  if (!Number.isFinite(delta)) return '0';
  const rounded = Math.trunc(delta);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

export function formatCreditLedgerReason(reason: CreditLedgerReason): string {
  switch (reason) {
    case 'initial_grant':
      return 'Initial grant';
    case 'daily_refill':
      return 'Daily refill';
    case 'request_spend':
      return 'Request spent';
    case 'request_refund':
      return 'Request refund';
    case 'admin_adjust':
      return 'Admin adjustment';
  }
}

export function formatCreditBalanceRatio(summary: CreditSummaryDTO | null | undefined): string {
  if (!summary) return '—';
  if (summary.unlimited) return '∞';
  const balance = summary.balance ?? 0;
  const daily = summary.dailyAllowance ?? summary.defaultDailyCredits;
  return `${balance} / ${daily}`;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function detectBrowserTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidIanaTimeZone(resolved)) {
      return resolved;
    }
  } catch {
  }
  return 'UTC';
}

export function formatRefillTime(
  nextRefillAt: number | null | undefined,
  serverTimezone?: string | null,
): string {
  if (typeof nextRefillAt !== 'number' || !Number.isFinite(nextRefillAt)) {
    return 'next daily reset';
  }

  const date = new Date(nextRefillAt);
  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };

  try {
    const localFormatted = new Intl.DateTimeFormat(undefined, options).format(date);
    if (serverTimezone && isValidIanaTimeZone(serverTimezone)) {
      return `${localFormatted} (${serverTimezone} midnight)`;
    }
    return localFormatted;
  } catch {
    return date.toISOString();
  }
}

export function formatLedgerTimestamp(
  epochMs: number,
  serverTimezone?: string | null,
): string {
  if (!Number.isFinite(epochMs)) return '';
  const date = new Date(epochMs);
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(serverTimezone && isValidIanaTimeZone(serverTimezone)
      ? { timeZone: serverTimezone.trim() }
      : {}),
  };
  try {
    return new Intl.DateTimeFormat(undefined, options).format(date);
  } catch {
    return date.toISOString();
  }
}

export function validateCreditAdjustment(
  rawDelta: string | number,
  currentBalance: number,
): { ok: true; delta: number; nextBalance: number } | { ok: false; error: string } {
  const normalized = typeof rawDelta === 'number' ? String(rawDelta) : rawDelta.trim();
  if (!/^[+-]?\d+$/.test(normalized)) {
    return { ok: false, error: 'Enter a whole number (use a negative value to deduct).' };
  }

  const delta = Number(normalized);
  if (!Number.isSafeInteger(delta) || delta === 0) {
    return { ok: false, error: 'Adjustment must be a non-zero whole number.' };
  }
  if (delta < MIN_CREDIT_ADJUST_DELTA || delta > MAX_CREDIT_ADJUST_DELTA) {
    return {
      ok: false,
      error: `Adjustment must be between ${MIN_CREDIT_ADJUST_DELTA} and ${MAX_CREDIT_ADJUST_DELTA}.`,
    };
  }

  const nextBalance = currentBalance + delta;
  if (nextBalance < 0) {
    return {
      ok: false,
      error: `Deduction exceeds current balance (${currentBalance}). Balance cannot drop below 0.`,
    };
  }

  return { ok: true, delta, nextBalance };
}

export function validateDailyAllowanceOverride(
  rawOverride: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = rawOverride.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `Daily allowance override must be blank or a whole number between ${MIN_DAILY_CREDITS} and ${MAX_DAILY_CREDITS}.`,
    };
  }

  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_DAILY_CREDITS || value > MAX_DAILY_CREDITS) {
    return {
      ok: false,
      error: `Daily allowance override must be between ${MIN_DAILY_CREDITS} and ${MAX_DAILY_CREDITS}.`,
    };
  }

  return { ok: true, value };
}
