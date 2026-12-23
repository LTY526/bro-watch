import type { Database } from 'bun:sqlite';
import { withImmediateTx, type EventJobRow, type EventJobStatus } from '../db';
import { sanitizeErrorMessage } from '../security/redact';

export const VALID_OUTBOX_STATUSES: readonly EventJobStatus[] = [
  'pending',
  'running',
  'completed',
  'failed',
  'dead',
];

export interface EnqueueOutboxJobInput {
  eventType: string;
  dedupeKey?: string | null;
  payload: unknown;
  maxAttempts?: number;
  delayMs?: number;
  now?: number;
}

export interface OutboxJobDTO {
  id: number;
  eventType: string;
  dedupeKey: string | null;
  payload: unknown;
  status: EventJobStatus;
  attempts: number;
  maxAttempts: number;
  nextRunAt: number;
  lockedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OutboxJobHandler = (job: EventJobRow, payload: unknown) => Promise<void> | void;

export interface OutboxWorkerOptions {
  db: Database;
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  staleLeaseMs?: number;
  getSecrets?: () => Iterable<string | null | undefined>;
  now?: () => number;
}

export function toOutboxJobDTO(row: EventJobRow): OutboxJobDTO {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = row.payload_json;
  }

  return {
    id: row.id,
    eventType: row.event_type,
    dedupeKey: row.dedupe_key,
    payload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextRunAt: row.next_run_at,
    lockedAt: row.locked_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function enqueueOutboxJob(db: Database, input: EnqueueOutboxJobInput): EventJobRow {
  const now = input.now ?? Date.now();
  const delayMs = Math.max(0, input.delayMs ?? 0);
  const nextRunAt = now + delayMs;
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 5));
  const payloadJson = JSON.stringify(input.payload ?? {});
  const dedupeKey =
    input.dedupeKey && input.dedupeKey.trim().length > 0 ? input.dedupeKey.trim() : null;

  if (dedupeKey !== null) {
    const existing = db
      .query<EventJobRow, [string]>(
        "SELECT * FROM event_jobs WHERE dedupe_key = ? AND status = 'pending' LIMIT 1",
      )
      .get(dedupeKey);

    if (existing) {
      db.query(
        `UPDATE event_jobs
         SET event_type = ?, payload_json = ?, max_attempts = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(input.eventType, payloadJson, maxAttempts, nextRunAt, now, existing.id);

      return db
        .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
        .get(existing.id)!;
    }
  }

  const result = db
    .query(
      `INSERT INTO event_jobs
       (event_type, dedupe_key, payload_json, status, attempts, max_attempts, next_run_at, locked_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, NULL, NULL, ?, ?)`,
    )
    .run(input.eventType, dedupeKey, payloadJson, maxAttempts, nextRunAt, now, now);

  const id = Number(result.lastInsertRowid);
  return db.query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?').get(id)!;
}

export function listOutboxJobs(
  db: Database,
  statuses: readonly EventJobStatus[] = ['pending', 'failed', 'dead'],
  limit = 100,
): OutboxJobDTO[] {
  if (statuses.length === 0) {
    return [];
  }
  const placeholders = statuses.map(() => '?').join(', ');
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const rows = db
    .query<EventJobRow, [...EventJobStatus[], number]>(
      `SELECT * FROM event_jobs
       WHERE status IN (${placeholders})
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(...statuses, safeLimit);

  return rows.map(toOutboxJobDTO);
}

export type RetryOutboxJobResult =
  | { kind: 'ok'; job: OutboxJobDTO }
  | { kind: 'not_found' }
  | { kind: 'invalid_state'; status: EventJobStatus }
  | { kind: 'duplicate_pending'; pendingJobId: number };

export function retryOutboxJob(
  db: Database,
  jobId: number,
  now: number = Date.now(),
): RetryOutboxJobResult {
  return withImmediateTx(db, () => {
    const existing = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(jobId);

    if (!existing) {
      return { kind: 'not_found' as const };
    }

    if (existing.status !== 'failed' && existing.status !== 'dead') {
      return { kind: 'invalid_state' as const, status: existing.status };
    }

    if (existing.dedupe_key !== null) {
      const pending = db
        .query<{ id: number }, [string, number]>(
          "SELECT id FROM event_jobs WHERE dedupe_key = ? AND status = 'pending' AND id != ? LIMIT 1",
        )
        .get(existing.dedupe_key, jobId);

      if (pending) {
        return { kind: 'duplicate_pending' as const, pendingJobId: pending.id };
      }
    }

    db.query(
      `UPDATE event_jobs
       SET status = 'pending', attempts = 0, next_run_at = ?, locked_at = NULL, last_error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(now, now, jobId);

    const updated = db
      .query<EventJobRow, [number]>('SELECT * FROM event_jobs WHERE id = ?')
      .get(jobId)!;

    return { kind: 'ok' as const, job: toOutboxJobDTO(updated) };
  });
}

export class OutboxWorker {
  private readonly db: Database;
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly staleLeaseMs: number;
  private readonly getSecrets?: () => Iterable<string | null | undefined>;
  private readonly now: () => number;
  private readonly handlers = new Map<string, OutboxJobHandler>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: OutboxWorkerOptions) {
    this.db = options.db;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.baseBackoffMs = options.baseBackoffMs ?? 5000;
    this.maxBackoffMs = options.maxBackoffMs ?? 300_000;
    this.staleLeaseMs = options.staleLeaseMs ?? 60_000;
    this.getSecrets = options.getSecrets;
    this.now = options.now ?? (() => Date.now());
  }

  registerHandler(eventType: string, handler: OutboxJobHandler): void {
    this.handlers.set(eventType, handler);
  }

  recoverStaleJobs(staleThresholdMs: number = this.staleLeaseMs): number {
    const current = this.now();
    return withImmediateTx(this.db, () => {
      const staleRows =
        staleThresholdMs <= 0
          ? this.db
              .query<EventJobRow, []>(
                "SELECT * FROM event_jobs WHERE status = 'running' ORDER BY id ASC",
              )
              .all()
          : this.db
              .query<EventJobRow, [number]>(
                `SELECT * FROM event_jobs
                 WHERE status = 'running' AND (locked_at IS NULL OR locked_at <= ?)
                 ORDER BY id ASC`,
              )
              .all(current - staleThresholdMs);

      let recovered = 0;
      for (const row of staleRows) {
        if (row.dedupe_key !== null) {
          const existingPending = this.db
            .query<{ id: number; max_attempts: number; next_run_at: number }, [string, number]>(
              `SELECT id, max_attempts, next_run_at
               FROM event_jobs
               WHERE dedupe_key = ? AND status = 'pending' AND id != ?
               LIMIT 1`,
            )
            .get(row.dedupe_key, row.id);

          if (existingPending) {
            this.db
              .query(
                `UPDATE event_jobs
                 SET max_attempts = ?, next_run_at = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(
                Math.max(existingPending.max_attempts, row.max_attempts),
                Math.min(existingPending.next_run_at, current),
                current,
                existingPending.id,
              );
            this.db.query('DELETE FROM event_jobs WHERE id = ?').run(row.id);
            recovered += 1;
            continue;
          }
        }

        this.db
          .query(
            `UPDATE event_jobs
             SET status = 'pending', locked_at = NULL, next_run_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(current, current, row.id);
        recovered += 1;
      }

      return recovered;
    });
  }

  async processNext(): Promise<boolean> {
    const claimed = this.claimNextJob();
    if (!claimed) {
      return false;
    }

    const handler = this.handlers.get(claimed.event_type);
    try {
      if (!handler) {
        throw new Error(`No outbox handler registered for event type "${claimed.event_type}"`);
      }

      const payload = JSON.parse(claimed.payload_json);
      await handler(claimed, payload);

      const completedAt = this.now();
      this.db
        .query(
          `UPDATE event_jobs
           SET status = 'completed', locked_at = NULL, last_error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(completedAt, claimed.id);
    } catch (err) {
      const failedAt = this.now();
      const safeError = sanitizeErrorMessage(err, this.getSecrets?.());
      const isDead = claimed.attempts >= claimed.max_attempts;

      if (isDead) {
        this.db
          .query(
            `UPDATE event_jobs
             SET status = 'dead', locked_at = NULL, last_error = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(safeError, failedAt, claimed.id);
      } else {
        const exponent = Math.max(0, claimed.attempts - 1);
        const backoffMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, exponent));
        const nextRunAt = failedAt + backoffMs;
        this.db
          .query(
            `UPDATE event_jobs
             SET status = 'failed', locked_at = NULL, next_run_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nextRunAt, safeError, failedAt, claimed.id);
      }
    }

    return true;
  }

  async drain(limit = 100): Promise<number> {
    let processed = 0;
    while (processed < limit) {
      const didProcess = await this.processNext();
      if (!didProcess) break;
      processed += 1;
    }
    return processed;
  }

  start(): void {
    if (this.timer) return;
    this.recoverStaleJobs(0);
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = true;
      void this.tick().finally(() => {
        this.ticking = false;
      });
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    try {
      this.recoverStaleJobs(this.staleLeaseMs);
      await this.drain(25);
    } catch (err) {
      const safe = sanitizeErrorMessage(err, this.getSecrets?.());
      console.error(`[outbox] Poll error: ${safe}`);
    }
  }

  private claimNextJob(): EventJobRow | null {
    const current = this.now();
    return withImmediateTx(this.db, () => {
      const candidate = this.db
        .query<EventJobRow, [number]>(
          `SELECT * FROM event_jobs
           WHERE status IN ('pending', 'failed') AND next_run_at <= ?
           ORDER BY next_run_at ASC, id ASC
           LIMIT 1`,
        )
        .get(current);

      if (!candidate) {
        return null;
      }

      const nextAttempts = candidate.attempts + 1;
      this.db
        .query(
          `UPDATE event_jobs
           SET status = 'running', locked_at = ?, attempts = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(current, nextAttempts, current, candidate.id);

      return {
        ...candidate,
        status: 'running',
        locked_at: current,
        attempts: nextAttempts,
        updated_at: current,
      };
    });
  }
}
