import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AuthRateLimiter,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  MOBILE_SESSION_TTL_MS,
  USERNAME_PATTERN,
  WEB_SESSION_TTL_MS,
  buildClearSessionCookie,
  buildSessionCookie,
  createRequireAuth,
  createSession,
  deleteSessionByToken,
  extractClientIp,
  extractSessionToken,
  getSessionUser,
  hashPassword,
  isRequestSecure,
  verifyPasswordConstantTime,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import { withImmediateTx, type SessionClientType, type UserRow } from '../db';
import type { DomainEventBus } from '../events/bus';
import { getRawSettings } from './settings';

export interface AuthRouterDeps {
  db: Database;
  config: AppConfig;
  rateLimiter: AuthRateLimiter;
  eventBus?: DomainEventBus;
  sessionTtlMs?: number;
}

const clientTypeSchema = z.enum(['web', 'mobile'], {
  errorMap: () => ({ message: 'clientType must be "web" or "mobile"' }),
});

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
  clientType: clientTypeSchema.optional().default('web'),
});

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required').max(MAX_PASSWORD_LENGTH),
  clientType: clientTypeSchema.optional().default('web'),
});

export function createAuthRouter(deps: AuthRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db, config, rateLimiter, eventBus } = deps;
  const resolveSessionTtlMs = (clientType: SessionClientType): number =>
    deps.sessionTtlMs ??
    (clientType === 'mobile' ? MOBILE_SESSION_TTL_MS : WEB_SESSION_TTL_MS);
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
      const clientType = parsed.data.clientType;
      const ttlMs = resolveSessionTtlMs(clientType);
      const session = createSession(db, userId, ttlMs, now, clientType);

      return {
        alreadyInitialized: false as const,
        user: {
          id: userId,
          username: parsed.data.username,
          role: 'admin' as const,
        },
        session,
        clientType,
        ttlMs,
      };
    });

    if (outcome.alreadyInitialized) {
      return c.json({ error: 'Setup has already been completed' }, 409);
    }

    const emailEnabled = getRawSettings(db).emailEnabled;

    if (outcome.clientType === 'mobile') {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          user: outcome.user,
          emailEnabled,
          token: outcome.session.token,
          expiresAt: outcome.session.expiresAt,
        },
        201,
      );
    }

    const secure = isRequestSecure(c, config);
    const maxAgeSec = Math.floor(outcome.ttlMs / 1000);
    c.header('Set-Cookie', buildSessionCookie(outcome.session.token, maxAgeSec, secure));
    return c.json({ user: outcome.user, emailEnabled }, 201);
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

    if (
      body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      'clientType' in body &&
      (body as { clientType?: unknown }).clientType !== undefined
    ) {
      const clientTypeParsed = clientTypeSchema.safeParse(
        (body as { clientType?: unknown }).clientType,
      );
      if (!clientTypeParsed.success) {
        return c.json({ error: 'clientType must be "web" or "mobile"' }, 400);
      }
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
    const clientType = parsed.data.clientType;
    const ttlMs = resolveSessionTtlMs(clientType);
    const session = createSession(db, userRow.id, ttlMs, Date.now(), clientType);
    const publicUser = {
      id: userRow.id,
      username: userRow.username,
      role: userRow.role,
    };

    const emailEnabled = getRawSettings(db).emailEnabled;

    if (clientType === 'mobile') {
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          user: publicUser,
          emailEnabled,
          token: session.token,
          expiresAt: session.expiresAt,
        },
        200,
      );
    }

    const secure = isRequestSecure(c, config);
    const maxAgeSec = Math.floor(ttlMs / 1000);
    c.header('Set-Cookie', buildSessionCookie(session.token, maxAgeSec, secure));

    return c.json({ user: publicUser, emailEnabled }, 200);
  });

  router.post('/logout', (c) => {
    const extracted = extractSessionToken(c);
    const token = extracted?.token ?? null;
    const session = getSessionUser(db, token, Date.now(), { slide: false });
    deleteSessionByToken(db, token);
    if (session && eventBus) {
      eventBus.emit('user.sessions_revoked', {
        userId: session.user.id,
        sessionId: session.sessionId,
        reason: 'logout',
      });
    }
    if (extracted?.transport !== 'bearer') {
      const secure = isRequestSecure(c, config);
      c.header('Set-Cookie', buildClearSessionCookie(secure));
    }
    return c.json({ ok: true }, 200);
  });

  router.get('/me', requireAuth, (c) => {
    const user = c.get('user');
    return c.json({ user, emailEnabled: getRawSettings(db).emailEnabled }, 200);
  });

  return router;
}
