import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  USERNAME_PATTERN,
  createRequireAdmin,
  createRequireAuth,
  hashPassword,
  revokeUserSessions,
  toPublicUser,
  type AuthVariables,
} from '../auth';
import { withImmediateTx, type UserRow } from '../db';
import type { DomainEventBus } from '../events/bus';
import { CreditError, CreditsService } from '../services/credits';
import { parsePaginationQuery } from './pagination';

export interface UsersRouterDeps {
  db: Database;
  eventBus: DomainEventBus;
  creditsService?: CreditsService;
}

export interface UserEmailDTO {
  id: number;
  email: string;
  label: string | null;
  isDefault: boolean;
  receiveAdminAlerts: boolean;
  createdAt: number;
}

interface UserEmailRow {
  id: number;
  user_id: number;
  target: string;
  label: string | null;
  is_default: number;
  receive_admin_alerts: number;
  created_at: number;
}

function toUserEmailDTO(row: UserEmailRow): UserEmailDTO {
  return {
    id: row.id,
    email: row.target,
    label: row.label,
    isDefault: row.is_default === 1,
    receiveAdminAlerts: row.receive_admin_alerts === 1,
    createdAt: row.created_at,
  };
}

function loadUserEmailsMap(db: Database): Map<number, UserEmailDTO[]> {
  const rows = db
    .query<UserEmailRow, []>(
      `SELECT id, user_id, target, label, is_default, receive_admin_alerts, created_at
       FROM user_notification_targets
       WHERE channel = 'email'
       ORDER BY user_id ASC, is_default DESC, created_at ASC, id ASC`,
    )
    .all();

  const byUser = new Map<number, UserEmailDTO[]>();
  for (const row of rows) {
    const existing = byUser.get(row.user_id);
    const dto = toUserEmailDTO(row);
    if (existing) {
      existing.push(dto);
    } else {
      byUser.set(row.user_id, [dto]);
    }
  }
  return byUser;
}

function loadUserEmailsForUser(db: Database, userId: number): UserEmailDTO[] {
  const rows = db
    .query<UserEmailRow, [number]>(
      `SELECT id, user_id, target, label, is_default, receive_admin_alerts, created_at
       FROM user_notification_targets
       WHERE user_id = ? AND channel = 'email'
       ORDER BY is_default DESC, created_at ASC, id ASC`,
    )
    .all(userId);
  return rows.map(toUserEmailDTO);
}

const createUserSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(
      USERNAME_PATTERN,
      'Username must be 2-64 characters using letters, numbers, dots, hyphens, or underscores',
    ),
  password: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    .max(MAX_PASSWORD_LENGTH, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`),
  role: z.enum(['admin', 'user']).default('user'),
});

const updateUserSchema = z
  .object({
    role: z.enum(['admin', 'user']).optional(),
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
      .max(MAX_PASSWORD_LENGTH, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`)
      .optional(),
  })
  .refine((data) => data.role !== undefined || data.password !== undefined, {
    message: 'Provide at least one field to update (role or password)',
  });

const adjustCreditsSchema = z
  .object({
    delta: z
      .number()
      .int('delta must be an integer')
      .min(-100000, 'delta must be between -100000 and 100000')
      .max(100000, 'delta must be between -100000 and 100000')
      .refine((v) => v !== 0, 'delta must be non-zero'),
    note: z.string().max(500).nullable().optional(),
  })
  .strict();

const updateUserCreditsSchema = z
  .object({
    dailyAllowanceOverride: z.number().int().min(0).max(1000).nullable(),
  })
  .strict();

function mapCreditError(
  err: unknown,
): { status: 400 | 404 | 409; body: Record<string, unknown> } | null {
  if (err instanceof CreditError) {
    return {
      status: err.statusCode,
      body: {
        error: err.message,
        code: err.code,
        ...(err.details ?? {}),
      },
    };
  }
  return null;
}

function parseUserId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function createUsersRouter(deps: UsersRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db, eventBus } = deps;
  const creditsService = deps.creditsService ?? new CreditsService({ db, eventBus });
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/', (c) => {
    const rows = db
      .query<UserRow, []>(
        'SELECT id, username, password_hash, role, created_at, updated_at FROM users ORDER BY id ASC',
      )
      .all();
    const summaries = creditsService.getSummariesForUsers(rows);
    const emailsByUser = loadUserEmailsMap(db);
    return c.json(
      {
        users: rows.map((row) => ({
          ...toPublicUser(row),
          credits: summaries.get(row.id)!,
          emails: emailsByUser.get(row.id) ?? [],
        })),
      },
      200,
    );
  });

  router.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = createUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid user payload' },
        400,
      );
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const now = Date.now();

    try {
      const created = withImmediateTx(db, () => {
        const result = db
          .query(
            'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(parsed.data.username, passwordHash, parsed.data.role, now, now);

        const id = Number(result.lastInsertRowid);
        return db
          .query<UserRow, [number]>(
            'SELECT id, username, password_hash, role, created_at, updated_at FROM users WHERE id = ?',
          )
          .get(id)!;
      });

      return c.json(
        {
          user: {
            ...toPublicUser(created),
            credits: creditsService.getUserCreditSummary(created),
            emails: [],
          },
        },
        201,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('UNIQUE constraint failed')) {
        return c.json({ error: 'Username already exists' }, 409);
      }
      throw err;
    }
  });

  router.patch('/:id', async (c) => {
    const targetId = parseUserId(c.req.param('id'));
    if (targetId === null) {
      return c.json({ error: 'Invalid user ID' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = updateUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid update payload' },
        400,
      );
    }

    const nextPasswordHash =
      parsed.data.password !== undefined ? await hashPassword(parsed.data.password) : undefined;
    const now = Date.now();

    const outcome = withImmediateTx(db, () => {
      const target = db
        .query<UserRow, [number]>(
          'SELECT id, username, password_hash, role, created_at, updated_at FROM users WHERE id = ?',
        )
        .get(targetId);

      if (!target) {
        return { kind: 'not_found' as const };
      }

      const nextRole = parsed.data.role ?? target.role;
      const roleChanged = nextRole !== target.role;
      const passwordChanged = nextPasswordHash !== undefined;

      if (target.role === 'admin' && nextRole !== 'admin') {
        const adminCount = db
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")
          .get();
        if ((adminCount?.count ?? 0) <= 1) {
          return { kind: 'last_admin' as const };
        }
      }

      db.query(
        'UPDATE users SET role = ?, password_hash = ?, updated_at = ? WHERE id = ?',
      ).run(nextRole, nextPasswordHash ?? target.password_hash, now, targetId);

      const shouldRevoke = roleChanged || passwordChanged;
      if (shouldRevoke) {
        revokeUserSessions(db, targetId);
      }

      const updated = db
        .query<UserRow, [number]>(
          'SELECT id, username, password_hash, role, created_at, updated_at FROM users WHERE id = ?',
        )
        .get(targetId)!;

      return {
        kind: 'ok' as const,
        user: updated,
        revoked: shouldRevoke,
        revokeReason:
          passwordChanged && roleChanged
            ? 'password_and_role_changed'
            : passwordChanged
              ? 'password_changed'
              : 'role_changed',
      };
    });

    if (outcome.kind === 'not_found') {
      return c.json({ error: 'User not found' }, 404);
    }
    if (outcome.kind === 'last_admin') {
      return c.json({ error: 'Cannot demote the sole remaining admin' }, 409);
    }

    if (outcome.revoked) {
      eventBus.emit('user.sessions_revoked', {
        userId: targetId,
        reason: outcome.revokeReason,
      });
    }

    return c.json(
      {
        user: {
          ...toPublicUser(outcome.user),
          credits: creditsService.getUserCreditSummary(outcome.user),
          emails: loadUserEmailsForUser(db, outcome.user.id),
        },
      },
      200,
    );
  });

  router.get('/:id/credits', (c) => {
    const targetId = parseUserId(c.req.param('id'));
    if (targetId === null) {
      return c.json({ error: 'Invalid user ID' }, 400);
    }

    const parsedPagination = parsePaginationQuery((name) => c.req.query(name));
    if (!parsedPagination.ok) {
      return c.json({ error: parsedPagination.error }, 400);
    }

    try {
      const result = creditsService.getUserCreditsById(targetId, parsedPagination.value);
      return c.json(
        {
          ...result.summary,
          user: result.user,
          entries: result.entries,
          pagination: result.pagination,
        },
        200,
      );
    } catch (err) {
      const mapped = mapCreditError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.post('/:id/credits/adjust', async (c) => {
    const targetId = parseUserId(c.req.param('id'));
    if (targetId === null) {
      return c.json({ error: 'Invalid user ID' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = adjustCreditsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid credit adjustment payload' },
        400,
      );
    }

    try {
      const result = creditsService.adjustUserCredits(c.get('user'), targetId, parsed.data);
      return c.json(result, 200);
    } catch (err) {
      const mapped = mapCreditError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.patch('/:id/credits', async (c) => {
    const targetId = parseUserId(c.req.param('id'));
    if (targetId === null) {
      return c.json({ error: 'Invalid user ID' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = updateUserCreditsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid credit settings payload' },
        400,
      );
    }

    try {
      const result = creditsService.setDailyAllowanceOverride(
        targetId,
        parsed.data.dailyAllowanceOverride,
      );
      return c.json(result, 200);
    } catch (err) {
      const mapped = mapCreditError(err);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw err;
    }
  });

  router.delete('/:id', (c) => {
    const targetId = parseUserId(c.req.param('id'));
    if (targetId === null) {
      return c.json({ error: 'Invalid user ID' }, 400);
    }

    const currentUser = c.get('user');
    if (targetId === currentUser.id) {
      return c.json({ error: 'Cannot delete your own account' }, 400);
    }

    const outcome = withImmediateTx(db, () => {
      const target = db
        .query<UserRow, [number]>(
          'SELECT id, username, password_hash, role, created_at, updated_at FROM users WHERE id = ?',
        )
        .get(targetId);

      if (!target) {
        return { kind: 'not_found' as const };
      }

      if (target.role === 'admin') {
        const adminCount = db
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'")
          .get();
        if ((adminCount?.count ?? 0) <= 1) {
          return { kind: 'last_admin' as const };
        }
      }

      revokeUserSessions(db, targetId);
      db.query('DELETE FROM users WHERE id = ?').run(targetId);
      return { kind: 'ok' as const };
    });

    if (outcome.kind === 'not_found') {
      return c.json({ error: 'User not found' }, 404);
    }
    if (outcome.kind === 'last_admin') {
      return c.json({ error: 'Cannot delete the sole remaining admin' }, 409);
    }

    eventBus.emit('user.sessions_revoked', {
      userId: targetId,
      reason: 'user_deleted',
    });

    return c.json({ ok: true }, 200);
  });

  return router;
}
