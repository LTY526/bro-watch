import '@angular/compiler';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
} from '@angular/core';
import { describe, expect, it } from 'bun:test';
import { ApiError, ApiService } from '../../core/api.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  FulfillmentProviderDTO,
  MediaRootsResponse,
  ProviderGlobalLimitsDTO,
  ProvidersResponse,
  PublicSettings,
  SettingsResponse,
} from '../../core/models';
import type { ProviderOverrideSummaryItem } from '../../core/provider-settings.utils';
import type { LibraryRootDraft } from '../../core/settings-payload';
import { ToastService } from '../../core/toast.service';
import { SettingsComponent } from './settings.component';

function makePublicSettings(overrides: Partial<PublicSettings> = {}): PublicSettings {
  return {
    hasAIOStreamsUrl: false,
    aiostreamsHostHint: null,
    jellyfinEnabled: false,
    jellyfinUrl: null,
    hasJellyfinApiKey: false,
    jellyfinNamingEnabled: true,
    jellyfinExcludedLibraryIds: [],
    jellyfinExcludedTags: [],
    libraryRoots: [],
    maxConcurrentDownloads: 3,
    downloadSplit: 16,
    downloadSpeedLimit: '0',
    downloadPerFileSpeedLimit: '0',
    cachedOnlyDefault: true,
    creditsEnabled: true,
    defaultDailyCredits: 5,
    serverTimezone: 'UTC',
    emailEnabled: false,
    emailProvider: 'resend',
    emailFromAddress: null,
    emailFromName: 'bro-watch',
    hasResendApiKey: false,
    smtpHost: null,
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: null,
    hasSmtpPassword: false,
    adminEmailRecipients: [],
    adminDigest: {
      mode: 'debounce',
      debounceMinutes: 10,
      maxWaitMinutes: 60,
      intervalHours: 4,
      dailyTime: '09:00',
    },
    userDigest: {
      mode: 'debounce',
      debounceMinutes: 5,
      maxWaitMinutes: 30,
      intervalHours: 4,
      dailyTime: '09:00',
    },
    suppressEmailIfReadInApp: true,
    notifyAdminOnDownloadFailed: false,
    hasOpensubtitlesApiKey: false,
    opensubtitlesUsername: null,
    hasOpensubtitlesPassword: false,
    subtitlePreferredLanguages: ['en'],
    openlistEnabled: false,
    openlistUrl: null,
    hasOpenlistToken: false,
    openlistDownloadMode: 'proxy',
    ...overrides,
  };
}

function makeDefaultProviders(): FulfillmentProviderDTO[] {
  return [
    {
      id: 'aiostreams',
      displayName: 'AIOStreams',
      shortLabel: 'AIOStreams',
      description: 'Search cached debrid streams.',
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
      configSchema: [
        {
          key: 'manifestUrl',
          label: 'Manifest URL',
          type: 'url',
          sensitive: true,
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 2048,
        },
        {
          key: 'cachedOnlyDefault',
          label: 'Prefer Cached Streams by Default',
          type: 'boolean',
          defaultValue: true,
        },
      ],
      config: { cachedOnlyDefault: true },
      secretFields: { manifestUrl: { hasValue: true, hint: 'addon.example.com' } },
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    },
    {
      id: 'openlist',
      displayName: 'OpenList',
      shortLabel: 'OpenList',
      description: 'Browse mounted cloud drives.',
      icon: 'cloud',
      accentToken: 'teal',
      showBadge: true,
      order: 20,
      enabled: true,
      configured: true,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      supportsTest: true,
      endpoints: {
        browse: '/api/providers/openlist/list',
        probe: null,
        test: '/api/providers/openlist/test',
      },
      configSchema: [
        {
          key: 'url',
          label: 'Server URL',
          type: 'url',
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 512,
        },
        {
          key: 'token',
          label: 'API Token',
          type: 'secret',
          sensitive: true,
          maxLength: 512,
        },
        {
          key: 'downloadMode',
          label: 'Download Mode',
          type: 'select',
          defaultValue: 'proxy',
          options: [
            { value: 'proxy', label: 'Proxy (/p/)' },
            { value: 'direct', label: 'Direct (raw_url)' },
          ],
        },
      ],
      config: { url: 'http://192.168.1.50:5244', downloadMode: 'proxy' },
      secretFields: { token: { hasValue: true, hint: null } },
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '20M',
        perFileSpeedLimit: null,
        split: 4,
      },
    },
    {
      id: 'direct_url',
      displayName: 'Direct URLs',
      shortLabel: 'Direct URL',
      description: 'Paste direct HTTP(S) media links.',
      icon: 'link',
      accentToken: 'amber',
      showBadge: true,
      order: 30,
      enabled: true,
      configured: true,
      uiKind: 'url_paste',
      retryStrategy: 'fresh_url_required',
      supportsTest: false,
      endpoints: { browse: null, probe: '/api/external/probe-urls', test: null },
      configSchema: [],
      config: {},
      secretFields: {},
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    },
  ];
}

interface InspectableSettings {
  activeTab: () => string;
  providers: () => FulfillmentProviderDTO[];
  providersError: () => string | null;
  configuredProvidersCount: () => number;
  providerOverrides: () => ProviderOverrideSummaryItem[];
  providerGlobalLimits: () => ProviderGlobalLimitsDTO | null;
  focusedProviderId: () => string | null;
  onTabActivated: (tab: string) => void;
  onProviderUpdated: (updated: FulfillmentProviderDTO) => void;
  jumpToProvider: (providerId: string) => void;
  loadProviders: () => Promise<void>;
  detectedRoots: () => Array<{ path: string; exists: boolean; writable: boolean }>;
  mediaRootsMode: () => 'explicit' | 'dynamic';
  browseFilesystemAllowed: () => boolean;
  folderBrowseScope: () => 'roots' | 'filesystem';
  libraryRoots: () => LibraryRootDraft[];
  maxConcurrentDownloads: () => number;
  downloadSplit: () => number;
  loadAll: () => Promise<void>;
  addEmptyRoot: () => void;
  openFolderBrowserForAdd: () => void;
  openFolderBrowserForRow: (index: number) => void;
  onLibraryRootFolderSelected: (pickedPath: string) => void;
  onMaxConcurrentDownloadsInput: (value: number) => void;
  onDownloadSplitInput: (value: number) => void;
  saveStorageSettings: () => Promise<void>;
  saveDownloaderSettings: () => Promise<void>;
  jellyfinUrl: { (): string; set: (v: string) => void };
  jellyfinApiKeyInput: { (): string; set: (v: string) => void };
  refreshingJellyfin: () => boolean;
  refreshJellyfinLibrary: () => Promise<void>;
  settings: () => PublicSettings | null;
}

function createSettingsHarness(options: {
  initialSettings?: PublicSettings;
  providersResponse?: ProvidersResponse | Error;
  rootsResponses: MediaRootsResponse[];
  postHandler?: (path: string, body: unknown) => Promise<unknown>;
}) {
  const getCalls: string[] = [];
  const putPayloads: unknown[] = [];
  const postCalls: Array<{ path: string; body: unknown }> = [];
  const toastSuccesses: string[] = [];
  const toastErrors: string[] = [];
  let rootsIndex = 0;
  let currentSettings = options.initialSettings ?? makePublicSettings();

  const defaultProvidersResponse: ProvidersResponse = {
    providers: makeDefaultProviders(),
    globalLimits: {
      maxConcurrentDownloads: currentSettings.maxConcurrentDownloads,
      downloadSpeedLimit: currentSettings.downloadSpeedLimit,
      downloadPerFileSpeedLimit: currentSettings.downloadPerFileSpeedLimit ?? '0',
      downloadSplit: currentSettings.downloadSplit,
    },
  };

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string): Promise<T> {
      getCalls.push(path);
      if (path === '/api/settings') {
        return { settings: currentSettings } as T;
      }
      if (path === '/api/providers') {
        if (options.providersResponse instanceof Error) {
          throw options.providersResponse;
        }
        return (options.providersResponse ?? defaultProvidersResponse) as T;
      }
      if (path === '/api/files/roots') {
        const res =
          options.rootsResponses[Math.min(rootsIndex, options.rootsResponses.length - 1)];
        rootsIndex += 1;
        return res as T;
      }
      if (path === '/api/me/notification-targets') {
        return { targets: [], maxPerChannel: 5 } as T;
      }
      if (path === '/api/outbox') {
        return { jobs: [] } as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
    async put<T>(path: string, body: unknown): Promise<T> {
      if (path === '/api/settings') {
        putPayloads.push(body);
        currentSettings = {
          ...currentSettings,
          ...(body as Partial<PublicSettings>),
        };
        const res: SettingsResponse = { settings: currentSettings };
        return res as T;
      }
      throw new Error(`Unexpected PUT ${path}`);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      postCalls.push({ path, body });
      if (options.postHandler) {
        return (await options.postHandler(path, body)) as T;
      }
      return { ok: true } as T;
    },
  };

  const mockToast: Partial<ToastService> = {
    success: (msg: string) => {
      toastSuccesses.push(msg);
      return 1;
    },
    error: (msg: string) => {
      toastErrors.push(msg);
      return 1;
    },
    warning: () => 1,
    info: () => 1,
  };

  const mockDownloadsStore: Partial<DownloadsStoreService> = {
    refreshCredits: async () => null,
    applyEmailConfigEnabled: () => {},
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
      { provide: ToastService, useValue: mockToast },
      { provide: DownloadsStoreService, useValue: mockDownloadsStore },
    ],
    null as unknown as EnvironmentInjector,
  );

  const instance = runInInjectionContext(injector, () => new SettingsComponent());
  const component = instance as unknown as InspectableSettings;

  return { component, getCalls, putPayloads, postCalls, toastSuccesses, toastErrors };
}

describe('SettingsComponent Library Root picker and Downloader concurrency (T03)', () => {
  it('tracks mode/browseFilesystemAllowed, picks folders into new/existing rows with auto-slugging, and refreshes GET /api/files/roots after saveStorageSettings()', async () => {
    const { component, getCalls, putPayloads } = createSettingsHarness({
      rootsResponses: [
        { roots: [], mode: 'dynamic', browseFilesystemAllowed: true },
        {
          roots: [
            { path: '/media/rclone/movies', exists: true, writable: true },
            { path: '/media/rclone/tv', exists: true, writable: true },
          ],
          mode: 'dynamic',
          browseFilesystemAllowed: true,
        },
      ],
    });

    await component.loadAll();

    expect(component.mediaRootsMode()).toBe('dynamic');
    expect(component.browseFilesystemAllowed()).toBe(true);
    expect(component.folderBrowseScope()).toBe('filesystem');

    component.openFolderBrowserForAdd();
    component.onLibraryRootFolderSelected('/media/rclone/movies');

    expect(component.libraryRoots()).toEqual([
      {
        id: 'movies',
        label: 'Movies',
        containerPath: '/media/rclone/movies',
        jellyfinPath: '',
      },
    ]);

    component.addEmptyRoot();
    component.openFolderBrowserForRow(1);
    component.onLibraryRootFolderSelected('/media/rclone/tv');

    expect(component.libraryRoots()[1]).toEqual({
      id: 'tv',
      label: 'Tv',
      containerPath: '/media/rclone/tv',
      jellyfinPath: '',
    });

    const rootsCallsBeforeSave = getCalls.filter((p) => p === '/api/files/roots').length;
    await component.saveStorageSettings();
    const rootsCallsAfterSave = getCalls.filter((p) => p === '/api/files/roots').length;

    expect(putPayloads.length).toBe(1);
    expect(rootsCallsAfterSave).toBe(rootsCallsBeforeSave + 1);
    expect(component.detectedRoots().map((r) => r.path)).toEqual([
      '/media/rclone/movies',
      '/media/rclone/tv',
    ]);
  });

  it('clamps Downloader Concurrency & Connections inputs cleanly to 1-16 and saves unchanged payload shape', async () => {
    const { component, putPayloads } = createSettingsHarness({
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
    });

    await component.loadAll();

    expect(component.mediaRootsMode()).toBe('explicit');
    expect(component.browseFilesystemAllowed()).toBe(false);
    expect(component.folderBrowseScope()).toBe('roots');

    component.onMaxConcurrentDownloadsInput(0);
    expect(component.maxConcurrentDownloads()).toBe(1);
    component.onMaxConcurrentDownloadsInput(99);
    expect(component.maxConcurrentDownloads()).toBe(16);
    component.onMaxConcurrentDownloadsInput(6);
    expect(component.maxConcurrentDownloads()).toBe(6);

    component.onDownloadSplitInput(-4);
    expect(component.downloadSplit()).toBe(1);
    component.onDownloadSplitInput(32);
    expect(component.downloadSplit()).toBe(16);
    component.onDownloadSplitInput(8);
    expect(component.downloadSplit()).toBe(8);

    await component.saveDownloaderSettings();
    expect(putPayloads.at(-1)).toEqual({
      maxConcurrentDownloads: 6,
      downloadSplit: 8,
      downloadSpeedLimit: '0',
      downloadPerFileSpeedLimit: '0',
    });
    expect(component.providerGlobalLimits()).toEqual({
      maxConcurrentDownloads: 6,
      downloadSpeedLimit: '0',
      downloadPerFileSpeedLimit: '0',
      downloadSplit: 8,
    });
  });

  it('defaults omitted mode/browseFilesystemAllowed to explicit roots mode and allows browsing configured roots', async () => {
    const { component } = createSettingsHarness({
      rootsResponses: [
        {
          roots: [{ path: '/media/movies', exists: true, writable: true }],
        },
      ],
    });

    await component.loadAll();

    expect(component.mediaRootsMode()).toBe('explicit');
    expect(component.browseFilesystemAllowed()).toBe(false);
    expect(component.folderBrowseScope()).toBe('roots');

    component.openFolderBrowserForAdd();
    component.onLibraryRootFolderSelected('/media/movies/4k');
    expect(component.libraryRoots()).toEqual([
      {
        id: '4k',
        label: '4k',
        containerPath: '/media/movies/4k',
        jellyfinPath: '',
      },
    ]);
  });

  it('triggers on-demand Jellyfin library refresh via POST /api/jellyfin/refresh and shows success/error toasts', async () => {
    let shouldFail = false;
    const { component, postCalls, toastSuccesses, toastErrors } = createSettingsHarness({
      initialSettings: makePublicSettings({
        jellyfinEnabled: true,
        jellyfinUrl: 'http://jellyfin.local:8096',
        hasJellyfinApiKey: true,
      }),
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
      postHandler: async (path) => {
        if (path === '/api/jellyfin/refresh' && shouldFail) {
          throw new Error('Refresh failed');
        }
        return { ok: true };
      },
    });

    await component.loadAll();
    await component.refreshJellyfinLibrary();

    expect(component.refreshingJellyfin()).toBe(false);
    expect(postCalls).toEqual([
      { path: '/api/jellyfin/refresh', body: { jellyfinUrl: 'http://jellyfin.local:8096' } },
    ]);
    expect(toastSuccesses).toContain('Jellyfin library refresh triggered');

    shouldFail = true;
    await component.refreshJellyfinLibrary();
    expect(component.refreshingJellyfin()).toBe(false);
    expect(toastErrors).toContain('Failed to trigger Jellyfin library refresh');
  });
});

describe('SettingsComponent Dynamic Providers Tab & Downloader Overrides Summary (T02)', () => {
  it('defaults to Providers tab, loads and sorts providers from GET /api/providers, and computes Per-Provider Overrides summary with jump links', async () => {
    const unsortedProviders = [
      ...makeDefaultProviders().reverse(),
      {
        id: 'synthetic_drive',
        displayName: 'Synthetic Drive',
        shortLabel: 'Synthetic',
        description: 'Arbitrary 4th provider returned by GET /api/providers.',
        icon: 'folder',
        accentToken: 'indigo',
        showBadge: true,
        order: 40,
        enabled: true,
        configured: true,
        uiKind: 'remote_browser' as const,
        retryStrategy: 'auto_resolve_ref' as const,
        supportsTest: true,
        endpoints: {
          browse: '/api/providers/synthetic_drive/list',
          probe: null,
          test: '/api/providers/synthetic_drive/test',
        },
        configSchema: [],
        config: {},
        secretFields: {},
        downloadLimits: {
          maxConcurrentDownloads: 1,
          maxSpeedLimit: '15M',
          perFileSpeedLimit: '0',
          split: null,
        },
      },
    ];

    const { component, getCalls } = createSettingsHarness({
      providersResponse: {
        providers: unsortedProviders,
        globalLimits: {
          maxConcurrentDownloads: 3,
          downloadSpeedLimit: '50M',
          downloadPerFileSpeedLimit: '25M',
          downloadSplit: 16,
        },
      },
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
    });

    expect(component.activeTab()).toBe('providers');
    await component.loadAll();

    expect(getCalls).toContain('/api/providers');
    expect(component.providers().map((p) => p.id)).toEqual([
      'aiostreams',
      'openlist',
      'direct_url',
      'synthetic_drive',
    ]);
    expect(component.configuredProvidersCount()).toBe(4);

    // Only OpenList and Synthetic Drive have custom overrides
    expect(component.providerOverrides()).toEqual([
      {
        id: 'openlist',
        displayName: 'OpenList',
        shortLabel: 'OpenList',
        icon: 'cloud',
        accentToken: 'teal',
        enabled: true,
        configured: true,
        chips: ['Max 2 active', 'Total 20 MB/s', 'Split 4'],
      },
      {
        id: 'synthetic_drive',
        displayName: 'Synthetic Drive',
        shortLabel: 'Synthetic',
        icon: 'folder',
        accentToken: 'indigo',
        enabled: true,
        configured: true,
        chips: ['Max 1 active', 'Total 15 MB/s', 'Per-file Unlimited'],
      },
    ]);

    // Switching to Downloader tab and clicking jumpToProvider switches back to Providers and focuses that provider
    component.onTabActivated('downloader');
    expect(component.activeTab()).toBe('downloader');
    expect(component.focusedProviderId()).toBeNull();

    component.jumpToProvider('synthetic_drive');
    expect(component.activeTab()).toBe('providers');
    expect(component.focusedProviderId()).toBe('synthetic_drive');

    // Updating a provider in place updates the Per-Provider Overrides summary immediately
    const updatedDirect = {
      ...component.providers().find((p) => p.id === 'direct_url')!,
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '10M',
        perFileSpeedLimit: null,
        split: null,
      },
    };
    component.onProviderUpdated(updatedDirect);
    expect(component.providerOverrides().map((o) => o.id)).toEqual([
      'openlist',
      'direct_url',
      'synthetic_drive',
    ]);
  });

  it('keeps other Settings tabs usable when GET /api/providers fails and surfaces providersError cleanly', async () => {
    const { component } = createSettingsHarness({
      providersResponse: new ApiError('Providers registry unavailable', 503),
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
    });

    await component.loadAll();

    expect(component.settings() !== null).toBe(true);
    expect(component.providers()).toEqual([]);
    expect(component.providersError()).toBe('Providers registry unavailable');
  });
});
