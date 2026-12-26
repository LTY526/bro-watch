import '@angular/compiler';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
  signal,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { SIGNAL, signalSetFn } from '@angular/core/primitives/signals';
import { describe, expect, it } from 'bun:test';
import { ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  BatchDownloadResponse,
  DownloadDTO,
  DownloadResponse,
  ParsedStreamDTO,
  RequestDTO,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { SourcePickerComponent, type SourcePickerContext } from './source-picker.component';
import type { BatchReviewRow } from './source-picker.utils';

function makeStream(overrides: Partial<ParsedStreamDTO> = {}): ParsedStreamDTO {
  return {
    id: 'stream-1',
    playable: true,
    unsupportedReason: null,
    url: 'https://cdn.example.com/media/movie.mkv',
    proxyHeaders: null,
    rejectedHeaders: [],
    filename: 'Inception.2010.2160p.WEB-DL.mkv',
    sizeBytes: 4_000_000_000,
    resolution: '2160p',
    codec: 'HEVC',
    hdr: ['HDR10'],
    audio: ['DDP5.1'],
    releaseGroup: 'FLUX',
    bingeGroup: 'flux-2160p',
    cacheStatus: 'cached',
    addonName: 'StreamAddon',
    rawName: '2160p HEVC',
    rawDescription: 'Inception.2010.2160p.WEB-DL.mkv',
    sourceFingerprint: {
      releaseGroup: 'FLUX',
      resolution: '2160p',
      codec: 'HEVC',
      hdr: ['HDR10'],
      audio: ['DDP5.1'],
      sizeBytes: 4_000_000_000,
      bingeGroup: 'flux-2160p',
      filename: 'Inception.2010.2160p.WEB-DL.mkv',
      cacheStatus: 'cached',
    },
    ...overrides,
  };
}

function makeDownload(overrides: Partial<DownloadDTO> = {}): DownloadDTO {
  return {
    id: 1,
    requestId: 77,
    requestItemId: 770,
    mediaType: 'movie',
    imdbId: 'tt1375666',
    title: 'Inception',
    seasonKey: -1,
    episodeKey: -1,
    status: 'queued',
    aria2Gid: null,
    sourceUrlRedacted: 'https://cdn.example.com/[REDACTED]',
    sourceFingerprint: null,
    destinationRoot: '/media/movies',
    destinationPath: '/media/movies/Inception (2010)/Inception (2010).mkv',
    stagingDir: '/media/movies/.incomplete/1',
    collisionPolicy: 'error',
    jellyfinNaming: true,
    expectedBytes: 4_000_000_000,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytes: 0,
    etaSeconds: null,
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
    id: 77,
    userId: 1,
    username: 'admin',
    mediaType: 'movie',
    imdbId: 'tt1375666',
    title: 'Inception',
    year: '2010',
    posterUrl: 'https://images.example.com/inception.jpg',
    note: null,
    status: 'downloading',
    origin: 'direct',
    fulfilledAt: null,
    fulfillmentMode: 'download',
    fulfillmentNote: null,
    declineReason: null,
    version: 1,
    counts: {
      total: 1,
      available: 0,
      downloading: 1,
      pending: 0,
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

interface InspectableSourcePicker {
  context: () => SourcePickerContext | null;
  allStreams: { set: (streams: ParsedStreamDTO[]) => void };
  selectedStreamId: { set: (id: string | null) => void };
  destinationDir: { set: (dir: string) => void };
  batchRowsBySeason: { set: (rows: Record<number, BatchReviewRow[]>) => void };
  submitSingle: () => Promise<void>;
  submitBatch: () => Promise<void>;
}

function createSourcePickerHarness(options: {
  context: SourcePickerContext;
  postResponder: (path: string, body: unknown) => unknown;
}) {
  const postCalls: Array<{ path: string; body: unknown }> = [];
  const upsertedDownloads: DownloadDTO[] = [];
  const upsertedRequests: RequestDTO[] = [];
  const toastSuccessCalls: Array<{ message: string; detail?: string }> = [];
  let refreshRequestsCalls = 0;
  let refreshDownloadsCalls = 0;

  const mockApi: Partial<ApiService> = {
    async post<T>(path: string, body?: unknown): Promise<T> {
      postCalls.push({ path, body });
      return options.postResponder(path, body) as T;
    },
  };

  const mockAuth: Partial<AuthService> = {
    user: signal({ id: 1, username: 'admin', role: 'admin' as const }),
    isAdmin: signal(true),
  };

  const mockStore: Partial<DownloadsStoreService> = {
    upsertDownload: (dl: DownloadDTO) => upsertedDownloads.push(dl),
    upsertRequest: (req: RequestDTO) => upsertedRequests.push(req),
    refreshRequests: async () => {
      refreshRequestsCalls += 1;
      return [];
    },
    refreshDownloads: async () => {
      refreshDownloadsCalls += 1;
      return [];
    },
  };

  const mockToast: Partial<ToastService> = {
    success: (message: string, detail?: string) => {
      toastSuccessCalls.push({ message, detail });
      return 1;
    },
    warning: () => 1,
    error: () => 1,
    info: () => 1,
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
      { provide: AuthService, useValue: mockAuth },
      { provide: DownloadsStoreService, useValue: mockStore },
      { provide: ToastService, useValue: mockToast },
      { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
      {
        provide: ɵEffectScheduler,
        useValue: { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
      },
    ],
    null as unknown as EnvironmentInjector,
  );

  const instance = runInInjectionContext(injector, () => new SourcePickerComponent());
  const contextNode = (instance.context as unknown as Record<symbol, unknown>)[SIGNAL];
  signalSetFn(contextNode as never, options.context);
  const component = instance as unknown as InspectableSourcePicker;

  return {
    component,
    postCalls,
    upsertedDownloads,
    upsertedRequests,
    toastSuccessCalls,
    getRefreshRequestsCalls: () => refreshRequestsCalls,
    getRefreshDownloadsCalls: () => refreshDownloadsCalls,
  };
}

describe('SourcePickerComponent direct-download tracking (T04)', () => {
  it('forwards posterUrl on single direct POST /api/downloads, upserts returned request, and avoids false pending-request toast', async () => {
    const returnedReq = makeRequest({ id: 88, origin: 'direct' });
    const returnedDl = makeDownload({ id: 12, requestId: 88 });

    const {
      component,
      postCalls,
      upsertedDownloads,
      upsertedRequests,
      toastSuccessCalls,
      getRefreshRequestsCalls,
    } = createSourcePickerHarness({
      context: {
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        year: '2010',
        posterUrl: 'https://images.example.com/inception.jpg',
        episodes: [],
      },
      postResponder: (): DownloadResponse => ({
        download: returnedDl,
        request: returnedReq,
      }),
    });

    const stream = makeStream();
    component.allStreams.set([stream]);
    component.selectedStreamId.set(stream.id);
    component.destinationDir.set('/media/movies');

    await component.submitSingle();

    expect(postCalls.length).toBe(1);
    expect(postCalls[0].path).toBe('/api/downloads');
    expect((postCalls[0].body as Record<string, unknown>)['posterUrl']).toBe(
      'https://images.example.com/inception.jpg',
    );
    expect(upsertedDownloads.map((d) => d.id)).toEqual([12]);
    expect(upsertedRequests.map((r) => r.id)).toEqual([88]);
    expect(getRefreshRequestsCalls()).toBe(1);
    expect(toastSuccessCalls).toEqual([
      {
        message: 'Queued Inception for download',
        detail: 'Tracked in Requests',
      },
    ]);
  });

  it('forwards posterUrl on batch direct POST /api/downloads, upserts returned requests, and reports mixed vs direct toasts accurately', async () => {
    const directReq = makeRequest({
      id: 91,
      mediaType: 'series',
      imdbId: 'tt0944947',
      title: 'Show',
      origin: 'direct',
    });
    const stream1 = makeStream({ id: 's1', url: 'https://cdn.example.com/e1.mkv', filename: 'Show.S01E01.mkv' });
    const stream2 = makeStream({ id: 's2', url: 'https://cdn.example.com/e2.mkv', filename: 'Show.S01E02.mkv' });

    const {
      component,
      postCalls,
      upsertedRequests,
      toastSuccessCalls,
      getRefreshRequestsCalls,
      getRefreshDownloadsCalls,
    } = createSourcePickerHarness({
      context: {
        mediaType: 'series',
        imdbId: 'tt0944947',
        title: 'Show',
        year: '2024',
        posterUrl: 'https://images.example.com/show.jpg',
        episodes: [
          { season: 1, episode: 1, episodeTitle: 'Ep 1' },
          { season: 1, episode: 2, episodeTitle: 'Ep 2' },
        ],
      },
      postResponder: (): BatchDownloadResponse => ({
        downloads: [
          makeDownload({ id: 21, mediaType: 'series', seasonKey: 1, episodeKey: 1, requestId: 91 }),
          makeDownload({ id: 22, mediaType: 'series', seasonKey: 1, episodeKey: 2, requestId: 91 }),
        ],
        requests: [directReq],
      }),
    });

    component.destinationDir.set('/media/tv');
    component.batchRowsBySeason.set({
      1: [
        {
          season: 1,
          episode: 1,
          episodeTitle: 'Ep 1',
          confidence: 'high',
          selectedStream: stream1,
          alternatives: [stream1],
          action: 'download',
          note: '',
          reason: '',
        },
        {
          season: 1,
          episode: 2,
          episodeTitle: 'Ep 2',
          confidence: 'high',
          selectedStream: stream2,
          alternatives: [stream2],
          action: 'download',
          note: '',
          reason: '',
        },
      ],
    });

    await component.submitBatch();

    expect(postCalls.length).toBe(1);
    expect(postCalls[0].path).toBe('/api/downloads');
    const items = (postCalls[0].body as { items: Array<Record<string, unknown>> }).items;
    expect(items.length).toBe(2);
    expect(items.every((item) => item['posterUrl'] === 'https://images.example.com/show.jpg')).toBe(
      true,
    );
    expect(upsertedRequests.map((r) => r.id)).toEqual([91]);
    expect(getRefreshDownloadsCalls()).toBe(1);
    expect(getRefreshRequestsCalls()).toBe(1);
    expect(toastSuccessCalls).toEqual([
      {
        message: 'Queued 2 episode downloads',
        detail: 'Tracked in Requests',
      },
    ]);
  });
});
