import type { Database } from 'bun:sqlite';
import type { AppConfig } from '../config';
import {
  withImmediateTx,
  type CreditLedgerReason,
  type CreditLedgerRow,
  type UserCreditsRow,
  type UserRole,
  type UserRow,
} from '../db';
import type { DomainEventBus } from '../events/bus';
import {
  DEFAULT_PAGE_SIZE,
  MAX_LEGACY_LIMIT,
  buildPaginationMeta,
  type PaginationMeta,
} from '../routes/pagination';
import { getKnownSecrets, getRawSettings, type RawSettings } from '../routes/settings';
import { redactSecrets } from '../security/redact';
import {
  getLocalDayKey,
  getNextLocalMidnightMs,
  isValidIanaTimeZone,
} from './timezone';

export { getLocalDayKey, getNextLocalMidnightMs, isValidIanaTimeZone };

export class CreditError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 404 | 409;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 404 | 409 = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CreditError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface CreditSummaryDTO {
  enabled: boolean;
  unlimited: boolean;
  balance: number | null;
  dailyAllowance: number | null;
  dailyAllowanceOverride: number | null;
  defaultDailyCredits: number;
  serverTimezone: string;
  lastRefillDay: string | null;
  nextRefillAt: number | null;
}

export interface CreditLedgerEntryDTO {
  id: number;
  userId: number;
  delta: number;
  balanceAfter: number;
  reason: CreditLedgerReason;
  requestId: number | null;
  actorUserId: number | null;
  actorUsername: string | null;
  note: string | null;
  createdAt: number;
}

export interface PaginatedCreditLedgerResult {
  entries: CreditLedgerEntryDTO[];
  pagination: PaginationMeta;
}

export interface CreditsServiceOptions {
  db: Database;
  config?: AppConfig;
  eventBus: DomainEventBus;
  now?: () => number;
}

export interface SpendResult {
  spent: boolean;
  refilled: boolean;
  summary: CreditSummaryDTO;
}

export interface RefundResult {
  refunded: boolean;
  userId: number | null;
  summary: CreditSummaryDTO | null;
}

interface CreditLedgerWithActorRow extends CreditLedgerRow {
  actor_username: string | null;
}

export class CreditsService {
  private readonly db: Database;
  private readonly config?: AppConfig;
  private readonly eventBus: DomainEventBus;
  private readonly now: () => number;

  constructor(options: CreditsServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.eventBus = options.eventBus;
    this.now = options.now ?? (() => Date.now());
  }

  private redactNote(note: string | null | undefined): string | null {
    if (note === undefined || note === null) return null;
    const trimmed = note.trim();
    if (trimmed.length === 0) return null;
    return redactSecrets(trimmed, getKnownSecrets(this.db, this.config));
  }

  private buildAdminSummary(settings: RawSettings): CreditSummaryDTO {
    return {
      enabled: settings.creditsEnabled,
      unlimited: true,
      balance: null,
      dailyAllowance: null,
      dailyAllowanceOverride: null,
      defaultDailyCredits: settings.defaultDailyCredits,
      serverTimezone: settings.serverTimezone,
      lastRefillDay: null,
      nextRefillAt: null,
    };
  }

  private buildUserSummary(
    row: Pick<UserCreditsRow, 'balance' | 'daily_allowance_override' | 'last_refill_day'> | null,
    settings: RawSettings,
    now: number,
  ): CreditSummaryDTO {
    const dailyAllowanceOverride = row ? row.daily_allowance_override : null;
    const dailyAllowance = dailyAllowanceOverride ?? settings.defaultDailyCredits;
    const balance = row ? row.balance : dailyAllowance;

    return {
      enabled: settings.creditsEnabled,
      unlimited: false,
      balance,
      dailyAllowance,
      dailyAllowanceOverride,
      defaultDailyCredits: settings.defaultDailyCredits,
      serverTimezone: settings.serverTimezone,
      lastRefillDay: row ? row.last_refill_day : null,
      nextRefillAt: getNextLocalMidnightMs(now, settings.serverTimezone),
    };
  }

  private toLedgerDTO(row: CreditLedgerWithActorRow): CreditLedgerEntryDTO {
    return {
      id: row.id,
      userId: row.user_id,
      delta: row.delta,
      balanceAfter: row.balance_after,
      reason: row.reason,
      requestId: row.request_id,
      actorUserId: row.actor_user_id,
      actorUsername: row.actor_username,
      note: row.note,
      createdAt: row.created_at,
    };
  }

  private ensureFreshUserCreditsInTx(
    userId: number,
    now: number,
    settings: RawSettings,
  ): { row: UserCreditsRow; refilled: boolean } {
    const today = getLocalDayKey(now, settings.serverTimezone);
    const existing = this.db
      .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
      .get(userId);

    if (!existing) {
      const allowance = settings.defaultDailyCredits;
      this.db
        .query(
          `INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at)
           VALUES (?, ?, NULL, ?, ?)`,
        )
        .run(userId, allowance, today, now);

      if (allowance > 0) {
        this.db
          .query(
            `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
             VALUES (?, ?, ?, 'initial_grant', NULL, NULL, NULL, ?)`,
          )
          .run(userId, allowance, allowance, now);
      }

      return {
        row: {
          user_id: userId,
          balance: allowance,
          daily_allowance_override: null,
          last_refill_day: today,
          updated_at: now,
        },
        refilled: false,
      };
    }

    const allowance = existing.daily_allowance_override ?? settings.defaultDailyCredits;
    if (existing.last_refill_day === null || existing.last_refill_day < today) {
      const delta = Math.max(0, allowance - existing.balance);
      const nextBalance = existing.balance + delta;

      this.db
        .query(
          `UPDATE user_credits
           SET balance = ?, last_refill_day = ?, updated_at = ?
           WHERE user_id = ?`,
        )
        .run(nextBalance, today, now, userId);

      if (delta > 0) {
        this.db
          .query(
            `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
             VALUES (?, ?, ?, 'daily_refill', NULL, NULL, NULL, ?)`,
          )
          .run(userId, delta, nextBalance, now);
      }

      return {
        row: {
          ...existing,
          balance: nextBalance,
          last_refill_day: today,
          updated_at: now,
        },
        refilled: delta > 0,
      };
    }

    return { row: existing, refilled: false };
  }

  getUserCreditSummaryInTx(
    user: Pick<UserRow, 'id' | 'role'>,
    now: number = this.now(),
  ): { summary: CreditSummaryDTO; refilled: boolean } {
    const settings = getRawSettings(this.db);
    if (user.role === 'admin') {
      return { summary: this.buildAdminSummary(settings), refilled: false };
    }

    if (!settings.creditsEnabled) {
      const existing = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(user.id);
      return {
        summary: this.buildUserSummary(existing, settings, now),
        refilled: false,
      };
    }

    const { row, refilled } = this.ensureFreshUserCreditsInTx(user.id, now, settings);
    return {
      summary: this.buildUserSummary(row, settings, now),
      refilled,
    };
  }

  getUserCreditSummary(user: Pick<UserRow, 'id' | 'role'>): CreditSummaryDTO {
    const settings = getRawSettings(this.db);
    if (user.role === 'admin') {
      return this.buildAdminSummary(settings);
    }

    const now = this.now();
    if (!settings.creditsEnabled) {
      const existing = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(user.id);
      return this.buildUserSummary(existing, settings, now);
    }

    const outcome = withImmediateTx(this.db, () => {
      const currentSettings = getRawSettings(this.db);
      if (!currentSettings.creditsEnabled) {
        const existing = this.db
          .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
          .get(user.id);
        return {
          summary: this.buildUserSummary(existing, currentSettings, now),
          refilled: false,
        };
      }
      const { row, refilled } = this.ensureFreshUserCreditsInTx(user.id, now, currentSettings);
      return {
        summary: this.buildUserSummary(row, currentSettings, now),
        refilled,
      };
    });

    if (outcome.refilled) {
      this.eventBus.emit('credits.updated', {
        userId: user.id,
        creditSummary: outcome.summary,
      });
    }

    return outcome.summary;
  }

  getSummariesForUsers(
    users: readonly Pick<UserRow, 'id' | 'role'>[],
  ): Map<number, CreditSummaryDTO> {
    const result = new Map<number, CreditSummaryDTO>();
    if (users.length === 0) return result;

    const now = this.now();
    const refilledUsers: Array<{ userId: number; summary: CreditSummaryDTO }> = [];

    withImmediateTx(this.db, () => {
      const settings = getRawSettings(this.db);
      for (const user of users) {
        if (user.role === 'admin') {
          result.set(user.id, this.buildAdminSummary(settings));
          continue;
        }
        if (!settings.creditsEnabled) {
          const existing = this.db
            .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
            .get(user.id);
          result.set(user.id, this.buildUserSummary(existing, settings, now));
          continue;
        }
        const { row, refilled } = this.ensureFreshUserCreditsInTx(user.id, now, settings);
        const summary = this.buildUserSummary(row, settings, now);
        result.set(user.id, summary);
        if (refilled) {
          refilledUsers.push({ userId: user.id, summary });
        }
      }
    });

    for (const item of refilledUsers) {
      this.eventBus.emit('credits.updated', {
        userId: item.userId,
        creditSummary: item.summary,
      });
    }

    return result;
  }

  getUserCreditsById(
    userId: number,
    pagination: { page?: number; pageSize?: number; offset?: number } = {},
  ): {
    user: { id: number; username: string; role: UserRole };
    summary: CreditSummaryDTO;
    entries: CreditLedgerEntryDTO[];
    pagination: PaginationMeta;
  } {
    const userRow = this.db
      .query<Pick<UserRow, 'id' | 'username' | 'role'>, [number]>(
        'SELECT id, username, role FROM users WHERE id = ?',
      )
      .get(userId);
    if (!userRow) {
      throw new CreditError('NOT_FOUND', 'User not found', 404);
    }

    const summary = this.getUserCreditSummary(userRow);
    const ledger = this.listLedgerEntries(userRow.id, pagination);
    return {
      user: {
        id: userRow.id,
        username: userRow.username,
        role: userRow.role,
      },
      summary,
      entries: ledger.entries,
      pagination: ledger.pagination,
    };
  }

  assertSufficientCreditsInTx(
    user: Pick<UserRow, 'id' | 'role'>,
    now: number = this.now(),
  ): { checked: boolean; refilled: boolean; summary: CreditSummaryDTO } {
    const settings = getRawSettings(this.db);
    if (user.role === 'admin') {
      return { checked: false, refilled: false, summary: this.buildAdminSummary(settings) };
    }
    if (!settings.creditsEnabled) {
      const existing = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(user.id);
      return {
        checked: false,
        refilled: false,
        summary: this.buildUserSummary(existing, settings, now),
      };
    }

    const { row, refilled } = this.ensureFreshUserCreditsInTx(user.id, now, settings);
    const summary = this.buildUserSummary(row, settings, now);

    if (row.balance < 1) {
      throw new CreditError('INSUFFICIENT_CREDITS', 'Insufficient request credits', 409, {
        balance: row.balance,
        required: 1,
        dailyAllowance: summary.dailyAllowance,
        nextRefillAt: summary.nextRefillAt,
      });
    }

    return { checked: true, refilled, summary };
  }

  spendForRequestInTx(
    user: Pick<UserRow, 'id' | 'role'>,
    requestId: number,
    now: number = this.now(),
  ): SpendResult {
    const settings = getRawSettings(this.db);
    if (user.role === 'admin') {
      return { spent: false, refilled: false, summary: this.buildAdminSummary(settings) };
    }
    if (!settings.creditsEnabled) {
      const existing = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(user.id);
      return {
        spent: false,
        refilled: false,
        summary: this.buildUserSummary(existing, settings, now),
      };
    }

    const { row, refilled } = this.ensureFreshUserCreditsInTx(user.id, now, settings);
    const preSummary = this.buildUserSummary(row, settings, now);

    if (row.balance < 1) {
      throw new CreditError('INSUFFICIENT_CREDITS', 'Insufficient request credits', 409, {
        balance: row.balance,
        required: 1,
        dailyAllowance: preSummary.dailyAllowance,
        nextRefillAt: preSummary.nextRefillAt,
      });
    }

    const nextBalance = row.balance - 1;
    this.db
      .query('UPDATE user_credits SET balance = ?, updated_at = ? WHERE user_id = ?')
      .run(nextBalance, now, user.id);

    this.db
      .query(
        `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
         VALUES (?, -1, ?, 'request_spend', ?, ?, NULL, ?)`,
      )
      .run(user.id, nextBalance, requestId, user.id, now);

    const updatedRow: UserCreditsRow = {
      ...row,
      balance: nextBalance,
      updated_at: now,
    };

    return {
      spent: true,
      refilled,
      summary: this.buildUserSummary(updatedRow, settings, now),
    };
  }

  refundForRequestInTx(
    requestId: number,
    actorUserId: number | null,
    note: string | null = null,
    now: number = this.now(),
  ): RefundResult {
    const spendRow = this.db
      .query<{ id: number; user_id: number }, [number]>(
        `SELECT id, user_id
         FROM credit_ledger
         WHERE request_id = ? AND reason = 'request_spend'
         LIMIT 1`,
      )
      .get(requestId);
    if (!spendRow) {
      return { refunded: false, userId: null, summary: null };
    }

    const existingRefund = this.db
      .query<{ id: number }, [number]>(
        `SELECT id
         FROM credit_ledger
         WHERE request_id = ? AND reason = 'request_refund'
         LIMIT 1`,
      )
      .get(requestId);
    if (existingRefund) {
      return { refunded: false, userId: null, summary: null };
    }

    const userRow = this.db
      .query<Pick<UserRow, 'id' | 'role'>, [number]>(
        'SELECT id, role FROM users WHERE id = ?',
      )
      .get(spendRow.user_id);
    if (!userRow || userRow.role === 'admin') {
      return { refunded: false, userId: null, summary: null };
    }

    const settings = getRawSettings(this.db);
    let currentRow: UserCreditsRow;
    if (settings.creditsEnabled) {
      currentRow = this.ensureFreshUserCreditsInTx(userRow.id, now, settings).row;
    } else {
      const existingCredits = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(userRow.id);
      if (existingCredits) {
        currentRow = existingCredits;
      } else {
        this.db
          .query(
            `INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at)
             VALUES (?, 0, NULL, NULL, ?)`,
          )
          .run(userRow.id, now);
        currentRow = {
          user_id: userRow.id,
          balance: 0,
          daily_allowance_override: null,
          last_refill_day: null,
          updated_at: now,
        };
      }
    }

    const nextBalance = currentRow.balance + 1;
    const safeNote = this.redactNote(note);

    this.db
      .query('UPDATE user_credits SET balance = ?, updated_at = ? WHERE user_id = ?')
      .run(nextBalance, now, userRow.id);

    this.db
      .query(
        `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
         VALUES (?, 1, ?, 'request_refund', ?, ?, ?, ?)`,
      )
      .run(userRow.id, nextBalance, requestId, actorUserId, safeNote, now);

    const updatedRow: UserCreditsRow = {
      ...currentRow,
      balance: nextBalance,
      updated_at: now,
    };

    return {
      refunded: true,
      userId: userRow.id,
      summary: this.buildUserSummary(updatedRow, settings, now),
    };
  }

  adjustUserCredits(
    admin: Pick<UserRow, 'id' | 'role'>,
    targetUserId: number,
    input: { delta: number; note?: string | null },
  ): { creditSummary: CreditSummaryDTO; entry: CreditLedgerEntryDTO } {
    if (!Number.isInteger(input.delta) || input.delta === 0) {
      throw new CreditError('INVALID_DELTA', 'delta must be a non-zero integer', 400);
    }

    const now = this.now();
    const safeNote = this.redactNote(input.note);

    const outcome = withImmediateTx(this.db, () => {
      const target = this.db
        .query<Pick<UserRow, 'id' | 'username' | 'role'>, [number]>(
          'SELECT id, username, role FROM users WHERE id = ?',
        )
        .get(targetUserId);
      if (!target) {
        throw new CreditError('NOT_FOUND', 'User not found', 404);
      }
      if (target.role === 'admin') {
        throw new CreditError(
          'ADMIN_TARGET_UNSUPPORTED',
          'Cannot adjust credits for an admin user',
          400,
        );
      }

      const settings = getRawSettings(this.db);
      let currentRow: UserCreditsRow;
      if (settings.creditsEnabled) {
        currentRow = this.ensureFreshUserCreditsInTx(target.id, now, settings).row;
      } else {
        const existing = this.db
          .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
          .get(target.id);
        if (existing) {
          currentRow = existing;
        } else {
          currentRow = this.ensureFreshUserCreditsInTx(target.id, now, settings).row;
        }
      }

      const nextBalance = currentRow.balance + input.delta;
      if (nextBalance < 0) {
        throw new CreditError(
          'INSUFFICIENT_BALANCE',
          'Deduction would result in a negative credit balance',
          400,
          { balance: currentRow.balance },
        );
      }

      this.db
        .query('UPDATE user_credits SET balance = ?, updated_at = ? WHERE user_id = ?')
        .run(nextBalance, now, target.id);

      const inserted = this.db
        .query(
          `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
           VALUES (?, ?, ?, 'admin_adjust', NULL, ?, ?, ?)`,
        )
        .run(target.id, input.delta, nextBalance, admin.id, safeNote, now);

      const ledgerId = Number(inserted.lastInsertRowid);
      const ledgerRow = this.db
        .query<CreditLedgerWithActorRow, [number]>(
          `SELECT cl.*, u.username AS actor_username
           FROM credit_ledger cl
           LEFT JOIN users u ON u.id = cl.actor_user_id
           WHERE cl.id = ?`,
        )
        .get(ledgerId)!;

      const updatedRow: UserCreditsRow = {
        ...currentRow,
        balance: nextBalance,
        updated_at: now,
      };

      return {
        creditSummary: this.buildUserSummary(updatedRow, settings, now),
        entry: this.toLedgerDTO(ledgerRow),
      };
    });

    this.eventBus.emit('credits.updated', {
      userId: targetUserId,
      creditSummary: outcome.creditSummary,
    });

    return outcome;
  }

  setDailyAllowanceOverride(
    targetUserId: number,
    dailyAllowanceOverride: number | null,
  ): { creditSummary: CreditSummaryDTO } {
    if (
      dailyAllowanceOverride !== null &&
      (!Number.isInteger(dailyAllowanceOverride) ||
        dailyAllowanceOverride < 0 ||
        dailyAllowanceOverride > 1000)
    ) {
      throw new CreditError(
        'INVALID_OVERRIDE',
        'dailyAllowanceOverride must be null or an integer between 0 and 1000',
        400,
      );
    }

    const now = this.now();

    const outcome = withImmediateTx(this.db, () => {
      const target = this.db
        .query<Pick<UserRow, 'id' | 'username' | 'role'>, [number]>(
          'SELECT id, username, role FROM users WHERE id = ?',
        )
        .get(targetUserId);
      if (!target) {
        throw new CreditError('NOT_FOUND', 'User not found', 404);
      }
      if (target.role === 'admin') {
        throw new CreditError(
          'ADMIN_TARGET_UNSUPPORTED',
          'Cannot set daily allowance override for an admin user',
          400,
        );
      }

      const settings = getRawSettings(this.db);
      const existing = this.db
        .query<UserCreditsRow, [number]>('SELECT * FROM user_credits WHERE user_id = ?')
        .get(target.id);

      let updatedRow: UserCreditsRow;
      if (!existing) {
        const today = getLocalDayKey(now, settings.serverTimezone);
        const effectiveAllowance = dailyAllowanceOverride ?? settings.defaultDailyCredits;
        this.db
          .query(
            `INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(target.id, effectiveAllowance, dailyAllowanceOverride, today, now);

        if (effectiveAllowance > 0) {
          this.db
            .query(
              `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, note, created_at)
               VALUES (?, ?, ?, 'initial_grant', NULL, NULL, NULL, ?)`,
            )
            .run(target.id, effectiveAllowance, effectiveAllowance, now);
        }

        updatedRow = {
          user_id: target.id,
          balance: effectiveAllowance,
          daily_allowance_override: dailyAllowanceOverride,
          last_refill_day: today,
          updated_at: now,
        };
      } else {
        const baseRow = settings.creditsEnabled
          ? this.ensureFreshUserCreditsInTx(target.id, now, settings).row
          : existing;

        this.db
          .query(
            `UPDATE user_credits
             SET daily_allowance_override = ?, updated_at = ?
             WHERE user_id = ?`,
          )
          .run(dailyAllowanceOverride, now, target.id);

        updatedRow = {
          ...baseRow,
          daily_allowance_override: dailyAllowanceOverride,
          updated_at: now,
        };
      }

      return {
        creditSummary: this.buildUserSummary(updatedRow, settings, now),
      };
    });

    this.eventBus.emit('credits.updated', {
      userId: targetUserId,
      creditSummary: outcome.creditSummary,
    });

    return outcome;
  }

  listLedgerEntries(
    userId: number,
    options?: { page?: number; pageSize?: number; offset?: number },
  ): PaginatedCreditLedgerResult {
    const pageSize = Math.max(
      1,
      Math.min(MAX_LEGACY_LIMIT, Math.floor(options?.pageSize ?? DEFAULT_PAGE_SIZE)),
    );
    const page = Math.max(1, Math.floor(options?.page ?? 1));
    const offset =
      options?.offset !== undefined
        ? Math.max(0, Math.floor(options.offset))
        : (page - 1) * pageSize;

    const countRow = this.db
      .query<{ count: number }, [number]>(
        'SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id = ?',
      )
      .get(userId);
    const total = Number(countRow?.count ?? 0);

    const rows = this.db
      .query<CreditLedgerWithActorRow, [number, number, number]>(
        `SELECT cl.*, u.username AS actor_username
         FROM credit_ledger cl
         LEFT JOIN users u ON u.id = cl.actor_user_id
         WHERE cl.user_id = ?
         ORDER BY cl.created_at DESC, cl.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(userId, pageSize, offset);

    return {
      entries: rows.map((row) => this.toLedgerDTO(row)),
      pagination: buildPaginationMeta(page, pageSize, total),
    };
  }
}
