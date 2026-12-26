import { Injectable, InjectionToken, computed, inject, signal } from '@angular/core';
import { ApiError, ApiService, createIdempotencyKey } from './api.service';
import { AuthService } from './auth.service';
import { extractCreditSummary } from './credits.utils';
import type {
  AuthUser,
  AuthUserResponse,
  BulkHideResponse,
  BulkUnhideResponse,
  CreditSummaryDTO,
  DeclineRequestPayload,
  DownloadDTO,
  DownloadResponse,
  DownloadStatus,
  DownloadsListResponse,
  FulfillExternalPayload,
  MarkAllNotificationsReadResponse,
  MarkNotificationReadResponse,
  MyCreditsResponse,
  NotificationDTO,
  NotificationsListResponse,
  OkResponse,
  QueueSummaryItem,
  ReopenRequestPayload,
  RequestDTO,
  RequestResponse,
  RequestVisibilityResponse,
  RequestsListResponse,
  RetryDownloadPayload,
} from './models';
import {
  MAX_INBOX_NOTIFICATIONS,
  applyNotificationReadInList,
  upsertNotificationInList,
} from './notifications.utils';
import { QueueStateService } from './queue-state.service';

export interface EventSourceLike {
  readonly url: string;
  readonly readyState: number;
  onopen: ((event: Event) => unknown) | null;
  onerror: ((event: Event) => unknown) | null;
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export const EVENT_SOURCE_FACTORY = new InjectionToken<EventSourceFactory>('EVENT_SOURCE_FACTORY', {
  providedIn: 'root',
  factory: () => (url: string) => new EventSource(url, { withCredentials: true }),
});

const ACTIVE_STATUSES = new Set<DownloadStatus>([
  'queued',
  'downloading',
  'paused',
  'validating',
  'moving',
]);

const ACTIVE_STATUS_QUERY = 'queued,downloading,paused,validating,moving';

const TERMINAL_STATUSES = new Set<DownloadStatus>(['completed', 'failed', 'cancelled']);

export interface CompletedDownloadSignal {
  seq: number;
  downloadId: number | null;
  imdbId: string | null;
}

interface DownloadProgressEventPayload {
  downloadId: number;
  requestId?: number | null;
  requestItemId?: number | null;
  downloadedBytes: number;
  totalBytes: number;
  speedBytes: number;
  etaSeconds?: number | null;
}

interface DownloadCompletedEventPayload {
  downloadId?: number;
  requestId?: number | null;
  requestItemId?: number | null;
  destinationPath?: string;
}

interface CreditsUpdatedEventPayload {
  userId?: number;
  creditSummary?: CreditSummaryDTO;
}

interface CreditsConfigUpdatedEventPayload {
  enabled?: boolean;
}

interface EmailConfigUpdatedEventPayload {
  enabled?: boolean;
}

interface RequestVisibilityUpdatedEventPayload {
  userId?: number;
  requestId?: number;
  requestIds?: unknown;
  hidden?: boolean;
  hiddenCount?: number;
}

interface NotificationCreatedEventPayload {
  userId?: number;
  notification?: NotificationDTO;
  unreadCount?: number;
}

interface NotificationReadEventPayload {
  userId?: number;
  notificationId?: number | null;
  all?: boolean;
  readAt?: number;
  unreadCount?: number;
}

export function formatSpeedLabel(speedBytes: number): string | undefined {
  if (!Number.isFinite(speedBytes) || speedBytes <= 0) return undefined;
  const mbps = speedBytes / (1024 * 1024);
  if (mbps >= 1) {
    return `${mbps.toFixed(1)} MB/s`;
  }
  const kbps = speedBytes / 1024;
  return `${Math.max(1, Math.round(kbps))} KB/s`;
}

export function computeDownloadPercent(download: Pick<DownloadDTO, 'downloadedBytes' | 'totalBytes' | 'expectedBytes' | 'status'>): number {
  if (download.status === 'completed') return 100;
  const denom = download.totalBytes > 0 ? download.totalBytes : (download.expectedBytes ?? 0);
  if (denom <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((download.downloadedBytes / denom) * 100)));
}

export function formatEpisodeTag(season: number, episode: number): string {
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

@Injectable({ providedIn: 'root' })
export class DownloadsStoreService {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService, { optional: true });
  private readonly queueState = inject(QueueStateService);
  private readonly createEventSource = inject(EVENT_SOURCE_FACTORY);

  private activeUser: AuthUser | null = null;
  private eventSource: EventSourceLike | null = null;
  private needsReconnectSnapshot = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private downloadsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private downloadsHistoryTimer: ReturnType<typeof setTimeout> | null = null;
  private requestsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private connectionGeneration = 0;

  readonly downloads = signal<DownloadDTO[]>([]);
  readonly requests = signal<RequestDTO[]>([]);
  readonly creditSummary = signal<CreditSummaryDTO | null>(null);
  readonly emailEnabled = signal<boolean>(false);
  readonly notifications = signal<NotificationDTO[]>([]);
  readonly unreadNotificationCount = signal<number>(0);
  readonly pendingRequestCount = signal<number>(0);
  readonly hiddenRequestCount = signal<number>(0);
  readonly requestsRevision = signal<number>(0);
  readonly downloadsHistoryRevision = signal<number>(0);
  readonly lastCompletedDownload = signal<CompletedDownloadSignal | null>(null);
  readonly creditsRevision = signal<number>(0);
  readonly notificationsRevision = signal<number>(0);
  readonly connected = signal<boolean>(false);
  readonly reconnecting = signal<boolean>(false);
  readonly loadingDownloads = signal<boolean>(false);
  readonly loadingRequests = signal<boolean>(false);
  readonly loadingCredits = signal<boolean>(false);
  readonly loadingNotifications = signal<boolean>(false);
  readonly notificationsError = signal<string | null>(null);

  readonly creditsEnabled = computed(() => this.creditSummary()?.enabled ?? false);

  readonly activeDownloads = computed(() =>
    this.downloads().filter((item) => ACTIVE_STATUSES.has(item.status)),
  );

  readonly historyDownloads = computed(() =>
    this.downloads().filter((item) => TERMINAL_STATUSES.has(item.status)),
  );

  syncForUser(user: AuthUser | null): void {
    if (!user) {
      this.disconnect(true);
      return;
    }

    if (
      this.activeUser &&
      this.activeUser.id === user.id &&
      this.activeUser.role === user.role &&
      this.eventSource
    ) {
      return;
    }

    this.disconnect(false);
    this.activeUser = user;
    if (this.auth) {
      this.emailEnabled.set(this.auth.emailEnabled());
    }
    this.needsReconnectSnapshot = false;
    this.openEventStream(user);
    void this.refreshAll();
  }

  disconnect(clearData = true): void {
    this.connectionGeneration += 1;
    this.clearTimers();

    if (this.eventSource) {
      try {
        this.eventSource.onopen = null;
        this.eventSource.onerror = null;
        this.eventSource.close();
      } catch {
        // Ignore close errors
      }
      this.eventSource = null;
    }

    this.activeUser = null;
    this.needsReconnectSnapshot = false;
    this.connected.set(false);
    this.reconnecting.set(false);

    if (clearData) {
      this.downloads.set([]);
      this.requests.set([]);
      this.creditSummary.set(null);
      this.emailEnabled.set(false);
      this.loadingCredits.set(false);
      this.notifications.set([]);
      this.unreadNotificationCount.set(0);
      this.loadingNotifications.set(false);
      this.notificationsError.set(null);
      this.pendingRequestCount.set(0);
      this.hiddenRequestCount.set(0);
      this.lastCompletedDownload.set(null);
      this.queueState.reset();
    }
  }

  async refreshAll(): Promise<void> {
    const user = this.activeUser;
    if (!user) return;

    if (user.role === 'admin') {
      await Promise.all([
        this.refreshDownloads(),
        this.refreshRequests(),
        this.refreshCredits(),
        this.refreshNotifications(),
        this.refreshEmailConfig(),
      ]);
    } else {
      this.downloads.set([]);
      this.queueState.reset();
      await Promise.all([
        this.refreshRequests(),
        this.refreshCredits(),
        this.refreshNotifications(),
        this.refreshEmailConfig(),
      ]);
    }
  }

  async refreshEmailConfig(): Promise<boolean> {
    const user = this.activeUser;
    if (!user) {
      return this.emailEnabled();
    }

    const gen = this.connectionGeneration;
    try {
      const res = await this.api.get<AuthUserResponse>('/api/auth/me');
      if (gen !== this.connectionGeneration) return this.emailEnabled();
      if (typeof res.emailEnabled === 'boolean') {
        this.applyEmailConfigEnabled(res.emailEnabled);
      }
      return this.emailEnabled();
    } catch {
      return this.emailEnabled();
    }
  }

  applyEmailConfigEnabled(enabled: boolean): void {
    this.emailEnabled.set(enabled);
    this.auth?.setEmailEnabled(enabled);
  }

  async refreshNotifications(pageSize = MAX_INBOX_NOTIFICATIONS): Promise<NotificationDTO[]> {
    const user = this.activeUser;
    if (!user) {
      return [];
    }

    const gen = this.connectionGeneration;
    this.loadingNotifications.set(true);
    try {
      const res = await this.api.get<NotificationsListResponse>('/api/notifications', {
        page: 1,
        pageSize,
      });
      if (gen !== this.connectionGeneration) return [];
      this.notifications.set(res.notifications);
      this.unreadNotificationCount.set(
        Math.max(0, Math.floor(Number.isFinite(res.unreadCount) ? res.unreadCount : 0)),
      );
      this.notificationsError.set(null);
      return res.notifications;
    } catch (err) {
      if (gen === this.connectionGeneration) {
        this.notificationsError.set(
          err instanceof ApiError ? err.message : 'Unable to load notifications.',
        );
      }
      return this.notifications();
    } finally {
      if (gen === this.connectionGeneration) {
        this.loadingNotifications.set(false);
      }
    }
  }

  async markNotificationRead(notificationId: number): Promise<NotificationDTO | null> {
    if (!this.activeUser) return null;
    const gen = this.connectionGeneration;
    const res = await this.api.post<MarkNotificationReadResponse>(
      `/api/notifications/${notificationId}/read`,
    );
    if (gen !== this.connectionGeneration) return null;
    this.notifications.update((list) => {
      const exists = list.some((item) => item.id === res.notification.id);
      if (!exists) return list;
      return list.map((item) => (item.id === res.notification.id ? res.notification : item));
    });
    this.unreadNotificationCount.set(
      Math.max(0, Math.floor(Number.isFinite(res.unreadCount) ? res.unreadCount : 0)),
    );
    this.notificationsRevision.update((v) => v + 1);
    return res.notification;
  }

  async markAllNotificationsRead(): Promise<MarkAllNotificationsReadResponse | null> {
    if (!this.activeUser) return null;
    const gen = this.connectionGeneration;
    const res = await this.api.post<MarkAllNotificationsReadResponse>(
      '/api/notifications/read-all',
    );
    if (gen !== this.connectionGeneration) return null;
    const readAt = Number.isFinite(res.readAt) ? res.readAt : Date.now();
    this.notifications.update((list) =>
      applyNotificationReadInList(list, { notificationId: null, all: true, readAt }),
    );
    this.unreadNotificationCount.set(
      Math.max(0, Math.floor(Number.isFinite(res.unreadCount) ? res.unreadCount : 0)),
    );
    this.notificationsRevision.update((v) => v + 1);
    return res;
  }

  async refreshCredits(): Promise<CreditSummaryDTO | null> {
    const user = this.activeUser;
    if (!user) {
      return null;
    }

    const gen = this.connectionGeneration;
    this.loadingCredits.set(true);
    try {
      const res = await this.api.get<MyCreditsResponse>('/api/credits/me', {
        page: 1,
        pageSize: 1,
      });
      if (gen !== this.connectionGeneration) return null;
      const summary = extractCreditSummary(res);
      this.creditSummary.set(summary);
      return summary;
    } catch {
      return this.creditSummary();
    } finally {
      if (gen === this.connectionGeneration) {
        this.loadingCredits.set(false);
      }
    }
  }

  applyCreditSummary(summary: CreditSummaryDTO): void {
    this.creditSummary.set(extractCreditSummary(summary));
    this.creditsRevision.update((v) => v + 1);
  }

  applyCreditsConfigEnabled(enabled: boolean): void {
    this.creditSummary.update((prev) => (prev ? { ...prev, enabled } : prev));
    this.creditsRevision.update((v) => v + 1);
    void this.refreshCredits();
  }

  async refreshDownloads(): Promise<DownloadDTO[]> {
    const user = this.activeUser;
    if (!user || user.role !== 'admin') {
      return [];
    }

    const gen = this.connectionGeneration;
    this.loadingDownloads.set(true);
    try {
      const res = await this.api.get<DownloadsListResponse>('/api/downloads', {
        status: ACTIVE_STATUS_QUERY,
        limit: 500,
      });
      if (gen !== this.connectionGeneration) return [];
      this.downloads.set(res.downloads);
      this.pushQueueSnapshot();
      return res.downloads;
    } catch {
      return this.downloads();
    } finally {
      if (gen === this.connectionGeneration) {
        this.loadingDownloads.set(false);
      }
    }
  }

  async refreshRequests(): Promise<RequestDTO[]> {
    const user = this.activeUser;
    if (!user) {
      return [];
    }

    const gen = this.connectionGeneration;
    this.loadingRequests.set(true);
    try {
      const res = await this.api.get<RequestsListResponse>('/api/requests', {
        limit: 200,
      });
      if (gen !== this.connectionGeneration) return [];
      this.requests.set(res.requests);
      if (res.statusCounts) {
        this.pendingRequestCount.set(Math.max(0, res.statusCounts.pending));
      } else {
        this.pendingRequestCount.set(
          res.requests.filter((item) => item.status === 'pending').length,
        );
      }
      if (typeof res.hiddenCount === 'number' && Number.isFinite(res.hiddenCount)) {
        this.hiddenRequestCount.set(Math.max(0, Math.floor(res.hiddenCount)));
      }
      return res.requests;
    } catch {
      return this.requests();
    } finally {
      if (gen === this.connectionGeneration) {
        this.loadingRequests.set(false);
      }
    }
  }

  async pauseDownload(id: number): Promise<DownloadDTO> {
    const res = await this.api.post<DownloadResponse>(`/api/downloads/${id}/pause`);
    this.upsertDownload(res.download);
    return res.download;
  }

  async resumeDownload(id: number): Promise<DownloadDTO> {
    const res = await this.api.post<DownloadResponse>(`/api/downloads/${id}/resume`);
    this.upsertDownload(res.download);
    return res.download;
  }

  async cancelDownload(id: number): Promise<DownloadDTO> {
    const res = await this.api.post<DownloadResponse>(`/api/downloads/${id}/cancel`);
    this.upsertDownload(res.download);
    void this.refreshRequests();
    return res.download;
  }

  async retryDownload(id: number, payload: RetryDownloadPayload = {}): Promise<DownloadDTO> {
    const res = await this.api.post<DownloadResponse>(`/api/downloads/${id}/retry`, payload);
    this.upsertDownload(res.download);
    void this.refreshRequests();
    return res.download;
  }

  async deleteDownloadHistory(id: number): Promise<void> {
    await this.api.delete<OkResponse>(`/api/downloads/${id}`);
    this.downloads.update((list) => list.filter((item) => item.id !== id));
    this.pushQueueSnapshot();
  }

  async cancelRequest(id: number): Promise<RequestDTO> {
    const res = await this.api.delete<RequestResponse>(`/api/requests/${id}`);
    this.upsertRequest(res.request);
    if (this.activeUser?.role === 'admin') {
      void this.refreshDownloads();
    } else {
      void this.refreshCredits();
    }
    return res.request;
  }

  async fulfillExternal(id: number, payload: FulfillExternalPayload): Promise<RequestDTO> {
    const res = await this.api.post<RequestResponse>(`/api/requests/${id}/fulfill-external`, payload, {
      headers: { 'Idempotency-Key': createIdempotencyKey('ext') },
    });
    this.upsertRequest(res.request);
    return res.request;
  }

  async declineRequest(id: number, payload: DeclineRequestPayload): Promise<RequestDTO> {
    const res = await this.api.post<RequestResponse>(`/api/requests/${id}/decline`, payload, {
      headers: { 'Idempotency-Key': createIdempotencyKey('dec') },
    });
    this.upsertRequest(res.request);
    return res.request;
  }

  async reopenRequest(id: number, payload: ReopenRequestPayload): Promise<RequestDTO> {
    const res = await this.api.post<RequestResponse>(`/api/requests/${id}/reopen`, payload);
    this.upsertRequest(res.request);
    return res.request;
  }

  async hideRequest(id: number): Promise<RequestVisibilityResponse> {
    const res = await this.api.post<RequestVisibilityResponse>(`/api/requests/${id}/hide`);
    this.removeRequestFromActiveCache(id);
    this.setHiddenRequestCount(res.hiddenCount);
    this.requestsRevision.update((v) => v + 1);
    return res;
  }

  async unhideRequest(id: number): Promise<RequestVisibilityResponse> {
    const res = await this.api.delete<RequestVisibilityResponse>(`/api/requests/${id}/hide`);
    this.setHiddenRequestCount(res.hiddenCount);
    this.requestsRevision.update((v) => v + 1);
    void this.refreshRequests();
    return res;
  }

  async bulkHideRequests(requestIds: readonly number[]): Promise<BulkHideResponse> {
    const res = await this.api.post<BulkHideResponse>('/api/requests/bulk-hide', {
      requestIds: [...requestIds],
    });
    if (res.hiddenIds.length > 0) {
      this.removeRequestsFromActiveCache(res.hiddenIds);
    }
    this.setHiddenRequestCount(res.hiddenCount);
    this.requestsRevision.update((v) => v + 1);
    return res;
  }

  async bulkUnhideRequests(requestIds: readonly number[]): Promise<BulkUnhideResponse> {
    const res = await this.api.post<BulkUnhideResponse>('/api/requests/bulk-unhide', {
      requestIds: [...requestIds],
    });
    this.setHiddenRequestCount(res.hiddenCount);
    this.requestsRevision.update((v) => v + 1);
    if (res.unhiddenIds.length > 0) {
      void this.refreshRequests();
    }
    return res;
  }

  setPendingRequestCount(count: number): void {
    this.pendingRequestCount.set(Math.max(0, Math.floor(Number.isFinite(count) ? count : 0)));
  }

  setHiddenRequestCount(count: number): void {
    this.hiddenRequestCount.set(Math.max(0, Math.floor(Number.isFinite(count) ? count : 0)));
  }

  upsertRequest(updated: RequestDTO): void {
    if (updated.hidden) {
      this.removeRequestFromActiveCache(updated.id);
      return;
    }

    const prev = this.requests().find((item) => item.id === updated.id);
    const wasPending = prev?.status === 'pending';
    const isPending = updated.status === 'pending';

    this.requests.update((list) => {
      const idx = list.findIndex((item) => item.id === updated.id);
      if (idx === -1) {
        return [updated, ...list];
      }
      return list.map((item, i) => (i === idx ? updated : item));
    });

    if (!wasPending && isPending) {
      this.pendingRequestCount.update((c) => c + 1);
    } else if (wasPending && !isPending) {
      this.pendingRequestCount.update((c) => Math.max(0, c - 1));
    }
  }

  private removeRequestFromActiveCache(requestId: number): void {
    this.removeRequestsFromActiveCache([requestId]);
  }

  private removeRequestsFromActiveCache(requestIds: Iterable<number>): void {
    const idSet = new Set<number>(requestIds);
    if (idSet.size === 0) return;

    let removedPending = 0;
    let changed = false;
    const next: RequestDTO[] = [];
    for (const item of this.requests()) {
      if (idSet.has(item.id)) {
        changed = true;
        if (item.status === 'pending') {
          removedPending += 1;
        }
      } else {
        next.push(item);
      }
    }

    if (!changed) return;
    this.requests.set(next);
    if (removedPending > 0) {
      this.pendingRequestCount.update((c) => Math.max(0, c - removedPending));
    }
  }

  upsertDownload(updated: DownloadDTO): void {
    this.downloads.update((list) => {
      const idx = list.findIndex((item) => item.id === updated.id);
      if (idx === -1) {
        return [updated, ...list];
      }
      return list.map((item, i) => (i === idx ? updated : item));
    });
    this.pushQueueSnapshot();
  }

  private openEventStream(user: AuthUser): void {
    if (typeof EventSource === 'undefined' && this.createEventSource.length === 0) {
      return;
    }

    const gen = this.connectionGeneration;
    const url = user.role === 'admin' ? '/api/downloads/events' : '/api/requests/events';

    let es: EventSourceLike;
    try {
      es = this.createEventSource(url);
    } catch {
      this.connected.set(false);
      this.reconnecting.set(false);
      return;
    }

    this.eventSource = es;

    es.onopen = () => {
      if (gen !== this.connectionGeneration) return;
      const shouldRefetch = this.needsReconnectSnapshot;
      this.needsReconnectSnapshot = false;
      this.connected.set(true);
      this.reconnecting.set(false);
      this.pushQueueSnapshot();

      if (shouldRefetch) {
        void this.refreshAll();
        this.requestsRevision.update((v) => v + 1);
        this.creditsRevision.update((v) => v + 1);
        this.notificationsRevision.update((v) => v + 1);
        if (user.role === 'admin') {
          this.downloadsHistoryRevision.update((v) => v + 1);
        }
      }
    };

    es.onerror = () => {
      if (gen !== this.connectionGeneration) return;
      this.connected.set(false);
      this.reconnecting.set(true);
      this.needsReconnectSnapshot = true;
      this.pushQueueSnapshot();

      // Native EventSource reconnects automatically when CONNECTING (0);
      // if CLOSED (2), schedule a manual reconnect while the user stays authenticated.
      if (es.readyState === 2) {
        try {
          es.close();
        } catch {
          // Ignore close errors
        }
        if (this.eventSource === es) {
          this.eventSource = null;
        }
        this.scheduleReconnect(gen);
      }
    };

    if (user.role === 'admin') {
      es.addEventListener('download.progress', (event) => {
        if (gen !== this.connectionGeneration) return;
        this.handleDownloadProgress(event);
      });

      const downloadLifecycleEvents = [
        'download.queued',
        'download.completed',
        'download.failed',
        'download.cancelled',
      ];
      for (const eventName of downloadLifecycleEvents) {
        es.addEventListener(eventName, (event) => {
          if (gen !== this.connectionGeneration) return;
          if (eventName === 'download.completed') {
            this.handleDownloadCompleted(event);
          }
          this.scheduleDownloadsRefresh();
          this.scheduleRequestsRefresh();
          if (eventName !== 'download.queued') {
            this.scheduleDownloadsHistoryRefresh();
          }
        });
      }
    }

    const requestEvents = [
      'request.created',
      'request.updated',
      'request.fulfilled',
      'request.declined',
    ];
    for (const eventName of requestEvents) {
      es.addEventListener(eventName, () => {
        if (gen !== this.connectionGeneration) return;
        this.scheduleRequestsRefresh();
      });
    }

    es.addEventListener('credits.updated', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleCreditsUpdated(event, user);
    });

    es.addEventListener('credits.config_updated', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleCreditsConfigUpdated(event);
    });

    es.addEventListener('email.config_updated', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleEmailConfigUpdated(event);
    });

    es.addEventListener('request.visibility_updated', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleRequestVisibilityUpdated(event, user);
    });

    es.addEventListener('notification.created', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleNotificationCreated(event, user);
    });

    es.addEventListener('notification.read', (event) => {
      if (gen !== this.connectionGeneration) return;
      this.handleNotificationRead(event, user);
    });
  }

  private handleNotificationCreated(event: MessageEvent, user: AuthUser): void {
    let payload: NotificationCreatedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as NotificationCreatedEventPayload;
    } catch {
      return;
    }
    if (!payload || !payload.notification) return;
    if (typeof payload.userId === 'number' && payload.userId !== user.id) return;
    if (
      typeof payload.notification.id !== 'number' ||
      typeof payload.notification.title !== 'string' ||
      typeof payload.notification.body !== 'string'
    ) {
      return;
    }
    this.notifications.update((list) => upsertNotificationInList(list, payload!.notification!));
    if (typeof payload.unreadCount === 'number' && Number.isFinite(payload.unreadCount)) {
      this.unreadNotificationCount.set(Math.max(0, Math.floor(payload.unreadCount)));
    }
    this.notificationsRevision.update((v) => v + 1);
  }

  private handleNotificationRead(event: MessageEvent, user: AuthUser): void {
    let payload: NotificationReadEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as NotificationReadEventPayload;
    } catch {
      return;
    }
    if (!payload) return;
    if (typeof payload.userId === 'number' && payload.userId !== user.id) return;

    const all = payload.all === true;
    const notificationId =
      typeof payload.notificationId === 'number' ? payload.notificationId : null;
    const readAt =
      typeof payload.readAt === 'number' && Number.isFinite(payload.readAt)
        ? payload.readAt
        : Date.now();

    if (all || notificationId !== null) {
      this.notifications.update((list) =>
        applyNotificationReadInList(list, { notificationId, all, readAt }),
      );
    }
    if (typeof payload.unreadCount === 'number' && Number.isFinite(payload.unreadCount)) {
      this.unreadNotificationCount.set(Math.max(0, Math.floor(payload.unreadCount)));
    }
    this.notificationsRevision.update((v) => v + 1);
  }

  private handleCreditsUpdated(event: MessageEvent, user: AuthUser): void {
    let payload: CreditsUpdatedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as CreditsUpdatedEventPayload;
    } catch {
      return;
    }
    if (!payload || !payload.creditSummary) return;
    if (typeof payload.userId === 'number' && payload.userId !== user.id) return;
    if (typeof payload.creditSummary.enabled !== 'boolean') return;
    this.applyCreditSummary(payload.creditSummary);
  }

  private handleCreditsConfigUpdated(event: MessageEvent): void {
    let payload: CreditsConfigUpdatedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as CreditsConfigUpdatedEventPayload;
    } catch {
      return;
    }
    if (!payload || typeof payload.enabled !== 'boolean') return;
    this.applyCreditsConfigEnabled(payload.enabled);
  }

  private handleEmailConfigUpdated(event: MessageEvent): void {
    let payload: EmailConfigUpdatedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as EmailConfigUpdatedEventPayload;
    } catch {
      return;
    }
    if (!payload || typeof payload.enabled !== 'boolean') return;
    this.applyEmailConfigEnabled(payload.enabled);
  }

  private handleRequestVisibilityUpdated(event: MessageEvent, user: AuthUser): void {
    let payload: RequestVisibilityUpdatedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as RequestVisibilityUpdatedEventPayload;
    } catch {
      return;
    }
    if (!payload) return;
    if (typeof payload.userId === 'number' && payload.userId !== user.id) return;

    if (typeof payload.hiddenCount === 'number' && Number.isFinite(payload.hiddenCount)) {
      this.setHiddenRequestCount(payload.hiddenCount);
    }
    if (payload.hidden === true) {
      const affectedIds = new Set<number>();
      if (Array.isArray(payload.requestIds)) {
        for (const rawId of payload.requestIds) {
          if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
            affectedIds.add(rawId);
          }
        }
      }
      if (
        typeof payload.requestId === 'number' &&
        Number.isSafeInteger(payload.requestId) &&
        payload.requestId > 0
      ) {
        affectedIds.add(payload.requestId);
      }
      if (affectedIds.size > 0) {
        this.removeRequestsFromActiveCache(affectedIds);
      }
    }
    this.scheduleRequestsRefresh();
  }

  private handleDownloadCompleted(event: MessageEvent): void {
    let payload: DownloadCompletedEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as DownloadCompletedEventPayload;
    } catch {
      payload = null;
    }
    const downloadId =
      payload && typeof payload.downloadId === 'number' && Number.isSafeInteger(payload.downloadId)
        ? payload.downloadId
        : null;
    const matched =
      downloadId !== null
        ? this.downloads().find((item) => item.id === downloadId) ?? null
        : null;
    this.lastCompletedDownload.update((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      downloadId,
      imdbId: matched?.imdbId ?? null,
    }));
  }

  private handleDownloadProgress(event: MessageEvent): void {
    let payload: DownloadProgressEventPayload | null = null;
    try {
      payload = JSON.parse(String(event.data)) as DownloadProgressEventPayload;
    } catch {
      return;
    }
    if (!payload || typeof payload.downloadId !== 'number') return;

    let matched = false;
    this.downloads.update((list) =>
      list.map((item) => {
        if (item.id !== payload!.downloadId) return item;
        matched = true;
        return {
          ...item,
          status: item.status === 'queued' ? 'downloading' : item.status,
          downloadedBytes: payload!.downloadedBytes,
          totalBytes: payload!.totalBytes > 0 ? payload!.totalBytes : item.totalBytes,
          speedBytes: payload!.speedBytes,
          etaSeconds: payload!.etaSeconds ?? null,
          updatedAt: Date.now(),
        };
      }),
    );

    if (!matched) {
      this.scheduleDownloadsRefresh();
    } else {
      this.pushQueueSnapshot();
    }

    if (payload.requestId) {
      this.scheduleRequestsRefresh(800);
    }
  }

  private scheduleDownloadsRefresh(delayMs = 120): void {
    if (this.downloadsRefreshTimer) return;
    this.downloadsRefreshTimer = setTimeout(() => {
      this.downloadsRefreshTimer = null;
      void this.refreshDownloads();
    }, delayMs);
  }

  private scheduleDownloadsHistoryRefresh(delayMs = 120): void {
    if (this.downloadsHistoryTimer) return;
    this.downloadsHistoryTimer = setTimeout(() => {
      this.downloadsHistoryTimer = null;
      this.downloadsHistoryRevision.update((v) => v + 1);
    }, delayMs);
  }

  private scheduleRequestsRefresh(delayMs = 120): void {
    if (this.requestsRefreshTimer) return;
    this.requestsRefreshTimer = setTimeout(() => {
      this.requestsRefreshTimer = null;
      this.requestsRevision.update((v) => v + 1);
      void this.refreshRequests();
    }, delayMs);
  }

  private scheduleReconnect(gen: number): void {
    if (this.reconnectTimer || !this.activeUser) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (gen !== this.connectionGeneration || !this.activeUser) return;
      this.openEventStream(this.activeUser);
    }, 3000);
  }

  private pushQueueSnapshot(): void {
    if (!this.activeUser || this.activeUser.role !== 'admin') {
      this.queueState.reset();
      return;
    }

    const active = this.activeDownloads();
    const summary: QueueSummaryItem[] = active.map((item) => ({
      id: item.id,
      title: item.title,
      subtitle:
        item.mediaType === 'series' && item.seasonKey >= 0 && item.episodeKey >= 0
          ? formatEpisodeTag(item.seasonKey, item.episodeKey)
          : undefined,
      status: item.status,
      progressPercent: computeDownloadPercent(item),
      speedLabel: formatSpeedLabel(item.speedBytes),
    }));

    this.queueState.setSnapshot(summary, summary.length, this.connected());
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.downloadsRefreshTimer) {
      clearTimeout(this.downloadsRefreshTimer);
      this.downloadsRefreshTimer = null;
    }
    if (this.downloadsHistoryTimer) {
      clearTimeout(this.downloadsHistoryTimer);
      this.downloadsHistoryTimer = null;
    }
    if (this.requestsRefreshTimer) {
      clearTimeout(this.requestsRefreshTimer);
      this.requestsRefreshTimer = null;
    }
  }
}
