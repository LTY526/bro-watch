import '@angular/compiler';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
  signal,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { describe, expect, it } from 'bun:test';
import { ApiService } from '../../core/api.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  DownloadDTO,
  DownloadsListResponse,
  FulfillmentProviderDTO,
  ProviderRetryStrategy,
  ProvidersResponse,
  RetryDownloadPayload,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import type {
  DownloadProviderBadgeInfo,
  DownloadsProviderFilterOption,
} from '../title/external-fulfillment.utils';
import { DownloadsComponent } from './downloads.component';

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
    status: 'failed',
    aria2Gid: null,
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
    downloadedBytes: 0,
    totalBytes: 0,
    speedBytes: 0,
    etaSeconds: null,
    errorMessage: 'HTTP 403 link expired',
    createdBy: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides,
  };
}

function makeProvider(overrides: Partial<FulfillmentProviderDTO>): FulfillmentProviderDTO {
  return {
    id: 'aiostreams',
    displayName: 'AIOStreams',
    shortLabel: 'AIOStreams',
    description: '',
    icon: 'sparkles',
    accentToken: 'cyan',
    showBadge: true,
    order: 10,
    enabled: true,
    configured: true,
    uiKind: 'stream_search',
    retryStrategy: 'auto_refetch_stream',
    supportsTest: true,
    endpoints: {},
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

const DEFAULT_PROVIDERS: FulfillmentProviderDTO[] = [
  makeProvider({
    id: 'aiostreams',
    displayName: 'AIOStreams',
    shortLabel: 'AIOStreams',
    icon: 'sparkles',
    accentToken: 'cyan',
    showBadge: true,
    order: 10,
    uiKind: 'stream_search',
    retryStrategy: 'auto_refetch_stream',
  }),
  makeProvider({
    id: 'openlist',
    displayName: 'OpenList',
    shortLabel: 'OpenList',
    icon: 'cloud',
    accentToken: 'teal',
    showBadge: true,
    order: 20,
    uiKind: 'remote_browser',
    retryStrategy: 'auto_resolve_ref',
  }),
  makeProvider({
    id: 'direct_url',
    displayName: 'Direct URLs',
    shortLabel: 'Direct URL',
    icon: 'link',
    accentToken: 'amber',
    showBadge: true,
    order: 30,
    uiKind: 'url_paste',
    retryStrategy: 'fresh_url_required',
    supportsTest: false,
  }),
];

interface InspectableDownloadsComponent {
  ngOnInit: () => void;
  directRetryTarget: () => DownloadDTO | null;
  directRetryUrl: { set: (v: string) => void };
  directRetryCookie: { set: (v: string) => void };
  directRetrySkipRedirect: { set: (v: boolean) => void };
  directRetryError: () => string | null;
  activeTab: () => 'active' | 'history';
  selectedProvider: () => string;
  providerFilterOptions: () => DownloadsProviderFilterOption[];
  filteredActiveDownloads: () => DownloadDTO[];
  currentDownloads: () => DownloadDTO[];
  historyPage: () => number;
  historyTotal: () => number;
  providerBadge: (dl: DownloadDTO) => string | null;
  providerBadgeInfo: (dl: DownloadDTO) => DownloadProviderBadgeInfo | null;
  retryStrategy: (dl: DownloadDTO) => ProviderRetryStrategy;
  requiresFreshUrlRetry: (dl: DownloadDTO) => boolean;
  retryButtonLabel: (dl: DownloadDTO) => string;
  isExtraFile: (dl: DownloadDTO) => boolean;
  selectTab: (tab: 'active' | 'history') => void;
  selectProviderFilter: (providerId: string) => void;
  onHistoryPageChange: (nextPage: number) => void;
  retry: (dl: DownloadDTO) => Promise<void>;
  statusLabel: (status: DownloadDTO['status']) => string;
  statusTelemetry: (dl: DownloadDTO) => string;
  openDirectRetryModal: (dl: DownloadDTO) => void;
  submitDirectRetry: () => Promise<void>;
}

function createDownloadsHarness(options?: {
  providers?: FulfillmentProviderDTO[];
  activeDownloads?: DownloadDTO[];
  historyResponder?: (params?: Record<string, unknown>) => DownloadsListResponse;
}) {
  const retryCalls: Array<{ id: number; payload: RetryDownloadPayload | undefined }> = [];
  const toastSuccesses: string[] = [];
  const getCalls: Array<{ path: string; params?: Record<string, unknown> }> = [];
  const activeSignal = signal<DownloadDTO[]>(options?.activeDownloads ?? []);

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string, params?: Record<string, unknown>): Promise<T> {
      getCalls.push({ path, params });
      if (path === '/api/providers') {
        const res: ProvidersResponse = {
          providers: options?.providers ?? DEFAULT_PROVIDERS,
          globalLimits: {
            maxConcurrentDownloads: 3,
            downloadSpeedLimit: '0',
            downloadPerFileSpeedLimit: '0',
            downloadSplit: 4,
          },
        };
        return res as T;
      }
      if (path === '/api/downloads') {
        if (options?.historyResponder) {
          return options.historyResponder(params) as T;
        }
        const res: DownloadsListResponse = {
          downloads: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
        };
        return res as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
  };

  const mockStore: Partial<DownloadsStoreService> = {
    activeDownloads: activeSignal,
    connected: signal(true),
    reconnecting: signal(false),
    loadingDownloads: signal(false),
    downloadsHistoryRevision: signal(0),
    refreshDownloads: async () => activeSignal(),
    retryDownload: async (id: number, payload?: RetryDownloadPayload) => {
      retryCalls.push({ id, payload });
      return makeDownload({ id, status: 'queued' });
    },
  };

  const mockToast: Partial<ToastService> = {
    success: (message: string) => {
      toastSuccesses.push(message);
      return 1;
    },
    info: () => 1,
    warning: () => 1,
    error: () => 1,
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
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

  const instance = runInInjectionContext(injector, () => new DownloadsComponent());
  return {
    component: instance as unknown as InspectableDownloadsComponent,
    activeSignal,
    getCalls,
    retryCalls,
    toastSuccesses,
  };
}

describe('DownloadsComponent dynamic provider filtering, badges & metadata-driven retry (T03, V13, V16)', () => {
  it('renders uniform provider badges from metadata (including AIOStreams, custom providers, and unknown historical IDs) and Extra badge (V16)', async () => {
    const customWebdav = makeProvider({
      id: 'webdav',
      displayName: 'NAS WebDAV',
      shortLabel: 'WebDAV',
      icon: 'folder',
      accentToken: 'indigo',
      showBadge: true,
      order: 40,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
    });
    const hiddenBadgeProvider = makeProvider({
      id: 'silent_src',
      shortLabel: 'Silent',
      showBadge: false,
      order: 50,
    });
    const { component } = createDownloadsHarness({
      providers: [...DEFAULT_PROVIDERS, customWebdav, hiddenBadgeProvider],
    });
    component.ngOnInit();
    await Promise.resolve();
    await Promise.resolve();

    expect(component.providerBadge(makeDownload({ sourceProvider: 'openlist' }))).toBe('OpenList');
    expect(component.providerBadge(makeDownload({ sourceProvider: 'direct_url' }))).toBe(
      'Direct URL',
    );
    expect(component.providerBadge(makeDownload({ sourceProvider: 'aiostreams' }))).toBe(
      'AIOStreams',
    );
    expect(component.providerBadgeInfo(makeDownload({ sourceProvider: 'webdav' }))).toEqual({
      providerId: 'webdav',
      label: 'WebDAV',
      iconName: 'lucideFolder',
      badgeClasses: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400',
    });
    expect(component.providerBadge(makeDownload({ sourceProvider: 'silent_src' }))).toBeNull();
    // Unknown historical provider ID falls back cleanly
    expect(component.providerBadgeInfo(makeDownload({ sourceProvider: 'legacy_s3' }))).toEqual({
      providerId: 'legacy_s3',
      label: 'Legacy S3',
      iconName: 'lucideGlobe',
      badgeClasses: 'bg-muted text-muted-foreground',
    });
    expect(component.isExtraFile(makeDownload({ fileRole: 'uncategorized' }))).toBe(true);
    expect(component.isExtraFile(makeDownload({ fileRole: 'video' }))).toBe(false);
  });

  it('filters Active downloads client-side without mutating unfiltered store active count, and refreshes History with sourceProvider + page 1 reset (V13)', async () => {
    const activeItems = [
      makeDownload({ id: 1, status: 'downloading', sourceProvider: 'aiostreams' }),
      makeDownload({ id: 2, status: 'downloading', sourceProvider: 'openlist' }),
      makeDownload({ id: 3, status: 'queued', sourceProvider: 'legacy_ftp' }),
    ];

    const { component, activeSignal, getCalls } = createDownloadsHarness({
      activeDownloads: activeItems,
      historyResponder: (params) => {
        const provider = params?.['sourceProvider'];
        const page = Number(params?.['page'] ?? 1);
        if (provider === 'openlist') {
          return {
            downloads: [makeDownload({ id: 201, status: 'completed', sourceProvider: 'openlist' })],
            pagination: { page, pageSize: 20, total: 1, totalPages: 1 },
          };
        }
        return {
          downloads: [
            makeDownload({ id: 101, status: 'completed', sourceProvider: 'aiostreams' }),
            makeDownload({ id: 201, status: 'completed', sourceProvider: 'openlist' }),
          ],
          pagination: { page, pageSize: 20, total: 42, totalPages: 3 },
        };
      },
    });

    component.ngOnInit();
    await Promise.resolve();
    await Promise.resolve();

    // Filter bar includes all registered providers plus unknown active provider (legacy_ftp)
    expect(
      component.providerFilterOptions().map((o) => ({ id: o.id, count: o.activeCount })),
    ).toEqual([
      { id: 'aiostreams', count: 1 },
      { id: 'openlist', count: 1 },
      { id: 'direct_url', count: 0 },
      { id: 'legacy_ftp', count: 1 },
    ]);
    expect(component.filteredActiveDownloads().length).toBe(3);
    expect(component.historyTotal()).toBe(42);

    // Move History to page 2, then switch back to Active and pick provider 'openlist'
    component.selectTab('history');
    component.onHistoryPageChange(2);
    await Promise.resolve();
    expect(component.historyPage()).toBe(2);

    component.selectTab('active');
    component.selectProviderFilter('openlist');
    await Promise.resolve();
    await Promise.resolve();

    // Active filtered client-side without touching store.activeDownloads() (navbar badge stays unfiltered)
    expect(activeSignal().length).toBe(3);
    expect(component.filteredActiveDownloads().map((d) => d.id)).toEqual([2]);
    // History total refreshed even while viewing Active, with sourceProvider='openlist' and page reset to 1
    expect(component.historyPage()).toBe(1);
    expect(component.historyTotal()).toBe(1);
    const lastDownloadCall = getCalls.filter((c) => c.path === '/api/downloads').pop();
    expect(lastDownloadCall?.params).toEqual({
      status: 'completed,failed,cancelled',
      page: 1,
      pageSize: 20,
      sourceProvider: 'openlist',
    });

    // Switching back to All omits sourceProvider query param
    component.selectProviderFilter('all');
    await Promise.resolve();
    await Promise.resolve();
    const resetCall = getCalls.filter((c) => c.path === '/api/downloads').pop();
    expect(resetCall?.params).toEqual({
      status: 'completed,failed,cancelled',
      page: 1,
      pageSize: 20,
    });
    expect(component.historyTotal()).toBe(42);
  });

  it('drives retry action and button label from provider retryStrategy metadata (V16)', async () => {
    const customPasteProvider = makeProvider({
      id: 'signed_paste',
      displayName: 'Signed Paste',
      shortLabel: 'Signed Paste',
      icon: 'link',
      accentToken: 'amber',
      order: 40,
      uiKind: 'url_paste',
      retryStrategy: 'fresh_url_required',
      supportsTest: false,
    });

    const { component, retryCalls, toastSuccesses } = createDownloadsHarness({
      providers: [...DEFAULT_PROVIDERS, customPasteProvider],
    });
    component.ngOnInit();
    await Promise.resolve();
    await Promise.resolve();

    await component.retry(makeDownload({ id: 11, title: 'JDrama', sourceProvider: 'openlist' }));
    await component.retry(makeDownload({ id: 12, title: 'Movie', sourceProvider: 'aiostreams' }));

    expect(retryCalls).toEqual([
      { id: 11, payload: undefined },
      { id: 12, payload: undefined },
    ]);
    expect(component.directRetryTarget()).toBeNull();
    expect(toastSuccesses[0]).toContain('OpenList');
    expect(toastSuccesses[1]).toContain('fresh stream URL');

    // Synthetic provider with retryStrategy: 'fresh_url_required' opens Fresh URL modal dynamically
    const signedDl = makeDownload({ id: 33, title: 'Custom Clip', sourceProvider: 'signed_paste' });
    expect(component.requiresFreshUrlRetry(signedDl)).toBe(true);
    expect(component.retryButtonLabel(signedDl)).toBe('Retry with Fresh URL');
    await component.retry(signedDl);
    expect(component.directRetryTarget()?.id).toBe(33);
  });

  it('opens Retry with Fresh URL modal for direct_url downloads and submits replacement URL + headers', async () => {
    const { component, retryCalls, toastSuccesses } = createDownloadsHarness();
    const directDl = makeDownload({ id: 25, title: 'Anime EP01', sourceProvider: 'direct_url' });

    await component.retry(directDl);
    expect(retryCalls.length).toBe(0);
    expect(component.directRetryTarget()?.id).toBe(25);

    // Rejects invalid URL before calling API
    component.directRetryUrl.set('ftp://bad.example.com/a.mp4');
    await component.submitDirectRetry();
    expect(retryCalls.length).toBe(0);
    expect(component.directRetryError()).toContain('valid replacement http:// or https:// URL');

    // Submits valid replacement URL + optional headers + skipRedirectResolve
    component.directRetryUrl.set('https://cdn.example.com/fresh-ep01.mp4?token=new');
    component.directRetryCookie.set('BDUSS=fresh');
    component.directRetrySkipRedirect.set(true);
    await component.submitDirectRetry();

    expect(retryCalls).toEqual([
      {
        id: 25,
        payload: {
          url: 'https://cdn.example.com/fresh-ep01.mp4?token=new',
          headers: { Cookie: 'BDUSS=fresh' },
          skipRedirectResolve: true,
        },
      },
    ]);
    expect(component.directRetryTarget()).toBeNull();
    expect(component.activeTab()).toBe('active');
    expect(toastSuccesses[0]).toContain('fresh Direct URL');
  });

  it('displays QUEUING badge and Queuing... telemetry for queued downloads', () => {
    const { component } = createDownloadsHarness();
    const queuedDl = makeDownload({ id: 40, status: 'queued', speedBytes: 0, etaSeconds: null });
    const activeDl = makeDownload({
      id: 41,
      status: 'downloading',
      speedBytes: 0,
      etaSeconds: null,
    });

    expect(component.statusLabel(queuedDl.status)).toBe('QUEUING');
    expect(component.statusTelemetry(queuedDl)).toBe('Queuing...');
    expect(component.statusLabel(activeDl.status)).toBe('DOWNLOADING');
    expect(component.statusTelemetry(activeDl)).toBe('Downloading...');
  });
});
