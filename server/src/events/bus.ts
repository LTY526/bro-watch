import type { RequestOrigin } from '../db';
import { sanitizeErrorMessage } from '../security/redact';
import type { CreditSummaryDTO } from '../services/credits';
import type { NotificationDTO } from '../services/notifications';
import type { RequestCounts } from '../services/request-rollup';

export interface AppEventMap {
  'request.created': {
    requestId: number;
    userId: number;
    origin?: RequestOrigin;
    title: string;
    mediaType?: 'movie' | 'series';
  };
  'request.updated': {
    requestId: number;
    userId: number;
    origin?: RequestOrigin;
    status: string;
    counts?: Record<string, number>;
  };
  'request.visibility_updated': {
    userId: number;
    requestId: number;
    requestIds?: number[];
    hidden: boolean;
    hiddenCount: number;
  };
  'request.fulfilled': {
    requestId: number;
    userId: number;
    origin?: RequestOrigin;
    itemIds: number[];
    method: 'download' | 'external' | 'mixed';
    triggerJellyfinRefresh?: boolean;
    jellyfinRefreshQueuedInTx?: boolean;
  };
  'request.declined': {
    requestId: number;
    userId: number;
    origin?: RequestOrigin;
    itemIds: number[];
    reason?: string | null;
  };
  'request.resolved': {
    requestId: number;
    userId: number;
    title: string;
    mediaType: 'movie' | 'series';
    status: 'available' | 'partial' | 'failed' | 'declined' | 'cancelled';
    previousStatus: string;
    counts: RequestCounts;
    declineReason: string | null;
    fulfillmentNote: string | null;
    creditRefunded: boolean;
    cancelledByAdmin: boolean;
  };
  'download.queued': {
    downloadId: number;
    requestId?: number | null;
    requestItemId?: number | null;
    title?: string;
  };
  'download.progress': {
    downloadId: number;
    requestId?: number | null;
    requestItemId?: number | null;
    downloadedBytes: number;
    totalBytes: number;
    speedBytes: number;
    etaSeconds?: number | null;
  };
  'download.completed': {
    downloadId: number;
    requestId?: number | null;
    requestItemId?: number | null;
    destinationPath?: string;
  };
  'download.failed': {
    downloadId: number;
    requestId?: number | null;
    requestItemId?: number | null;
    error: string;
  };
  'download.cancelled': {
    downloadId: number;
    requestId?: number | null;
    requestItemId?: number | null;
  };
  'user.sessions_revoked': {
    userId: number;
    sessionId?: number;
    reason: string;
  };
  'credits.updated': {
    userId: number;
    creditSummary: CreditSummaryDTO;
  };
  'credits.config_updated': {
    enabled: boolean;
  };
  'email.config_updated': {
    enabled: boolean;
  };
  'notification.created': {
    userId: number;
    notification: NotificationDTO;
    unreadCount: number;
  };
  'notification.read': {
    userId: number;
    notificationId: number | null;
    all: boolean;
    readAt: number;
    unreadCount: number;
  };
}

export type AppEventName = keyof AppEventMap;
export type EventListener<K extends AppEventName> = (
  payload: AppEventMap[K],
) => void | Promise<void>;

export interface DomainEventBusOptions {
  getSecrets?: () => Iterable<string | null | undefined>;
  onError?: (event: AppEventName, redactedError: string) => void;
}

export class DomainEventBus {
  private readonly listeners = new Map<AppEventName, Set<EventListener<AppEventName>>>();
  private readonly getSecrets?: () => Iterable<string | null | undefined>;
  private readonly onError: (event: AppEventName, redactedError: string) => void;

  constructor(options: DomainEventBusOptions = {}) {
    this.getSecrets = options.getSecrets;
    this.onError =
      options.onError ??
      ((event, redactedError) => {
        console.error(`[events] Listener error on "${event}": ${redactedError}`);
      });
  }

  on<K extends AppEventName>(event: K, listener: EventListener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as EventListener<AppEventName>);
    return () => {
      this.off(event, listener);
    };
  }

  off<K extends AppEventName>(event: K, listener: EventListener<K>): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as EventListener<AppEventName>);
    if (set.size === 0) {
      this.listeners.delete(event);
    }
  }

  emit<K extends AppEventName>(event: K, payload: AppEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;

    const snapshot = Array.from(set);
    for (const listener of snapshot) {
      try {
        const result = listener(payload);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((err) => {
            this.handleListenerError(event, err);
          });
        }
      } catch (err) {
        this.handleListenerError(event, err);
      }
    }
  }

  listenerCount(event?: AppEventName): number {
    if (event) {
      return this.listeners.get(event)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  private handleListenerError(event: AppEventName, err: unknown): void {
    const secrets = this.getSecrets?.();
    const redacted = sanitizeErrorMessage(err, secrets);
    this.onError(event, redacted);
  }
}
