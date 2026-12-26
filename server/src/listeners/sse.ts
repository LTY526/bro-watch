import type { Database } from 'bun:sqlite';
import type { Context } from 'hono';
import {
  extractSessionToken,
  getSessionUser,
  type AuthVariables,
} from '../auth';
import type { RequestOrigin, UserRole } from '../db';
import type { AppEventMap, AppEventName, DomainEventBus } from '../events/bus';

export const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
export const DEFAULT_SSE_REVALIDATE_MS = 60_000;

export type SseChannel = 'admin_downloads' | 'user_requests';

export interface SseBrokerOptions {
  db: Database;
  eventBus: DomainEventBus;
  heartbeatIntervalMs?: number;
  revalidateIntervalMs?: number;
}

interface SseClient {
  id: number;
  channel: SseChannel;
  userId: number;
  sessionId: number;
  role: UserRole;
  rawToken: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

const ADMIN_EVENTS: readonly AppEventName[] = [
  'download.queued',
  'download.progress',
  'download.completed',
  'download.failed',
  'download.cancelled',
  'request.created',
  'request.updated',
  'request.fulfilled',
  'request.declined',
];

const REQUEST_EVENTS: readonly AppEventName[] = [
  'request.created',
  'request.updated',
  'request.fulfilled',
  'request.declined',
];

const USER_SCOPED_EVENTS: readonly AppEventName[] = [
  'credits.updated',
  'notification.created',
  'notification.read',
  'request.visibility_updated',
];

const BROADCAST_EVENTS: readonly AppEventName[] = [
  'credits.config_updated',
  'email.config_updated',
];

const textEncoder = new TextEncoder();

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return textEncoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function formatSseComment(comment: string): Uint8Array {
  return textEncoder.encode(`: ${comment}\n\n`);
}

function sanitizeUserRequestPayload(
  event: AppEventName,
  payload: AppEventMap[AppEventName],
): Record<string, unknown> {
  switch (event) {
    case 'request.created': {
      const p = payload as AppEventMap['request.created'];
      return {
        requestId: p.requestId,
        title: p.title,
        mediaType: p.mediaType,
      };
    }
    case 'request.updated': {
      const p = payload as AppEventMap['request.updated'];
      return {
        requestId: p.requestId,
        status: p.status,
        counts: p.counts,
      };
    }
    case 'request.fulfilled': {
      const p = payload as AppEventMap['request.fulfilled'];
      return {
        requestId: p.requestId,
        itemIds: p.itemIds,
        method: p.method,
      };
    }
    case 'request.declined': {
      const p = payload as AppEventMap['request.declined'];
      return {
        requestId: p.requestId,
        itemIds: p.itemIds,
        reason: p.reason ?? null,
      };
    }
    default:
      return {};
  }
}

export class SseBroker {
  private readonly db: Database;
  private readonly eventBus: DomainEventBus;
  private readonly heartbeatIntervalMs: number;
  private readonly revalidateIntervalMs: number;
  private readonly clients = new Set<SseClient>();
  private readonly unsubscribers: Array<() => void> = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private revalidateTimer: ReturnType<typeof setInterval> | null = null;
  private nextClientId = 1;
  private closed = false;

  constructor(options: SseBrokerOptions) {
    this.db = options.db;
    this.eventBus = options.eventBus;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    this.revalidateIntervalMs = options.revalidateIntervalMs ?? DEFAULT_SSE_REVALIDATE_MS;

    this.subscribeEvents();
  }

  createDownloadsStream(c: Context<{ Variables: AuthVariables }>): Response {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    if (user.role !== 'admin') {
      return c.json({ error: 'Admin access required' }, 403);
    }
    return this.openStream(c, 'admin_downloads');
  }

  createRequestsStream(c: Context<{ Variables: AuthVariables }>): Response {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    return this.openStream(c, 'user_requests');
  }

  getClientCount(): number {
    return this.clients.size;
  }

  revalidateAll(): void {
    const now = Date.now();
    for (const client of Array.from(this.clients)) {
      let session = null;
      try {
        session = getSessionUser(this.db, client.rawToken, now, { slide: false });
      } catch {
        session = null;
      }

      if (
        !session ||
        session.user.id !== client.userId ||
        session.user.role !== client.role ||
        (client.channel === 'admin_downloads' && session.user.role !== 'admin')
      ) {
        this.disconnectClient(client);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;

    this.stopTimers();

    for (const client of Array.from(this.clients)) {
      this.disconnectClient(client);
    }
  }

  private openStream(c: Context<{ Variables: AuthVariables }>, channel: SseChannel): Response {
    const user = c.get('user');
    const sessionId = c.get('sessionId');
    const rawToken = extractSessionToken(c)?.token ?? '';

    let client: SseClient | null = null;
    const abortSignal = c.req.raw.signal;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (this.closed) {
          controller.close();
          return;
        }

        client = {
          id: this.nextClientId++,
          channel,
          userId: user.id,
          sessionId,
          role: user.role,
          rawToken,
          controller,
          closed: false,
        };

        this.clients.add(client);
        this.ensureTimers();

        this.safeEnqueue(client, formatSseComment('connected'));

        if (abortSignal) {
          if (abortSignal.aborted) {
            this.disconnectClient(client);
          } else {
            abortSignal.addEventListener(
              'abort',
              () => {
                if (client) this.disconnectClient(client);
              },
              { once: true },
            );
          }
        }
      },
      cancel: () => {
        if (client) {
          this.removeClient(client);
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  private subscribeEvents(): void {
    const subscribed = new Set<AppEventName>([
      ...ADMIN_EVENTS,
      ...REQUEST_EVENTS,
      ...USER_SCOPED_EVENTS,
      ...BROADCAST_EVENTS,
    ]);

    for (const eventName of subscribed) {
      const unsub = this.eventBus.on(eventName, (payload) => {
        this.broadcast(eventName, payload);
      });
      this.unsubscribers.push(unsub);
    }

    const unsubRevoke = this.eventBus.on('user.sessions_revoked', (payload) => {
      for (const client of Array.from(this.clients)) {
        if (client.userId !== payload.userId) continue;
        if (payload.sessionId !== undefined && client.sessionId !== payload.sessionId) {
          continue;
        }
        this.disconnectClient(client);
      }
    });
    this.unsubscribers.push(unsubRevoke);
  }

  private broadcast<K extends AppEventName>(event: K, payload: AppEventMap[K]): void {
    if (this.clients.size === 0) return;

    if (BROADCAST_EVENTS.includes(event)) {
      const frame = formatSseEvent(event, payload);
      for (const client of Array.from(this.clients)) {
        this.safeEnqueue(client, frame);
      }
      return;
    }

    if (USER_SCOPED_EVENTS.includes(event)) {
      const targetUserId = (payload as { userId?: number }).userId;
      if (typeof targetUserId !== 'number') return;
      let frame: Uint8Array | null = null;
      for (const client of Array.from(this.clients)) {
        if (client.userId !== targetUserId) continue;
        if (!frame) {
          frame = formatSseEvent(event, payload);
        }
        this.safeEnqueue(client, frame);
      }
      return;
    }

    const isAdminEvent = ADMIN_EVENTS.includes(event);
    const isRequestEvent = REQUEST_EVENTS.includes(event);

    let adminFrame: Uint8Array | null = null;
    let userFrame: Uint8Array | null = null;

    for (const client of Array.from(this.clients)) {
      if (client.channel === 'admin_downloads') {
        if (!isAdminEvent) continue;
        if (!adminFrame) {
          adminFrame = formatSseEvent(event, payload);
        }
        this.safeEnqueue(client, adminFrame);
        continue;
      }

      if (client.channel === 'user_requests') {
        if (!isRequestEvent) continue;
        const targetUserId = (payload as { userId?: number }).userId;
        if (client.role !== 'admin') {
          if (targetUserId !== client.userId) {
            continue;
          }
          let origin = (payload as { origin?: RequestOrigin }).origin;
          if (origin === undefined) {
            const reqId = (payload as { requestId?: number }).requestId;
            if (typeof reqId === 'number') {
              try {
                origin = this.db
                  .query<{ origin: RequestOrigin }, [number]>(
                    'SELECT origin FROM requests WHERE id = ?',
                  )
                  .get(reqId)?.origin;
              } catch {
                origin = undefined;
              }
            }
          }
          if (origin === 'direct') {
            continue;
          }
        }
        if (!userFrame) {
          userFrame = formatSseEvent(event, sanitizeUserRequestPayload(event, payload));
        }
        this.safeEnqueue(client, userFrame);
      }
    }
  }

  private safeEnqueue(client: SseClient, chunk: Uint8Array): void {
    if (client.closed) return;
    try {
      client.controller.enqueue(chunk);
    } catch {
      this.removeClient(client);
    }
  }

  private disconnectClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    try {
      client.controller.close();
    } catch {
      // Stream may already be closed or cancelled
    }
    if (this.clients.size === 0) {
      this.stopTimers();
    }
  }

  private removeClient(client: SseClient): void {
    client.closed = true;
    this.clients.delete(client);
    if (this.clients.size === 0) {
      this.stopTimers();
    }
  }

  private ensureTimers(): void {
    if (!this.heartbeatTimer && this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        const ping = formatSseComment('ping');
        for (const client of Array.from(this.clients)) {
          this.safeEnqueue(client, ping);
        }
      }, this.heartbeatIntervalMs);
    }

    if (!this.revalidateTimer && this.revalidateIntervalMs > 0) {
      this.revalidateTimer = setInterval(() => {
        this.revalidateAll();
      }, this.revalidateIntervalMs);
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.revalidateTimer) {
      clearInterval(this.revalidateTimer);
      this.revalidateTimer = null;
    }
  }
}
