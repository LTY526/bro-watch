import '@angular/compiler';
import { describe, expect, it } from 'bun:test';
import { ApiError } from './api.service';
import {
  formatCreditBalanceRatio,
  formatCreditDelta,
  formatCreditLedgerReason,
  formatRefillTime,
  isRequestBlockedByCredits,
  isValidIanaTimeZone,
  parseInsufficientCreditsError,
  validateCreditAdjustment,
  validateDailyAllowanceOverride,
} from './credits.utils';
import type { CreditSummaryDTO } from './models';

function makeSummary(overrides: Partial<CreditSummaryDTO> = {}): CreditSummaryDTO {
  return {
    enabled: true,
    unlimited: false,
    balance: 3,
    dailyAllowance: 5,
    dailyAllowanceOverride: null,
    defaultDailyCredits: 5,
    serverTimezone: 'UTC',
    lastRefillDay: '2026-12-24',
    nextRefillAt: Date.UTC(2026, 11, 25, 0, 0, 0),
    ...overrides,
  };
}

describe('credits.utils', () => {
  it('gates non-admin requests strictly when creditsEnabled is true and balance is 0', () => {
    expect(isRequestBlockedByCredits(null)).toBe(false);
    expect(isRequestBlockedByCredits(makeSummary({ enabled: true, balance: 1 }))).toBe(false);
    expect(isRequestBlockedByCredits(makeSummary({ enabled: true, balance: 0 }))).toBe(true);
    expect(
      isRequestBlockedByCredits(makeSummary({ enabled: true, unlimited: true, balance: null })),
    ).toBe(false);
    expect(isRequestBlockedByCredits(makeSummary({ enabled: false, balance: 0 }))).toBe(false);
  });

  it('parses HTTP 409 INSUFFICIENT_CREDITS top-level payload cleanly', () => {
    const nextRefillAt = Date.UTC(2026, 11, 25, 0, 0, 0);
    const err = new ApiError('Insufficient request credits', 409, {
      code: 'INSUFFICIENT_CREDITS',
      details: {
        error: 'Insufficient request credits',
        code: 'INSUFFICIENT_CREDITS',
        balance: 0,
        required: 1,
        dailyAllowance: 5,
        nextRefillAt,
      },
    });

    expect(parseInsufficientCreditsError(err)).toEqual({
      message: 'Insufficient request credits',
      balance: 0,
      required: 1,
      dailyAllowance: 5,
      nextRefillAt,
    });

    expect(
      parseInsufficientCreditsError(new ApiError('Not found', 404, { code: 'NOT_FOUND' })),
    ).toBeNull();
    expect(parseInsufficientCreditsError(new Error('Network error'))).toBeNull();
  });

  it('formats deltas, reasons, balance ratios, and refill times', () => {
    expect(formatCreditDelta(5)).toBe('+5');
    expect(formatCreditDelta(-1)).toBe('-1');
    expect(formatCreditDelta(0)).toBe('0');

    expect(formatCreditLedgerReason('initial_grant')).toBe('Initial grant');
    expect(formatCreditLedgerReason('daily_refill')).toBe('Daily refill');
    expect(formatCreditLedgerReason('request_spend')).toBe('Request spent');
    expect(formatCreditLedgerReason('request_refund')).toBe('Request refund');
    expect(formatCreditLedgerReason('admin_adjust')).toBe('Admin adjustment');

    expect(formatCreditBalanceRatio(null)).toBe('—');
    expect(formatCreditBalanceRatio(makeSummary({ unlimited: true, balance: null }))).toBe('∞');
    expect(formatCreditBalanceRatio(makeSummary({ balance: 2, dailyAllowance: 5 }))).toBe('2 / 5');

    expect(formatRefillTime(null)).toBe('next daily reset');
    const formatted = formatRefillTime(Date.UTC(2026, 11, 25, 0, 0, 0), 'Asia/Singapore');
    expect(formatted).toContain('Asia/Singapore midnight');
  });

  it('validates IANA timezones accurately', () => {
    expect(isValidIanaTimeZone('UTC')).toBe(true);
    expect(isValidIanaTimeZone('America/New_York')).toBe(true);
    expect(isValidIanaTimeZone('Asia/Singapore')).toBe(true);
    expect(isValidIanaTimeZone('')).toBe(false);
    expect(isValidIanaTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidIanaTimeZone('Not_A_Timezone')).toBe(false);
  });

  it('validates admin credit adjustments and enforces non-negative balances', () => {
    expect(validateCreditAdjustment('5', 2)).toEqual({ ok: true, delta: 5, nextBalance: 7 });
    expect(validateCreditAdjustment('-2', 2)).toEqual({ ok: true, delta: -2, nextBalance: 0 });
    expect(validateCreditAdjustment('-3', 2).ok).toBe(false);
    expect(validateCreditAdjustment('0', 5).ok).toBe(false);
    expect(validateCreditAdjustment('1.5', 5).ok).toBe(false);
    expect(validateCreditAdjustment('abc', 5).ok).toBe(false);
    expect(validateCreditAdjustment('100001', 5).ok).toBe(false);
  });

  it('validates per-user daily allowance overrides including blank clear and 0', () => {
    expect(validateDailyAllowanceOverride('')).toEqual({ ok: true, value: null });
    expect(validateDailyAllowanceOverride('   ')).toEqual({ ok: true, value: null });
    expect(validateDailyAllowanceOverride('0')).toEqual({ ok: true, value: 0 });
    expect(validateDailyAllowanceOverride('25')).toEqual({ ok: true, value: 25 });
    expect(validateDailyAllowanceOverride('1000')).toEqual({ ok: true, value: 1000 });
    expect(validateDailyAllowanceOverride('-1').ok).toBe(false);
    expect(validateDailyAllowanceOverride('1001').ok).toBe(false);
    expect(validateDailyAllowanceOverride('2.5').ok).toBe(false);
  });
});
