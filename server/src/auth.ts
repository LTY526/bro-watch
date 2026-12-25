import type { Database } from 'bun:sqlite';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppConfig } from './config';
import { withImmediateTx, type SessionClientType, type UserRole, type UserRow } from './db';
import type { DomainEventBus } from './events/bus';

export const SESSION_COOKIE_NAME = 'bw_session';
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MOBILE_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_TTL_MS = WEB_SESSION_TTL_MS;
export const SLIDING_RENEWAL_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;
export const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;

export type SessionTransport = 'cookie' | 'bearer';

export interface ExtractedSessionToken {
  token: string;
  transport: SessionTransport;
}

export interface SessionSlideCookie {
  token: string;
  maxAgeSeconds: number;
}

export interface AuthUser {
  id: number;
  username: string;
  role: UserRole;
}

export interface AuthVariables {
  user: AuthUser;
  sessionId: number;
  sessionSlideCookie?: SessionSlideCookie;
}

export interface SessionRecord {
  sessionId: number;
  token: string;
  expiresAt: number;
  clientType: SessionClientType;
}

export interface GetSessionUserOptions {
  slide?: boolean;
  ttlMs?: number;
  thresholdMs?: number;
}

export interface SessionUserResult {
  user: AuthUser;
  sessionId: number;
  clientType: SessionClientType;
  expiresAt: number;
  slid: boolean;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export interface AuthRateLimiterOptions {
  maxAttempts?: number;
  windowMs?: number;
  now?: () => number;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const DUMMY_ARGON2_HASH = Bun.password.hashSync('bro-watch-timing-baseline', {
  algorithm: 'argon2id',
});

export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  return Bun.password.hash(password, { algorithm: 'argon2id' });
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  if (!password || !passwordHash) {
    return false;
  }
  try {
    return await Bun.password.verify(password, passwordHash);
  } catch {
    return false;
  }
}

export async function verifyPasswordConstantTime(
  password: string,
  passwordHash: string | null | undefined,
): Promise<boolean> {
  if (!passwordHash) {
    await verifyPassword(password || 'dummy', DUMMY_ARGON2_HASH);
    return false;
  }
  return verifyPassword(password, passwordHash);
}

export function generateSessionToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

export function createSession(
  db: Database,
  userId: number,
  ttlMs?: number,
  now: number = Date.now(),
  clientType: SessionClientType = 'web',
): SessionRecord {
  const resolvedTtlMs =
    ttlMs ?? (clientType === 'mobile' ? MOBILE_SESSION_TTL_MS : WEB_SESSION_TTL_MS);
  const token = generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = now + resolvedTtlMs;

  const result = db
    .query(
      'INSERT INTO sessions (user_id, token_hash, client_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(userId, tokenHash, clientType, expiresAt, now);

  return {
    sessionId: Number(result.lastInsertRowid),
    token,
    expiresAt,
    clientType,
  };
}

export function getSessionUser(
  db: Database,
  rawToken: string | null | undefined,
  now: number = Date.now(),
  options?: GetSessionUserOptions,
): SessionUserResult | null {
  if (!rawToken || rawToken.trim().length === 0) {
    return null;
  }

  const tokenHash = hashSessionToken(rawToken);
  const row = db
    .query<
      {
        session_id: number;
        user_id: number;
        username: string;
        role: UserRole;
        expires_at: number;
        client_type: SessionClientType;
      },
      [string, number]
    >(
      `SELECT s.id AS session_id, u.id AS user_id, u.username, u.role, s.expires_at, s.client_type
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(tokenHash, now);

  if (!row) {
    return null;
  }

  let expiresAt = row.expires_at;
  let slid = false;

  if (options?.slide !== false) {
    const ttlMs =
      options?.ttlMs ??
      (row.client_type === 'mobile' ? MOBILE_SESSION_TTL_MS : WEB_SESSION_TTL_MS);
    const thresholdMs = options?.thresholdMs ?? SLIDING_RENEWAL_THRESHOLD_MS;
    const newExpiresAt = now + ttlMs;
    const slideCutoff = newExpiresAt - thresholdMs;

    if (row.expires_at < slideCutoff) {
      const updateResult = db
        .query('UPDATE sessions SET expires_at = ? WHERE id = ? AND expires_at < ?')
        .run(newExpiresAt, row.session_id, slideCutoff);
      if (updateResult.changes > 0) {
        expiresAt = newExpiresAt;
        slid = true;
      }
    }
  }

  return {
    sessionId: row.session_id,
    user: {
      id: row.user_id,
      username: row.username,
      role: row.role,
    },
    clientType: row.client_type,
    expiresAt,
    slid,
  };
}

export function deleteSessionByToken(db: Database, rawToken: string | null | undefined): boolean {
  if (!rawToken || rawToken.trim().length === 0) {
    return false;
  }
  const tokenHash = hashSessionToken(rawToken);
  const result = db.query('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  return result.changes > 0;
}

export function revokeUserSessions(
  db: Database,
  userId: number,
  options?: { eventBus?: DomainEventBus; reason?: string },
): number {
  const result = db.query('DELETE FROM sessions WHERE user_id = ?').run(userId);
  if (options?.eventBus) {
    options.eventBus.emit('user.sessions_revoked', {
      userId,
      reason: options.reason ?? 'revoked',
    });
  }
  return result.changes;
}

export function cleanupExpiredSessions(db: Database, now: number = Date.now()): number {
  const result = db.query('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  return result.changes;
}

export function seedAdminFromConfigSync(db: Database, config: AppConfig): boolean {
  if (!config.adminUsername || !config.adminPassword) {
    return false;
  }
  const username = config.adminUsername.trim();
  if (!USERNAME_PATTERN.test(username)) {
    console.warn('[auth] Skipping ADMIN_USERNAME seed: username format is invalid');
    return false;
  }
  if (
    config.adminPassword.length < MIN_PASSWORD_LENGTH ||
    config.adminPassword.length > MAX_PASSWORD_LENGTH
  ) {
    console.warn(
      `[auth] Skipping ADMIN_USERNAME seed: ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
    return false;
  }

  const existing = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
  if ((existing?.count ?? 0) > 0) {
    return false;
  }

  const passwordHash = Bun.password.hashSync(config.adminPassword, { algorithm: 'argon2id' });
  const now = Date.now();

  return withImmediateTx(db, () => {
    const countRow = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
    if ((countRow?.count ?? 0) > 0) {
      return false;
    }
    db.query(
      'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(username, passwordHash, 'admin', now, now);
    return true;
  });
}

export async function seedAdminFromConfig(db: Database, config: AppConfig): Promise<boolean> {
  if (!config.adminUsername || !config.adminPassword) {
    return false;
  }
  const username = config.adminUsername.trim();
  if (!USERNAME_PATTERN.test(username)) {
    return false;
  }
  if (
    config.adminPassword.length < MIN_PASSWORD_LENGTH ||
    config.adminPassword.length > MAX_PASSWORD_LENGTH
  ) {
    return false;
  }

  const existing = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
  if ((existing?.count ?? 0) > 0) {
    return false;
  }

  const passwordHash = await hashPassword(config.adminPassword);
  const now = Date.now();

  return withImmediateTx(db, () => {
    const countRow = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM users').get();
    if ((countRow?.count ?? 0) > 0) {
      return false;
    }
    db.query(
      'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(username, passwordHash, 'admin', now, now);
    return true;
  });
}

export function getFirstHeaderValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const first = value.split(',')[0]?.trim();
  return first && first.length > 0 ? first : undefined;
}

export function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export function isRequestSecure(c: Context, config: AppConfig): boolean {
  if (config.cookieSecure === 'true') {
    return true;
  }
  if (config.cookieSecure === 'false') {
    return false;
  }

  try {
    const parsed = new URL(c.req.url);
    if (parsed.protocol === 'https:') {
      return true;
    }
  } catch {
    // Ignore malformed URL
  }

  if (config.trustProxy) {
    const forwardedProto = getFirstHeaderValue(c.req.header('x-forwarded-proto'))?.toLowerCase();
    if (forwardedProto === 'https') {
      return true;
    }
  }

  return false;
}

export function buildSessionCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookie(secure: boolean): string {
  return buildSessionCookie('', 0, secure);
}

export function extractClientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwardedFor = getFirstHeaderValue(c.req.header('x-forwarded-for'));
    if (forwardedFor) {
      return forwardedFor;
    }
    const realIp = getFirstHeaderValue(c.req.header('x-real-ip'));
    if (realIp) {
      return realIp;
    }
  }
  return 'local';
}

export class AuthRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: AuthRateLimiterOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  check(key: string): RateLimitCheckResult {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const entries = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);

    if (entries.length === 0) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, entries);
    }

    if (entries.length >= this.maxAttempts) {
      const oldest = entries[0] ?? current;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - current);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxAttempts - entries.length),
    };
  }

  consume(key: string): RateLimitCheckResult {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const entries = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);

    if (entries.length >= this.maxAttempts) {
      this.buckets.set(key, entries);
      const oldest = entries[0] ?? current;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - current);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    entries.push(current);
    this.buckets.set(key, entries);

    if (this.buckets.size > 10_000) {
      this.prune(cutoff);
    }

    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxAttempts - entries.length),
    };
  }

  refundOne(key: string): void {
    const entries = this.buckets.get(key);
    if (!entries || entries.length === 0) return;
    entries.pop();
    if (entries.length === 0) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, entries);
    }
  }

  record(key: string): void {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const entries = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    entries.push(current);
    this.buckets.set(key, entries);

    if (this.buckets.size > 10_000) {
      this.prune(cutoff);
    }
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private prune(cutoff: number): void {
    for (const [k, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, active);
      }
    }
  }
}

function tryOrigin(protocol: string, host: string): string | null {
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return null;
  }
}

function getAllowedOrigins(c: Context, config: AppConfig): Set<string> {
  const allowed = new Set<string>();
  let urlProtocol = 'http';
  let urlHost = '';

  try {
    const parsed = new URL(c.req.url);
    urlProtocol = parsed.protocol.replace(/:$/, '').toLowerCase();
    urlHost = parsed.host;
  } catch {
    // Fallback to headers
  }

  const directHost = getFirstHeaderValue(c.req.header('host')) ?? urlHost;
  if (directHost) {
    const directOrigin = tryOrigin(urlProtocol, directHost);
    if (directOrigin) {
      allowed.add(directOrigin);
    }
  }

  if (config.trustProxy) {
    const rawProto = getFirstHeaderValue(c.req.header('x-forwarded-proto'))?.toLowerCase();
    const forwardedProto = rawProto === 'http' || rawProto === 'https' ? rawProto : urlProtocol;
    const forwardedHost = getFirstHeaderValue(c.req.header('x-forwarded-host'));

    if (forwardedHost) {
      const proxyOrigin = tryOrigin(forwardedProto, forwardedHost);
      if (proxyOrigin) {
        allowed.add(proxyOrigin);
      }
    } else if (directHost) {
      const proxyOrigin = tryOrigin(forwardedProto, directHost);
      if (proxyOrigin) {
        allowed.add(proxyOrigin);
      }
    }
  }

  return allowed;
}

export function createCsrfGuard(config: AppConfig): MiddlewareHandler {
  return async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method.toUpperCase())) {
      return next();
    }

    const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return c.json({ error: 'Cross-origin request rejected' }, 403);
    }

    const allowedOrigins = getAllowedOrigins(c, config);
    const originHeader = c.req.header('origin')?.trim();

    if (originHeader !== undefined) {
      if (originHeader === '' || originHeader.toLowerCase() === 'null') {
        return c.json({ error: 'Cross-origin request rejected' }, 403);
      }
      let parsedOrigin: string;
      try {
        parsedOrigin = new URL(originHeader).origin;
      } catch {
        return c.json({ error: 'Cross-origin request rejected' }, 403);
      }
      if (!allowedOrigins.has(parsedOrigin)) {
        return c.json({ error: 'Cross-origin request rejected' }, 403);
      }
      return next();
    }

    const refererHeader = c.req.header('referer')?.trim();
    if (refererHeader) {
      let refererOrigin: string;
      try {
        refererOrigin = new URL(refererHeader).origin;
      } catch {
        return c.json({ error: 'Cross-origin request rejected' }, 403);
      }
      if (!allowedOrigins.has(refererOrigin)) {
        return c.json({ error: 'Cross-origin request rejected' }, 403);
      }
    }

    return next();
  };
}

const BEARER_AUTH_PATTERN = /^bearer(?:\s+([\s\S]*))?$/i;

export function extractSessionToken(c: Context): ExtractedSessionToken | null {
  const authHeader = c.req.header('authorization')?.trim();
  if (authHeader) {
    const bearerMatch = authHeader.match(BEARER_AUTH_PATTERN);
    if (bearerMatch) {
      return {
        token: (bearerMatch[1] ?? '').trim(),
        transport: 'bearer',
      };
    }
  }

  const cookieToken = parseCookie(c.req.header('cookie'), SESSION_COOKIE_NAME);
  if (cookieToken && cookieToken.length > 0) {
    return {
      token: cookieToken,
      transport: 'cookie',
    };
  }

  return null;
}

export function createSessionSlideMiddleware(
  config: AppConfig,
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    await next();
    const slideCookie = c.get('sessionSlideCookie');
    if (!slideCookie) {
      return;
    }
    const contentType = c.res.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('text/event-stream')) {
      return;
    }
    const secure = isRequestSecure(c, config);
    c.header(
      'Set-Cookie',
      buildSessionCookie(slideCookie.token, slideCookie.maxAgeSeconds, secure),
      { append: true },
    );
  };
}

export function createRequireAuth(db: Database): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const extracted = extractSessionToken(c);
    const session = getSessionUser(db, extracted?.token);
    if (!extracted || !session) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    c.set('user', session.user);
    c.set('sessionId', session.sessionId);
    if (session.slid && extracted.transport === 'cookie') {
      const ttlMs =
        session.clientType === 'mobile' ? MOBILE_SESSION_TTL_MS : WEB_SESSION_TTL_MS;
      c.set('sessionSlideCookie', {
        token: extracted.token,
        maxAgeSeconds: Math.floor(ttlMs / 1000),
      });
    }
    return next();
  };
}

export function createRequireAdmin(): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin access required' }, 403);
    }
    return next();
  };
}

export const requireAuth = createRequireAuth;
export const requireAdmin = createRequireAdmin();

export function toPublicUser(row: UserRow): {
  id: number;
  username: string;
  role: UserRole;
  createdAt: number;
  updatedAt: number;
} {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
