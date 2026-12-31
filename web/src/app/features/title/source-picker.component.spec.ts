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
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  BatchDownloadResponse,
  DownloadDTO,
  DownloadResponse,
  EpisodeMapResponse,
  FulfillRequestResponse,
  FulfillmentProviderDTO,
  OpenListEntryDTO,
  OpenListListResponse,
  ParsedStreamDTO,
  ProvidersResponse,
  RequestDTO,
  StandaloneExternalSubtitlesResponse,
  StreamsResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import {
  type EditableExternalMapperRow,
  type ExternalMapperSubmissionPlan,
  type ExternalSourceCandidate,
  buildEpisodeMapRequest,
  buildOpenListCandidates,
  mergeMappedEpisodeRows,
  partitionExternalMapperSubmission,
} from './external-fulfillment.utils';
import { OpenListBrowserComponent } from './openlist-browser.component';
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
    sourceProvider: 'aiostreams',
    fileRole: 'video',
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
  providers: () => FulfillmentProviderDTO[];
  availableProviders: () => FulfillmentProviderDTO[];
  activeProvider: () => FulfillmentProviderDTO | null;
  loadingProviders: () => boolean;
  allStreams: { (): ParsedStreamDTO[]; set: (streams: ParsedStreamDTO[]) => void };
  selectedStreamId: { set: (id: string | null) => void };
  destinationDir: { set: (dir: string) => void };
  batchRowsBySeason: { set: (rows: Record<number, BatchReviewRow[]>) => void };
  fallbackReason: { set: (value: string) => void };
  collisionModalMessage: () => string | null;
  selectProviderTab: (providerId: string) => void;
  onExternalFilesSelected: (candidates: ExternalSourceCandidate[]) => void;
  externalCandidates: () => ExternalSourceCandidate[] | null;
  applyZeroSourceExternal: () => Promise<void>;
  applyZeroSourceReject: () => Promise<void>;
  submitSingle: () => Promise<void>;
  submitBatch: () => Promise<void>;
  submitExternalPlan: (plan: ExternalMapperSubmissionPlan) => Promise<void>;
  resolveCollisionAndRetry: (policy: 'suffix' | 'overwrite') => void;
  initializeForContext: (ctx: SourcePickerContext) => Promise<void>;
}

function makeProviderDTO(overrides: Partial<FulfillmentProviderDTO>): FulfillmentProviderDTO {
  return {
    id: 'aiostreams',
    displayName: 'AIOStreams',
    shortLabel: 'AIOStreams',
    description: 'Search cached debrid streams',
    icon: 'sparkles',
    accentToken: 'cyan',
    showBadge: true,
    order: 10,
    enabled: true,
    configured: true,
    uiKind: 'stream_search',
    retryStrategy: 'auto_refetch_stream',
    supportsTest: true,
    endpoints: { browse: null, probe: null, test: '/api/providers/aiostreams/test' },
    configSchema: [],
    config: {},
    secretFields: {},
    downloadLimits: {
      maxConcurrentDownloads: null,
      maxSpeedLimit: null,
      perFileSpeedLimit: null,
      split: null,
    },
    ...overrides,
  };
}

function createSourcePickerHarness(options: {
  context: SourcePickerContext;
  postResponder: (path: string, body: unknown) => unknown;
  getResponder?: (path: string, params?: Record<string, unknown>) => unknown;
}) {
  const getCalls: Array<{ path: string; params?: Record<string, unknown> }> = [];
  const postCalls: Array<{ path: string; body: unknown }> = [];
  const upsertedDownloads: DownloadDTO[] = [];
  const upsertedRequests: RequestDTO[] = [];
  const toastSuccessCalls: Array<{ message: string; detail?: string }> = [];
  const fulfillExternalCalls: Array<{ id: number; payload: unknown }> = [];
  const declineRequestCalls: Array<{ id: number; payload: unknown }> = [];
  let refreshRequestsCalls = 0;
  let refreshDownloadsCalls = 0;

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string, params?: Record<string, unknown>): Promise<T> {
      getCalls.push({ path, params });
      if (options.getResponder) {
        return options.getResponder(path, params) as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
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
    fulfillExternal: async (id: number, payload) => {
      fulfillExternalCalls.push({ id, payload });
      return makeRequest({ id, status: 'available' });
    },
    declineRequest: async (id: number, payload) => {
      declineRequestCalls.push({ id, payload });
      return makeRequest({ id, status: 'declined' });
    },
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
    injector,
    getCalls,
    postCalls,
    upsertedDownloads,
    upsertedRequests,
    toastSuccessCalls,
    fulfillExternalCalls,
    declineRequestCalls,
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
    const stream1 = makeStream({
      id: 's1',
      url: 'https://cdn.example.com/e1.mkv',
      filename: 'Show.S01E01.mkv',
    });
    const stream2 = makeStream({
      id: 's2',
      url: 'https://cdn.example.com/e2.mkv',
      filename: 'Show.S01E02.mkv',
    });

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

describe('SourcePickerComponent external multi-source fulfillment (T03)', () => {
  it('executes Request fulfillment + uncategorized direct download + standalone subtitles in one plan while keeping strict DTO boundaries', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'JDrama',
      year: '2025',
      posterUrl: 'https://images.example.com/jdrama.jpg',
      episodes: [
        { season: 1, episode: 1, episodeTitle: 'Ep 1', requestItemId: 101 },
        { season: 1, episode: 2, episodeTitle: 'Ep 2', requestItemId: 102 },
      ],
      requestId: 10,
      expectedVersion: 5,
    };

    const rows: EditableExternalMapperRow[] = [
      {
        id: 'v1',
        sourceProvider: 'openlist',
        sourceRef: { kind: 'openlist', path: '/quark/JDrama/E01.mp4' },
        filename: 'E01.mp4',
        sizeBytes: 1_200_000_000,
        extension: '.mp4',
        role: 'video',
        season: 1,
        episode: 1,
        rawParsedEpisode: 1,
        subtitleLanguage: null,
        requestItemId: 101,
        confidence: 'high',
        inLibrary: false,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      },
      {
        id: 's1',
        sourceProvider: 'openlist',
        sourceRef: { kind: 'openlist', path: '/quark/JDrama/E01.chs.ass' },
        filename: 'E01.chs.ass',
        sizeBytes: 90_000,
        extension: '.ass',
        role: 'subtitle',
        season: 1,
        episode: 1,
        rawParsedEpisode: 1,
        subtitleLanguage: 'zh-cn',
        requestItemId: 101,
        confidence: 'high',
        inLibrary: false,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      },
      {
        id: 's2',
        sourceProvider: 'openlist',
        sourceRef: { kind: 'openlist', path: '/quark/JDrama/E02.cht.srt' },
        filename: 'E02.cht.srt',
        sizeBytes: 75_000,
        extension: '.srt',
        role: 'subtitle',
        season: 1,
        episode: 2,
        rawParsedEpisode: 2,
        subtitleLanguage: 'zh-tw',
        requestItemId: 102,
        confidence: 'high',
        inLibrary: true,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      },
      {
        id: 'x1',
        sourceProvider: 'openlist',
        sourceRef: { kind: 'openlist', path: '/quark/JDrama/README.txt' },
        filename: 'README.txt',
        sizeBytes: 1024,
        extension: '.txt',
        role: 'uncategorized',
        season: null,
        episode: null,
        rawParsedEpisode: null,
        subtitleLanguage: null,
        requestItemId: null,
        confidence: 'none',
        inLibrary: false,
        alreadyDownloaded: false,
        skipReason: 'uncategorized',
        action: 'download',
      },
    ];

    const plan = partitionExternalMapperSubmission(rows, ctx, {
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      smartNaming: true,
      collisionPolicy: 'error',
    });

    const { component, postCalls, toastSuccessCalls } = createSourcePickerHarness({
      context: ctx,
      postResponder: (path) => {
        if (path === '/api/requests/10/fulfill') {
          const res: FulfillRequestResponse = {
            request: makeRequest({ id: 10, origin: 'request', status: 'downloading' }),
            queuedDownloads: [makeDownload({ id: 301, sourceProvider: 'openlist' })],
          };
          return res;
        }
        if (path === '/api/downloads') {
          const res: DownloadResponse = {
            download: makeDownload({
              id: 302,
              requestId: null,
              sourceProvider: 'openlist',
              fileRole: 'uncategorized',
            }),
          };
          return res;
        }
        if (path === '/api/external/subtitles') {
          const res: StandaloneExternalSubtitlesResponse = {
            results: [
              {
                status: 'saved',
                season: 1,
                episode: 2,
                language: 'zh-tw',
                extension: '.srt',
                matchedExistingVideo: true,
                finalPath: '/media/tv/JDrama (2025)/Season 01/JDrama - S01E02.zh-tw.srt',
              },
            ],
            warnings: [],
          };
          return res;
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    await component.submitExternalPlan(plan);

    expect(postCalls.map((c) => c.path)).toEqual([
      '/api/requests/10/fulfill',
      '/api/downloads',
      '/api/external/subtitles',
    ]);
    expect(toastSuccessCalls[0]?.message).toContain('Queued 2 downloads');
    expect(toastSuccessCalls[0]?.message).toContain('Installed 1 subtitle');
  });

  it('skips POST /api/requests/:id/fulfill when Request mode has only standalone subtitles or extras (V13)', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'JDrama',
      year: '2025',
      posterUrl: null,
      episodes: [{ season: 1, episode: 1, requestItemId: 101 }],
      requestId: 10,
      expectedVersion: 2,
    };

    const rows: EditableExternalMapperRow[] = [
      {
        id: 's1',
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/E01.zh.srt',
        filename: 'E01.zh.srt',
        sizeBytes: 50_000,
        extension: '.srt',
        role: 'subtitle',
        season: 1,
        episode: 1,
        rawParsedEpisode: 1,
        subtitleLanguage: 'zh-cn',
        requestItemId: 101,
        confidence: 'high',
        inLibrary: true,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      },
    ];

    const plan = partitionExternalMapperSubmission(rows, ctx, {
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      smartNaming: true,
      collisionPolicy: 'error',
    });

    const { component, postCalls } = createSourcePickerHarness({
      context: ctx,
      postResponder: (path) => {
        if (path === '/api/external/subtitles') {
          const res: StandaloneExternalSubtitlesResponse = {
            results: [{ status: 'saved', season: 1, episode: 1, language: 'zh-cn' }],
            warnings: [],
          };
          return res;
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    await component.submitExternalPlan(plan);

    expect(postCalls.map((c) => c.path)).toEqual(['/api/external/subtitles']);
  });

  it('handles 409 DESTINATION_EXISTS on external plan and retries remaining step with updated collisionPolicy', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'movie',
      imdbId: 'tt1375666',
      title: 'Inception',
      year: '2010',
      posterUrl: null,
      episodes: [],
    };
    const rows: EditableExternalMapperRow[] = [
      {
        id: 'm1',
        sourceProvider: 'openlist',
        sourceRef: { kind: 'openlist', path: '/baidu/Inception.mkv' },
        filename: 'Inception.mkv',
        sizeBytes: 4_000_000_000,
        extension: '.mkv',
        role: 'video',
        season: null,
        episode: null,
        rawParsedEpisode: null,
        subtitleLanguage: null,
        requestItemId: null,
        confidence: 'high',
        inLibrary: false,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      },
    ];

    const plan = partitionExternalMapperSubmission(rows, ctx, {
      destinationDir: '/media/movies',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
    });

    let attempt = 0;
    const { component, postCalls } = createSourcePickerHarness({
      context: ctx,
      postResponder: (_path, body) => {
        attempt += 1;
        if (attempt === 1) {
          throw new ApiError('File already exists', 409, { code: 'DESTINATION_EXISTS' });
        }
        expect((body as Record<string, unknown>)['collisionPolicy']).toBe('suffix');
        return {
          download: makeDownload({
            id: 401,
            sourceProvider: 'openlist',
            collisionPolicy: 'suffix',
          }),
        } satisfies DownloadResponse;
      },
    });

    await component.submitExternalPlan(plan);
    expect(component.collisionModalMessage()).toBe('File already exists');

    component.resolveCollisionAndRetry('suffix');
    await Promise.resolve();
    await Promise.resolve();

    expect(postCalls.length).toBe(2);
    expect((postCalls[1].body as Record<string, unknown>)['collisionPolicy']).toBe('suffix');
  });

  it('chunks >100 directDownloads and >100 standaloneSubtitles into <=100 backend requests (B2)', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'LongShow',
      year: '2025',
      posterUrl: null,
      episodes: [],
    };

    const videoRows: EditableExternalMapperRow[] = Array.from({ length: 125 }, (_, idx) => ({
      id: `v-${idx + 1}`,
      sourceProvider: 'openlist' as const,
      sourceRef: { kind: 'openlist' as const, path: `/quark/LongShow/E${idx + 1}.mp4` },
      filename: `E${idx + 1}.mp4`,
      sizeBytes: 1_000_000,
      extension: '.mp4',
      role: 'video' as const,
      season: 1,
      episode: idx + 1,
      rawParsedEpisode: idx + 1,
      subtitleLanguage: null,
      requestItemId: null,
      confidence: 'high' as const,
      inLibrary: false,
      alreadyDownloaded: false,
      skipReason: null,
      action: 'download' as const,
    }));

    const standaloneSubRows: EditableExternalMapperRow[] = Array.from(
      { length: 125 },
      (_, idx) => ({
        id: `s-${idx + 1}`,
        sourceProvider: 'openlist' as const,
        sourceRef: { kind: 'openlist' as const, path: `/quark/LongShow/S02E${idx + 1}.srt` },
        filename: `S02E${idx + 1}.srt`,
        sizeBytes: 50_000,
        extension: '.srt',
        role: 'subtitle' as const,
        season: 2,
        episode: idx + 1,
        rawParsedEpisode: idx + 1,
        subtitleLanguage: 'zh-cn',
        requestItemId: null,
        confidence: 'high' as const,
        inLibrary: true,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download' as const,
      }),
    );

    const plan = partitionExternalMapperSubmission([...videoRows, ...standaloneSubRows], ctx, {
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      smartNaming: true,
      collisionPolicy: 'error',
    });

    const { component, postCalls } = createSourcePickerHarness({
      context: ctx,
      postResponder: (path, body) => {
        if (path === '/api/downloads') {
          const items = (body as { items: unknown[] }).items;
          const res: BatchDownloadResponse = {
            downloads: items.map((_, i) => makeDownload({ id: i + 1, sourceProvider: 'openlist' })),
          };
          return res;
        }
        if (path === '/api/external/subtitles') {
          const items = (body as { items: unknown[] }).items;
          const res: StandaloneExternalSubtitlesResponse = {
            results: items.map((_, i) => ({
              status: 'saved',
              season: 2,
              episode: i + 1,
              language: 'zh-cn',
            })),
            warnings: [],
          };
          return res;
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    await component.submitExternalPlan(plan);

    const downloadCalls = postCalls.filter((c) => c.path === '/api/downloads');
    const subtitleCalls = postCalls.filter((c) => c.path === '/api/external/subtitles');
    expect(downloadCalls.map((c) => (c.body as { items: unknown[] }).items.length)).toEqual([
      100, 25,
    ]);
    expect(subtitleCalls.map((c) => (c.body as { items: unknown[] }).items.length)).toEqual([
      100, 25,
    ]);
  });
});

describe('SourcePickerComponent dynamic providers, lazy stream loading & synthetic 4th provider (T03, V14, V15)', () => {
  it('hides disabled/unconfigured providers, defaults to first enabled provider, and never fetches streams until a stream_search provider becomes active (V14)', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'movie',
      imdbId: 'tt1375666',
      title: 'Inception',
      year: '2010',
      posterUrl: null,
      episodes: [],
    };

    const providersPayload: ProvidersResponse = {
      providers: [
        makeProviderDTO({
          id: 'openlist',
          displayName: 'OpenList',
          shortLabel: 'OpenList',
          icon: 'cloud',
          accentToken: 'teal',
          order: 10,
          enabled: true,
          configured: true,
          uiKind: 'remote_browser',
          retryStrategy: 'auto_resolve_ref',
          endpoints: { browse: '/api/providers/openlist/list' },
        }),
        makeProviderDTO({
          id: 'disabled_provider',
          displayName: 'Disabled',
          shortLabel: 'Disabled',
          order: 15,
          enabled: false,
          configured: true,
          uiKind: 'remote_browser',
        }),
        makeProviderDTO({
          id: 'unconfigured_provider',
          displayName: 'Unconfigured',
          shortLabel: 'Unconfigured',
          order: 16,
          enabled: true,
          configured: false,
          uiKind: 'remote_browser',
        }),
        makeProviderDTO({
          id: 'aiostreams',
          displayName: 'AIOStreams',
          shortLabel: 'AIOStreams',
          order: 20,
          enabled: true,
          configured: true,
          uiKind: 'stream_search',
        }),
        makeProviderDTO({
          id: 'direct_url',
          displayName: 'Direct URLs',
          shortLabel: 'Direct URL',
          icon: 'link',
          accentToken: 'amber',
          order: 30,
          enabled: true,
          configured: true,
          uiKind: 'url_paste',
          retryStrategy: 'fresh_url_required',
          supportsTest: false,
          endpoints: { probe: '/api/external/probe-urls' },
        }),
      ],
      globalLimits: {
        maxConcurrentDownloads: 3,
        downloadSpeedLimit: '0',
        downloadPerFileSpeedLimit: '0',
        downloadSplit: 4,
      },
    };

    const { component, getCalls } = createSourcePickerHarness({
      context: ctx,
      getResponder: (path) => {
        if (path === '/api/providers') return providersPayload;
        if (path === '/api/files/roots') return { roots: [] };
        if (path.startsWith('/api/streams/')) {
          return {
            type: 'movie',
            id: 'tt1375666',
            streams: [makeStream()],
          } satisfies StreamsResponse;
        }
        return null;
      },
      postResponder: () => ({}),
    });

    await component.initializeForContext(ctx);

    // Disabled & unconfigured providers are hidden
    expect(component.availableProviders().map((p) => p.id)).toEqual([
      'openlist',
      'aiostreams',
      'direct_url',
    ]);
    // Defaults to first enabled & configured provider (openlist)
    expect(component.activeProvider()?.id).toBe('openlist');
    // Zero /api/streams calls fired when stream_search is not initially active
    expect(getCalls.some((c) => c.path.startsWith('/api/streams/'))).toBe(false);

    // Switching to aiostreams lazily triggers loadAnchorStreams()
    component.selectProviderTab('aiostreams');
    await Promise.resolve();
    await Promise.resolve();
    expect(component.activeProvider()?.id).toBe('aiostreams');
    expect(getCalls.filter((c) => c.path.startsWith('/api/streams/')).length).toBe(1);
    expect(component.allStreams().length).toBe(1);

    // Switching away and back does not redundantly re-fetch for the same context
    component.selectProviderTab('direct_url');
    component.selectProviderTab('aiostreams');
    await Promise.resolve();
    expect(getCalls.filter((c) => c.path.startsWith('/api/streams/')).length).toBe(1);
  });

  it('shows 0-provider state without hitting /api/streams and preserves request fallback actions (V15)', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'movie',
      imdbId: 'tt1375666',
      title: 'Inception',
      year: '2010',
      posterUrl: null,
      episodes: [{ season: -1, episode: -1, requestItemId: 501 }],
      requestId: 50,
      expectedVersion: 3,
    };

    const { component, getCalls, fulfillExternalCalls, declineRequestCalls } =
      createSourcePickerHarness({
        context: ctx,
        getResponder: (path) => {
          if (path === '/api/providers') {
            return {
              providers: [
                makeProviderDTO({ id: 'aiostreams', enabled: false, configured: false }),
                makeProviderDTO({
                  id: 'direct_url',
                  enabled: false,
                  configured: true,
                  uiKind: 'url_paste',
                }),
              ],
              globalLimits: {
                maxConcurrentDownloads: 3,
                downloadSpeedLimit: '0',
                downloadPerFileSpeedLimit: '0',
                downloadSplit: 4,
              },
            } satisfies ProvidersResponse;
          }
          if (path === '/api/files/roots') return { roots: [] };
          return null;
        },
        postResponder: () => ({}),
      });

    await component.initializeForContext(ctx);

    expect(component.availableProviders().length).toBe(0);
    expect(component.activeProvider()).toBeNull();
    expect(getCalls.some((c) => c.path.startsWith('/api/streams/'))).toBe(false);

    // Mark Fulfilled Externally and Reject with Reason remain available for pending requests
    component.fallbackReason.set('Added manually from NAS');
    await component.applyZeroSourceExternal();
    expect(fulfillExternalCalls.length).toBe(1);
    expect(fulfillExternalCalls[0].id).toBe(50);

    component.fallbackReason.set('Not available anywhere');
    await component.applyZeroSourceReject();
    expect(declineRequestCalls.length).toBe(1);
    expect(declineRequestCalls[0].id).toBe(50);
  });

  it('supports a synthetic 4th remote_browser provider (webdav) through Source Picker, browsing, episode mapping, and submission without modifying SourcePickerComponent', async () => {
    const ctx: SourcePickerContext = {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'WebDAV Show',
      year: '2026',
      posterUrl: null,
      episodes: [{ season: 1, episode: 1, episodeTitle: 'Pilot', requestItemId: 901 }],
      requestId: 90,
      expectedVersion: 2,
    };

    const webdavProvider = makeProviderDTO({
      id: 'webdav',
      displayName: 'NAS WebDAV',
      shortLabel: 'WebDAV',
      icon: 'folder',
      accentToken: 'indigo',
      order: 40,
      enabled: true,
      configured: true,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      endpoints: {
        browse: '/api/providers/webdav/list',
        probe: null,
        test: '/api/providers/webdav/test',
      },
    });

    const webdavEntry: OpenListEntryDTO = {
      name: 'WebDAV.Show.S01E01.mkv',
      path: '/tv/WebDAV.Show.S01E01.mkv',
      isDir: false,
      sizeBytes: 1_500_000_000,
      modifiedAt: null,
      extension: '.mkv',
      detectedRole: 'video',
    };

    const { component, injector, getCalls, postCalls } = createSourcePickerHarness({
      context: ctx,
      getResponder: (path) => {
        if (path === '/api/providers') {
          return {
            providers: [
              makeProviderDTO({ id: 'aiostreams', enabled: false, configured: false }),
              webdavProvider,
            ],
            globalLimits: {
              maxConcurrentDownloads: 3,
              downloadSpeedLimit: '0',
              downloadPerFileSpeedLimit: '0',
              downloadSplit: 4,
            },
          } satisfies ProvidersResponse;
        }
        if (path === '/api/files/roots') return { roots: [] };
        return null;
      },
      postResponder: (path) => {
        if (path === '/api/providers/webdav/list') {
          return {
            path: '/',
            parentPath: null,
            total: 1,
            entries: [webdavEntry],
          } satisfies OpenListListResponse;
        }
        if (path === '/api/requests/90/fulfill') {
          return {
            request: makeRequest({ id: 90, status: 'downloading' }),
            queuedDownloads: [makeDownload({ id: 501, sourceProvider: 'webdav' })],
          } satisfies FulfillRequestResponse;
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    });

    // 1. SourcePicker loads dynamic providers and selects synthetic webdav automatically (no /api/streams call)
    await component.initializeForContext(ctx);
    expect(component.availableProviders().map((p) => p.id)).toEqual(['webdav']);
    expect(component.activeProvider()?.id).toBe('webdav');
    expect(getCalls.some((c) => c.path.startsWith('/api/streams/'))).toBe(false);

    // 2. Generalized remote_browser component browses webdav's custom endpoints.browse and emits webdav candidates
    const browserInstance = runInInjectionContext(injector, () => new OpenListBrowserComponent());
    const browserProviderNode = (browserInstance.provider as unknown as Record<symbol, unknown>)[
      SIGNAL
    ];
    signalSetFn(browserProviderNode as never, component.activeProvider()!);
    const emittedCandidates: ExternalSourceCandidate[][] = [];
    browserInstance.proceedToMapper.subscribe((cands) => emittedCandidates.push(cands));

    const browser = browserInstance as unknown as {
      browse: (path: string, refresh: boolean) => Promise<void>;
      entries: () => OpenListEntryDTO[];
      toggleFileSelection: (entry: OpenListEntryDTO) => void;
      proceed: () => void;
    };
    await browser.browse('/', false);
    browser.toggleFileSelection(browser.entries()[0]!);
    browser.proceed();

    expect(emittedCandidates.length).toBe(1);
    const candidates = emittedCandidates[0]!;
    component.onExternalFilesSelected(candidates);
    expect(component.externalCandidates()).toEqual(
      buildOpenListCandidates([webdavEntry], 'webdav'),
    );

    // 3. Episode Mapper maps and partitions candidates preserving sourceProvider & sourceRef.kind = 'webdav'
    const mapReq = buildEpisodeMapRequest(ctx, candidates, { seasonHint: 1 });
    expect(mapReq.files.length).toBe(1);
    const mapRes: EpisodeMapResponse = {
      mediaType: 'series',
      imdbId: 'tt1234567',
      seasonHint: 1,
      episodeOffset: 0,
      items: [
        {
          id: candidates[0]!.id,
          filename: webdavEntry.name,
          sizeBytes: webdavEntry.sizeBytes,
          extension: '.mkv',
          role: 'video',
          season: 1,
          episode: 1,
          rawParsedEpisode: 1,
          subtitleLanguage: null,
          requestItemId: 901,
          confidence: 'high',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
      ],
    };
    const mappedRows = mergeMappedEpisodeRows(candidates, mapRes);
    const plan = partitionExternalMapperSubmission(mappedRows, ctx, {
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      smartNaming: true,
      collisionPolicy: 'error',
    });
    expect(plan.errors).toEqual([]);

    // 4. SourcePicker submits the plan cleanly with webdav sourceProvider & sourceRef
    await component.submitExternalPlan(plan);
    expect(postCalls.map((c) => c.path)).toEqual([
      '/api/providers/webdav/list',
      '/api/requests/90/fulfill',
    ]);
    const fulfillBody = postCalls[1].body as {
      dispositions: Array<{
        stream?: { sourceProvider?: string; sourceRef?: { kind: string; path: string } };
      }>;
    };
    expect(fulfillBody.dispositions[0].stream?.sourceProvider).toBe('webdav');
    expect(fulfillBody.dispositions[0].stream?.sourceRef).toEqual({
      kind: 'webdav',
      path: '/tv/WebDAV.Show.S01E01.mkv',
    });
  });
});
