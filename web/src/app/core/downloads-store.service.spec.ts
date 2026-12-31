import '@angular/compiler';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { describe, expect, it } from 'bun:test';
import { ApiService } from './api.service';
import {
  DownloadsStoreService,
  EVENT_SOURCE_FACTORY,
  type EventSourceLike,
} from './downloads-store.service';
import type {
  CreditSummaryDTO,
  DownloadDTO,
  MarkAllNotificationsReadResponse,
  MarkNotificationReadResponse,
  MyCreditsResponse,
  NotificationDTO,
  NotificationsListResponse,
  RequestDTO,
} from './models';
import { QueueStateService } from './queue-state.service';

class MockEventSource implements EventSourceLike {
  readyState = 0;
  closed = false;
  onopen: ((event: Event) => unknown) | null = null;
  onerror: ((event: Event) => unknown) | null = null;
  private readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  emitError(readyState = 0): void {
    this.readyState = readyState;
    this.onerror?.(new Event('error'));
  }

  emitEvent(type: string, payload: unknown): void {
    const evt = new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }
}

function makeDownload(overrides: Partial<DownloadDTO> = {}): DownloadDTO {
  return {
    id: 1,
    requestId: null,
    requestItemId: null,
    mediaType: 'series',
    imdbId: 'tt11280740',
    title: 'Severance',
    seasonKey: 1,
    episodeKey: 1,
    status: 'downloading',
    aria2Gid: 'gid-1',
    sourceUrlRedacted: 'https://cdn.example/[REDACTED]',
    sourceFingerprint: null,
    sourceProvider: 'aiostreams',
    fileRole: 'video',
    destinationRoot: '/media/tv',
    destinationPath: '/media/tv/Severance (2022)/Season 01/Severance - S01E01.mkv',
    stagingDir: '/media/tv/.incomplete/1',
    collisionPolicy: 'error',
    jellyfinNaming: true,
    expectedBytes: 1_000_000_000,
    downloadedBytes: 250_000_000,
    totalBytes: 1_000_000_000,
    speedBytes: 10 * 1024 * 1024,
    etaSeconds: 75,
    errorMessage: null,
    createdBy: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<RequestDTO> = {}): RequestDTO {
  return {
    id: 10,
    userId: 2,
    username: 'alex',
    mediaType: 'movie',
    imdbId: 'tt15239678',
    title: 'Dune: Part Two',
    year: '2024',
    posterUrl: null,
    note: null,
    status: 'pending',
    fulfillmentMode: null,
    fulfillmentNote: null,
    declineReason: null,
    version: 1,
    counts: {
      total: 1,
      available: 0,
      downloading: 0,
      pending: 1,
      failed: 0,
      declined: 0,
      cancelled: 0,
    },
    progress: 0,
    items: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeCreditSummary(overrides: Partial<CreditSummaryDTO> = {}): CreditSummaryDTO {
  return {
    enabled: true,
    unlimited: false,
    balance: 5,
    dailyAllowance: 5,
    dailyAllowanceOverride: null,
    defaultDailyCredits: 5,
    serverTimezone: 'UTC',
    lastRefillDay: '2026-12-24',
    nextRefillAt: Date.UTC(2026, 11, 25, 0, 0, 0),
    ...overrides,
  };
}

function makeNotification(overrides: Partial<NotificationDTO> = {}): NotificationDTO {
  return {
    id: 101,
    userId: 2,
    category: 'request_resolved',
    requestId: 10,
    title: 'Dune: Part Two is now available',
    body: 'Your request for Dune: Part Two is ready to watch.',
    metadata: { requestId: 10 },
    readAt: null,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createHarness(options: {
  downloadsResponses?: DownloadDTO[][];
  requestsResponses?: RequestDTO[][];
  hiddenCounts?: number[];
  creditsResponses?: CreditSummaryDTO[];
  emailEnabledResponses?: boolean[];
  notificationsResponses?: Array<{ notifications: NotificationDTO[]; unreadCount: number }>;
  requestStatusCounts?: Array<{
    all: number;
    pending: number;
    active: number;
    partialFailed: number;
    completed: number;
    declined: number;
  }>;
}) {
  const createdSources: MockEventSource[] = [];
  const getCalls: string[] = [];
  const postCalls: string[] = [];
  const postBodies: Array<{ path: string; body: unknown }> = [];
  const deleteCalls: string[] = [];
  let dlCallIdx = 0;
  let reqCallIdx = 0;
  let creditsCallIdx = 0;
  let notifCallIdx = 0;
  let authMeCallIdx = 0;

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string): Promise<T> {
      getCalls.push(path);
      if (path === '/api/downloads') {
        const list =
          options.downloadsResponses?.[
            Math.min(dlCallIdx, (options.downloadsResponses?.length ?? 1) - 1)
          ] ?? [];
        dlCallIdx += 1;
        return { downloads: list } as T;
      }
      if (path === '/api/requests') {
        const list =
          options.requestsResponses?.[
            Math.min(reqCallIdx, (options.requestsResponses?.length ?? 1) - 1)
          ] ?? [];
        const counts =
          options.requestStatusCounts?.[
            Math.min(reqCallIdx, (options.requestStatusCounts?.length ?? 1) - 1)
          ];
        const hiddenCount =
          options.hiddenCounts?.[Math.min(reqCallIdx, (options.hiddenCounts?.length ?? 1) - 1)];
        reqCallIdx += 1;
        return {
          requests: list,
          ...(counts ? { statusCounts: counts } : {}),
          ...(hiddenCount !== undefined ? { hiddenCount } : {}),
        } as T;
      }
      if (path === '/api/credits/me') {
        const summary =
          options.creditsResponses?.[
            Math.min(creditsCallIdx, (options.creditsResponses?.length ?? 1) - 1)
          ] ?? makeCreditSummary();
        creditsCallIdx += 1;
        const response: MyCreditsResponse = {
          ...summary,
          entries: [],
          pagination: { page: 1, pageSize: 1, total: 0, totalPages: 1 },
        };
        return response as T;
      }
      if (path === '/api/notifications') {
        const snap = options.notificationsResponses?.[
          Math.min(notifCallIdx, (options.notificationsResponses?.length ?? 1) - 1)
        ] ?? { notifications: [], unreadCount: 0 };
        notifCallIdx += 1;
        const response: NotificationsListResponse = {
          notifications: snap.notifications,
          unreadCount: snap.unreadCount,
          pagination: {
            page: 1,
            pageSize: 20,
            total: snap.notifications.length,
            totalPages: 1,
          },
        };
        return response as T;
      }
      if (path === '/api/auth/me') {
        const enabled =
          options.emailEnabledResponses?.[
            Math.min(authMeCallIdx, (options.emailEnabledResponses?.length ?? 1) - 1)
          ] ?? true;
        authMeCallIdx += 1;
        return {
          user: { id: 1, username: 'admin', role: 'admin' },
          emailEnabled: enabled,
        } as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      postCalls.push(path);
      postBodies.push({ path, body });
      if (path === '/api/notifications/read-all') {
        const res: MarkAllNotificationsReadResponse = {
          markedCount: 2,
          unreadCount: 0,
          readAt: 1_700_000_500_000,
        };
        return res as T;
      }
      if (path === '/api/requests/bulk-hide') {
        const ids = Array.isArray((body as { requestIds?: unknown })?.requestIds)
          ? (body as { requestIds: number[] }).requestIds
          : [];
        return {
          hiddenIds: ids.filter((id) => id !== 33),
          skippedIds: ids.filter((id) => id === 33),
          hiddenCount: ids.filter((id) => id !== 33).length,
        } as T;
      }
      if (path === '/api/requests/bulk-unhide') {
        const ids = Array.isArray((body as { requestIds?: unknown })?.requestIds)
          ? (body as { requestIds: number[] }).requestIds
          : [];
        return {
          unhiddenIds: ids,
          hiddenCount: 0,
        } as T;
      }
      const hideMatch = /^\/api\/requests\/(\d+)\/hide$/.exec(path);
      if (hideMatch) {
        return {
          requestId: Number(hideMatch[1]),
          hidden: true,
          hiddenCount: 1,
        } as T;
      }
      const match = /^\/api\/notifications\/(\d+)\/read$/.exec(path);
      if (match) {
        const id = Number(match[1]);
        const res: MarkNotificationReadResponse = {
          notification: makeNotification({ id, readAt: 1_700_000_400_000 }),
          unreadCount: 1,
        };
        return res as T;
      }
      throw new Error(`Unexpected POST ${path}`);
    },
    async delete<T>(path: string): Promise<T> {
      deleteCalls.push(path);
      const unhideMatch = /^\/api\/requests\/(\d+)\/hide$/.exec(path);
      if (unhideMatch) {
        return {
          requestId: Number(unhideMatch[1]),
          hidden: false,
          hiddenCount: 0,
        } as T;
      }
      return { request: makeRequest({ status: 'cancelled' }) } as T;
    },
  };

  const injector = createEnvironmentInjector(
    [
      QueueStateService,
      DownloadsStoreService,
      { provide: ApiService, useValue: mockApi },
      {
        provide: EVENT_SOURCE_FACTORY,
        useValue: (url: string) => {
          const es = new MockEventSource(url);
          createdSources.push(es);
          return es;
        },
      },
    ],
    null as unknown as EnvironmentInjector,
  );

  return {
    store: injector.get(DownloadsStoreService),
    queueState: injector.get(QueueStateService),
    createdSources,
    getCalls,
    postCalls,
    postBodies,
    deleteCalls,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('DownloadsStoreService', () => {
  it('connects Admins to /api/downloads/events, fetches both snapshots, and syncs QueueStateService', async () => {
    const activeDl = makeDownload({
      id: 1,
      status: 'downloading',
      downloadedBytes: 500_000_000,
      totalBytes: 1_000_000_000,
    });
    const completedDl = makeDownload({
      id: 2,
      status: 'completed',
      downloadedBytes: 1_000_000_000,
      totalBytes: 1_000_000_000,
    });
    const req = makeRequest({ id: 10 });

    const { store, queueState, createdSources, getCalls } = createHarness({
      downloadsResponses: [[activeDl, completedDl]],
      requestsResponses: [[req]],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();

    expect(createdSources.length).toBe(1);
    expect(createdSources[0].url).toBe('/api/downloads/events');
    expect(getCalls).toEqual([
      '/api/downloads',
      '/api/requests',
      '/api/credits/me',
      '/api/notifications',
      '/api/auth/me',
    ]);
    expect(store.activeDownloads().length).toBe(1);
    expect(store.historyDownloads().length).toBe(1);
    expect(store.requests().length).toBe(1);

    createdSources[0].emitOpen();
    expect(store.connected()).toBe(true);
    expect(queueState.isLive()).toBe(true);
    expect(queueState.activeCount()).toBe(1);
    expect(queueState.items()[0]).toEqual({
      id: 1,
      title: 'Severance',
      subtitle: 'S01E01',
      status: 'downloading',
      progressPercent: 50,
      speedLabel: '10.0 MB/s',
    });

    // Live download.progress updates store and QueueStateService immediately
    createdSources[0].emitEvent('download.progress', {
      downloadId: 1,
      downloadedBytes: 800_000_000,
      totalBytes: 1_000_000_000,
      speedBytes: 20 * 1024 * 1024,
      etaSeconds: 10,
    });
    expect(queueState.items()[0].progressPercent).toBe(80);
    expect(queueState.items()[0].speedLabel).toBe('20.0 MB/s');

    store.disconnect(true);
  });

  it('connects Normal Users strictly to /api/requests/events and never fetches /api/downloads', async () => {
    const req = makeRequest({ id: 42 });
    const { store, queueState, createdSources, getCalls } = createHarness({
      requestsResponses: [[req]],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();

    expect(createdSources.length).toBe(1);
    expect(createdSources[0].url).toBe('/api/requests/events');
    expect(getCalls).toEqual([
      '/api/requests',
      '/api/credits/me',
      '/api/notifications',
      '/api/auth/me',
    ]);
    expect(store.downloads()).toEqual([]);
    expect(store.requests().length).toBe(1);
    expect(queueState.activeCount()).toBe(0);
    expect(queueState.isLive()).toBe(false);

    store.disconnect(true);
  });

  it('refetches fresh REST snapshots automatically upon SSE reconnect after a drop', async () => {
    const firstDl = makeDownload({
      id: 1,
      status: 'downloading',
      downloadedBytes: 100_000_000,
      totalBytes: 1_000_000_000,
    });
    const secondDl = makeDownload({
      id: 1,
      status: 'completed',
      downloadedBytes: 1_000_000_000,
      totalBytes: 1_000_000_000,
    });

    const { store, queueState, createdSources, getCalls } = createHarness({
      downloadsResponses: [[firstDl], [secondDl]],
      requestsResponses: [
        [makeRequest({ status: 'downloading' })],
        [makeRequest({ status: 'available' })],
      ],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();

    const es = createdSources[0];
    es.emitOpen();
    expect(getCalls.length).toBe(5);
    expect(queueState.activeCount()).toBe(1);

    // Simulate network drop -> reconnecting
    es.emitError(0);
    expect(store.connected()).toBe(false);
    expect(store.reconnecting()).toBe(true);
    expect(queueState.isLive()).toBe(false);

    // Simulate SSE reconnect -> must refetch fresh REST snapshots so UI never drifts
    es.emitOpen();
    await flushMicrotasks();

    expect(store.connected()).toBe(true);
    expect(store.reconnecting()).toBe(false);
    expect(getCalls.length).toBe(10);
    expect(store.activeDownloads().length).toBe(0);
    expect(store.historyDownloads().length).toBe(1);
    expect(store.requests()[0].status).toBe('available');
    expect(queueState.activeCount()).toBe(0);

    store.disconnect(true);
  });

  it('closes EventSource and resets store & QueueStateService cleanly on logout', async () => {
    const { store, queueState, createdSources } = createHarness({
      downloadsResponses: [[makeDownload()]],
      requestsResponses: [[makeRequest()]],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();
    createdSources[0].emitOpen();
    expect(queueState.activeCount()).toBe(1);

    // Simulate logout -> user becomes null
    store.syncForUser(null);

    expect(createdSources[0].closed).toBe(true);
    expect(store.connected()).toBe(false);
    expect(store.downloads()).toEqual([]);
    expect(store.requests()).toEqual([]);
    expect(queueState.activeCount()).toBe(0);
    expect(queueState.items()).toEqual([]);
    expect(queueState.isLive()).toBe(false);
  });

  it('increments requestsRevision and downloadsHistoryRevision on SSE lifecycle events and reconnects', async () => {
    const { store, createdSources } = createHarness({
      downloadsResponses: [[makeDownload()]],
      requestsResponses: [[makeRequest()]],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();

    const es = createdSources[0];
    es.emitOpen();

    const initialReqRev = store.requestsRevision();
    const initialHistRev = store.downloadsHistoryRevision();

    // Terminal download event triggers debounced bumps for both requests & history
    es.emitEvent('download.completed', { downloadId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 180));

    expect(store.requestsRevision() > initialReqRev).toBe(true);
    expect(store.downloadsHistoryRevision() > initialHistRev).toBe(true);

    // download.queued also triggers downloadsHistoryRevision so retried items leave History promptly (V13)
    const beforeQueuedHistRev = store.downloadsHistoryRevision();
    es.emitEvent('download.queued', { downloadId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(store.downloadsHistoryRevision() > beforeQueuedHistRev).toBe(true);

    const beforeReconnectReqRev = store.requestsRevision();
    const beforeReconnectHistRev = store.downloadsHistoryRevision();

    // Reconnect after drop also increments both revisions
    es.emitError(0);
    es.emitOpen();
    await flushMicrotasks();

    expect(store.requestsRevision() > beforeReconnectReqRev).toBe(true);
    expect(store.downloadsHistoryRevision() > beforeReconnectHistRev).toBe(true);

    store.disconnect(true);
  });

  it('tracks pendingRequestCount from server statusCounts, optimistic upserts, and resets on logout', async () => {
    const pendingReq = makeRequest({ id: 10, status: 'pending' });
    const { store } = createHarness({
      requestsResponses: [[pendingReq]],
      requestStatusCounts: [
        { all: 12, pending: 4, active: 2, partialFailed: 1, completed: 4, declined: 1 },
      ],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();

    // Uses authoritative global statusCounts.pending (4) rather than just loaded list length (1)
    expect(store.pendingRequestCount()).toBe(4);

    // Fulfilling a pending request decrements count immediately
    store.upsertRequest({ ...pendingReq, status: 'downloading' });
    expect(store.pendingRequestCount()).toBe(3);

    // Adding a new pending request increments count immediately
    store.upsertRequest(makeRequest({ id: 11, status: 'pending' }));
    expect(store.pendingRequestCount()).toBe(4);

    // Logout resets pendingRequestCount to 0
    store.syncForUser(null);
    expect(store.pendingRequestCount()).toBe(0);
  });

  it('tracks creditSummary live via /api/credits/me, applyCreditSummary, credits.updated, credits.config_updated, and reconnect', async () => {
    const { store, createdSources, getCalls } = createHarness({
      requestsResponses: [[]],
      creditsResponses: [
        makeCreditSummary({ enabled: true, balance: 4, dailyAllowance: 5 }),
        makeCreditSummary({ enabled: false, balance: 4, dailyAllowance: 5 }),
        makeCreditSummary({ enabled: true, balance: 5, dailyAllowance: 5 }),
      ],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();

    expect(store.creditsEnabled()).toBe(true);
    expect(store.creditSummary()?.balance).toBe(4);

    const es = createdSources[0];
    es.emitOpen();

    const revBeforeApply = store.creditsRevision();
    store.applyCreditSummary(makeCreditSummary({ enabled: true, balance: 3, dailyAllowance: 5 }));
    expect(store.creditSummary()?.balance).toBe(3);
    expect(store.creditsRevision()).toBe(revBeforeApply + 1);

    es.emitEvent('credits.updated', {
      userId: 999,
      creditSummary: makeCreditSummary({ enabled: true, balance: 99, dailyAllowance: 5 }),
    });
    expect(store.creditSummary()?.balance).toBe(3);

    es.emitEvent('credits.updated', {
      userId: 2,
      creditSummary: makeCreditSummary({ enabled: true, balance: 4, dailyAllowance: 5 }),
    });
    expect(store.creditSummary()?.balance).toBe(4);

    es.emitEvent('credits.config_updated', { enabled: false });
    expect(store.creditsEnabled()).toBe(false);
    await flushMicrotasks();
    expect(store.creditsEnabled()).toBe(false);
    expect(getCalls.filter((p) => p === '/api/credits/me').length).toBe(2);

    es.emitError(0);
    es.emitOpen();
    await flushMicrotasks();
    expect(store.creditsEnabled()).toBe(true);
    expect(store.creditSummary()?.balance).toBe(5);
    expect(getCalls.filter((p) => p === '/api/credits/me').length).toBe(3);

    store.syncForUser(null);
    expect(store.creditSummary()).toBeNull();
    expect(store.creditsEnabled()).toBe(false);
  });

  it('refreshes non-admin credits when cancelling a request', async () => {
    const { store, getCalls, deleteCalls } = createHarness({
      requestsResponses: [[makeRequest({ id: 77, status: 'pending' })]],
      creditsResponses: [makeCreditSummary({ balance: 4 }), makeCreditSummary({ balance: 5 })],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();
    expect(store.creditSummary()?.balance).toBe(4);

    await store.cancelRequest(77);
    await flushMicrotasks();

    expect(deleteCalls).toEqual(['/api/requests/77']);
    expect(getCalls.filter((p) => p === '/api/credits/me').length).toBe(2);
    expect(store.creditSummary()?.balance).toBe(5);

    store.disconnect(true);
  });

  it('tracks live notifications via SSE (notification.created, notification.read), mark-read actions, reconnect, and logout reset', async () => {
    const initialNotif = makeNotification({
      id: 101,
      userId: 2,
      title: 'Initial alert',
      readAt: null,
      createdAt: 1_700_000_000_000,
    });
    const refreshedNotif = makeNotification({
      id: 103,
      userId: 2,
      title: 'Refreshed after reconnect',
      readAt: null,
      createdAt: 1_700_000_600_000,
    });

    const { store, createdSources, getCalls, postCalls } = createHarness({
      requestsResponses: [[]],
      notificationsResponses: [
        { notifications: [initialNotif], unreadCount: 1 },
        { notifications: [refreshedNotif], unreadCount: 1 },
      ],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();

    expect(store.unreadNotificationCount()).toBe(1);
    expect(store.notifications().map((n) => n.id)).toEqual([101]);

    const es = createdSources[0];
    es.emitOpen();

    const rev0 = store.notificationsRevision();

    es.emitEvent('notification.created', {
      userId: 999,
      notification: makeNotification({ id: 999, userId: 999, title: 'Other user' }),
      unreadCount: 99,
    });
    expect(store.unreadNotificationCount()).toBe(1);
    expect(store.notifications().map((n) => n.id)).toEqual([101]);

    es.emitEvent('notification.created', {
      userId: 2,
      notification: makeNotification({
        id: 102,
        userId: 2,
        title: 'New movie ready',
        createdAt: 1_700_000_100_000,
      }),
      unreadCount: 2,
    });
    expect(store.unreadNotificationCount()).toBe(2);
    expect(store.notifications().map((n) => n.id)).toEqual([102, 101]);
    expect(store.notificationsRevision()).toBe(rev0 + 1);

    await store.markNotificationRead(102);
    expect(postCalls).toEqual(['/api/notifications/102/read']);
    expect(store.unreadNotificationCount()).toBe(1);
    expect(store.notifications().find((n) => n.id === 102)?.readAt).toBe(1_700_000_400_000);

    es.emitEvent('notification.read', {
      userId: 2,
      notificationId: 101,
      all: false,
      readAt: 1_700_000_450_000,
      unreadCount: 0,
    });
    expect(store.unreadNotificationCount()).toBe(0);
    expect(store.notifications().find((n) => n.id === 101)?.readAt).toBe(1_700_000_450_000);

    es.emitEvent('notification.created', {
      userId: 2,
      notification: makeNotification({
        id: 104,
        userId: 2,
        title: 'Another alert',
        createdAt: 1_700_000_460_000,
      }),
      unreadCount: 1,
    });
    await store.markAllNotificationsRead();
    expect(postCalls).toEqual(['/api/notifications/102/read', '/api/notifications/read-all']);
    expect(store.unreadNotificationCount()).toBe(0);
    expect(store.notifications().every((n) => n.readAt !== null)).toBe(true);

    const revBeforeReconnect = store.notificationsRevision();
    es.emitError(0);
    es.emitOpen();
    await flushMicrotasks();

    expect(getCalls.filter((p) => p === '/api/notifications').length).toBe(2);
    expect(store.notifications().map((n) => n.id)).toEqual([103]);
    expect(store.unreadNotificationCount()).toBe(1);
    expect(store.notificationsRevision() > revBeforeReconnect).toBe(true);

    store.syncForUser(null);
    expect(store.notifications()).toEqual([]);
    expect(store.unreadNotificationCount()).toBe(0);
  });

  it('tracks emailEnabled via /api/auth/me, SSE email.config_updated, reconnect, and logout', async () => {
    const { store, createdSources } = createHarness({
      requestsResponses: [[]],
      emailEnabledResponses: [false, true],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();
    expect(store.emailEnabled()).toBe(false);

    const es = createdSources[0];
    es.emitOpen();

    es.emitEvent('email.config_updated', { enabled: true });
    expect(store.emailEnabled()).toBe(true);

    es.emitEvent('email.config_updated', { enabled: false });
    expect(store.emailEnabled()).toBe(false);

    // Reconnect rehydrates emailEnabled from /api/auth/me
    es.emitError(0);
    es.emitOpen();
    await flushMicrotasks();
    expect(store.emailEnabled()).toBe(true);

    store.syncForUser(null);
    expect(store.emailEnabled()).toBe(false);
  });

  it('handles hide/unhide, user-scoped SSE request.visibility_updated, and never leaks hidden items into active cache', async () => {
    const finishedReq = makeRequest({
      id: 21,
      status: 'available',
      counts: {
        total: 1,
        available: 1,
        downloading: 0,
        pending: 0,
        failed: 0,
        declined: 0,
        cancelled: 0,
      },
    });
    const otherReq = makeRequest({ id: 22, status: 'available' });

    const { store, createdSources, postCalls, deleteCalls } = createHarness({
      requestsResponses: [[finishedReq, otherReq], [finishedReq, otherReq], [finishedReq]],
      hiddenCounts: [0, 0, 1],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();
    expect(store.requests().map((r) => r.id)).toEqual([21, 22]);
    expect(store.hiddenRequestCount()).toBe(0);

    // Upserting a hidden item (e.g. deep-linked request) must NEVER inject it into active cache
    store.upsertRequest(makeRequest({ id: 99, status: 'available', hidden: true }));
    expect(store.requests().some((r) => r.id === 99)).toBe(false);

    // Upserting an existing active item with hidden: true removes it from active cache
    store.upsertRequest({ ...otherReq, hidden: true });
    expect(store.requests().map((r) => r.id)).toEqual([21]);

    // hideRequest calls POST /:id/hide, removes from active cache, updates hiddenCount
    const hideRes = await store.hideRequest(21);
    expect(postCalls).toEqual(['/api/requests/21/hide']);
    expect(hideRes.hidden).toBe(true);
    expect(store.requests()).toEqual([]);
    expect(store.hiddenRequestCount()).toBe(1);

    // unhideRequest calls DELETE /:id/hide, updates hiddenCount, refreshes active cache
    const unhideRes = await store.unhideRequest(21);
    await flushMicrotasks();
    expect(deleteCalls).toEqual(['/api/requests/21/hide']);
    expect(unhideRes.hidden).toBe(false);
    expect(store.hiddenRequestCount()).toBe(0);

    const es = createdSources[0];
    es.emitOpen();
    const revBeforeOther = store.requestsRevision();

    // Events for another user are ignored
    es.emitEvent('request.visibility_updated', {
      userId: 999,
      requestId: 22,
      hidden: true,
      hiddenCount: 99,
    });
    expect(store.hiddenRequestCount()).toBe(0);
    expect(store.requestsRevision()).toBe(revBeforeOther);

    // Events for current user remove item immediately, update hiddenCount, and schedule refresh
    es.emitEvent('request.visibility_updated', {
      userId: 2,
      requestId: 22,
      hidden: true,
      hiddenCount: 1,
    });
    expect(store.hiddenRequestCount()).toBe(1);
    expect(store.requests().some((r) => r.id === 22)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(store.requestsRevision() > revBeforeOther).toBe(true);

    store.syncForUser(null);
    expect(store.hiddenRequestCount()).toBe(0);
  });

  it('removes all bulk requestIds from active cache on request.visibility_updated SSE event', async () => {
    const req1 = makeRequest({ id: 31, status: 'available' });
    const req2 = makeRequest({ id: 32, status: 'available' });
    const req3 = makeRequest({ id: 33, status: 'pending' });

    const { store, createdSources } = createHarness({
      requestsResponses: [[req1, req2, req3]],
      hiddenCounts: [0],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();
    expect(store.requests().map((r) => r.id)).toEqual([31, 32, 33]);

    const es = createdSources[0];
    es.emitOpen();

    es.emitEvent('request.visibility_updated', {
      userId: 2,
      requestId: 31,
      requestIds: [31, 32],
      hidden: true,
      hiddenCount: 2,
    });

    expect(store.hiddenRequestCount()).toBe(2);
    expect(store.requests().map((r) => r.id)).toEqual([33]);

    store.disconnect(true);
  });

  it('calls POST /api/requests/bulk-hide and /bulk-unhide, updating active cache, hiddenCount, and requestsRevision', async () => {
    const req1 = makeRequest({ id: 31, status: 'available' });
    const req2 = makeRequest({ id: 32, status: 'available' });
    const req3 = makeRequest({ id: 33, status: 'pending' });

    const { store, postBodies } = createHarness({
      requestsResponses: [
        [req1, req2, req3],
        [req1, req2, req3],
      ],
      hiddenCounts: [0, 0],
    });

    store.syncForUser({ id: 2, username: 'alex', role: 'user' });
    await flushMicrotasks();

    const rev0 = store.requestsRevision();
    const hideRes = await store.bulkHideRequests([31, 32, 33]);
    expect(postBodies[0]).toEqual({
      path: '/api/requests/bulk-hide',
      body: { requestIds: [31, 32, 33] },
    });
    expect(hideRes).toEqual({
      hiddenIds: [31, 32],
      skippedIds: [33],
      hiddenCount: 2,
    });
    expect(store.requests().map((r) => r.id)).toEqual([33]);
    expect(store.hiddenRequestCount()).toBe(2);
    expect(store.requestsRevision()).toBe(rev0 + 1);

    const rev1 = store.requestsRevision();
    const unhideRes = await store.bulkUnhideRequests([31, 32]);
    await flushMicrotasks();
    expect(postBodies[1]).toEqual({
      path: '/api/requests/bulk-unhide',
      body: { requestIds: [31, 32] },
    });
    expect(unhideRes).toEqual({
      unhiddenIds: [31, 32],
      hiddenCount: 0,
    });
    expect(store.hiddenRequestCount()).toBe(0);
    expect(store.requestsRevision()).toBe(rev1 + 1);
    expect(store.requests().map((r) => r.id)).toEqual([31, 32, 33]);

    store.disconnect(true);
  });

  it('records lastCompletedDownload with resolved imdbId from active downloads on download.completed SSE', async () => {
    const activeDl = makeDownload({ id: 55, imdbId: 'tt9253284', status: 'downloading' });
    const { store, createdSources } = createHarness({
      downloadsResponses: [[activeDl]],
      requestsResponses: [[]],
    });

    store.syncForUser({ id: 1, username: 'admin', role: 'admin' });
    await flushMicrotasks();

    const es = createdSources[0];
    es.emitOpen();
    expect(store.lastCompletedDownload()).toBeNull();

    es.emitEvent('download.completed', { downloadId: 55 });
    expect(store.lastCompletedDownload()).toEqual({
      seq: 1,
      downloadId: 55,
      imdbId: 'tt9253284',
    });

    // Unknown downloadId still advances seq with imdbId: null so listeners can fallback refresh
    es.emitEvent('download.completed', { downloadId: 999 });
    expect(store.lastCompletedDownload()).toEqual({
      seq: 2,
      downloadId: 999,
      imdbId: null,
    });

    store.syncForUser(null);
    expect(store.lastCompletedDownload()).toBeNull();
  });
});
