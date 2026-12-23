import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AuthRateLimiter,
  DEFAULT_SESSION_TTL_MS,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SESSION_COOKIE_NAME,
  USERNAME_PATTERN,
  buildClearSessionCookie,
  buildSessionCookie,
  createRequireAuth,
  createSession,
  deleteSessionByToken,
  extractClientIp,
  getSessionUser,
  hashPassword,
  isRequestSecure,
  parseCookie,
  verifyPasswordConstantTime,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import { withImmediateTx, type UserRow } from '../db';
import type { DomainEventBus } from '../events/bus';

export interface AuthRouterDeps {
  db: Database;
  config: AppConfig;
  rateLimiter: AuthRateLimiter;
  eventBus?: DomainEventBus;
  sessionTtlMs?: number;
}

const setupSchema = z.object({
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
});

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required').max(MAX_PASSWORD_LENGTH),
});

export function createAuthRouter(deps: AuthRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db, config, rateLimiter, eventBus } = deps;
  const sessionTtlMs = deps.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const sessionMaxAgeSec = Math.floor(sessionTtlMs / 1000);
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);

  router.get('/status', (c) => {
    const row = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
    return c.json({ needsSetup: (row?.count ?? 0) === 0 }, 200);
  });

  router.post('/setup', async (c) => {
    const ipKey = `setup:${extractClientIp(c, config.trustProxy)}`;
    const rateCheck = rateLimiter.consume(ipKey);
    if (!rateCheck.allowed) {
      c.header('Retry-After', String(rateCheck.retryAfterSeconds));
      return c.json({ error: 'Too many requests. Please try again later.' }, 429);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = setupSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid setup payload' },
        400,
      );
    }

    const existingBeforeHash = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users')
      .get();
    if ((existingBeforeHash?.count ?? 0) > 0) {
      return c.json({ error: 'Setup has already been completed' }, 409);
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const now = Date.now();

    const outcome = withImmediateTx(db, () => {
      const existingInTx = db
        .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users')
        .get();
      if ((existingInTx?.count ?? 0) > 0) {
        return { alreadyInitialized: true as const };
      }

      const insertResult = db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(parsed.data.username, passwordHash, 'admin', now, now);

      const userId = Number(insertResult.lastInsertRowid);
      const session = createSession(db, userId, sessionTtlMs, now);

      return {
        alreadyInitialized: false as const,
        user: {
          id: userId,
          username: parsed.data.username,
          role: 'admin' as const,
        },
        session,
      };
    });

    if (outcome.alreadyInitialized) {
      return c.json({ error: 'Setup has already been completed' }, 409);
    }

    const secure = isRequestSecure(c, config);
    c.header('Set-Cookie', buildSessionCookie(outcome.session.token, sessionMaxAgeSec, secure));
    return c.json({ user: outcome.user }, 201);
  });

  router.post('/login', async (c) => {
    const clientIp = extractClientIp(c, config.trustProxy);
    const ipKey = `login:ip:${clientIp}`;
    const ipCheck = rateLimiter.consume(ipKey);
    if (!ipCheck.allowed) {
      c.header('Retry-After', String(ipCheck.retryAfterSeconds));
      return c.json({ error: 'Too many requests. Please try again later.' }, 429);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid username or password' }, 401);
    }

    const userKey = `login:user:${parsed.data.username.toLowerCase()}`;
    const userCheck = rateLimiter.consume(userKey);
    if (!userCheck.allowed) {
      c.header('Retry-After', String(userCheck.retryAfterSeconds));
      return c.json({ error: 'Too many requests. Please try again later.' }, 429);
    }

    const userRow = db
      .query<UserRow, [string]>(
        'SELECT id, username, password_hash, role, created_at, updated_at FROM users WHERE username = ? COLLATE NOCASE',
      )
      .get(parsed.data.username);

    const passwordValid = await verifyPasswordConstantTime(
      parsed.data.password,
      userRow?.password_hash,
    );

    if (!userRow || !passwordValid) {
      return c.json({ error: 'Invalid username or password' }, 401);
    }

    rateLimiter.refundOne(ipKey);
    rateLimiter.reset(userKey);
    const session = createSession(db, userRow.id, sessionTtlMs);
    const secure = isRequestSecure(c, config);
    c.header('Set-Cookie', buildSessionCookie(session.token, sessionMaxAgeSec, secure));

    return c.json(
      {
        user: {
          id: userRow.id,
          username: userRow.username,
          role: userRow.role,
        },
      },
      200,
    );
  });

  router.post('/logout', (c) => {
    const token = parseCookie(c.req.header('cookie'), SESSION_COOKIE_NAME);
    const session = getSessionUser(db, token);
    deleteSessionByToken(db, token);
    if (session && eventBus) {
      eventBus.emit('user.sessions_revoked', {
        userId: session.user.id,
        sessionId: session.sessionId,
        reason: 'logout',
      });
    }
    const secure = isRequestSecure(c, config);
    c.header('Set-Cookie', buildClearSessionCookie(secure));
    return c.json({ ok: true }, 200);
  });

  router.get('/me', requireAuth, (c) => {
    const user = c.get('user');
    return c.json({ user }, 200);
  });

  return router;
}
