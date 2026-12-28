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
  MediaRootsResponse,
  OpenListDownloadMode,
  OpenListTestResult,
  PublicSettings,
  SettingsResponse,
  UpdateSettingsPayload,
} from '../../core/models';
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

interface InspectableSettings {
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
  openlistEnabled: () => boolean;
  openlistUrl: () => string;
  openlistTokenInput: () => string;
  clearOpenlistToken: () => boolean;
  openlistDownloadMode: () => OpenListDownloadMode;
  openlistError: () => string | null;
  savingOpenlist: () => boolean;
  testingOpenlist: () => boolean;
  openlistTestResult: () => OpenListTestResult | null;
  onOpenlistEnabledChange: (enabled: boolean) => void;
  onOpenlistUrlInput: (event: Event) => void;
  onOpenlistTokenInput: (event: Event) => void;
  onClearOpenlistTokenToggle: (event: Event) => void;
  selectOpenlistDownloadMode: (mode: OpenListDownloadMode) => void;
  saveOpenlistSettings: () => Promise<void>;
  testOpenlist: () => Promise<void>;
}

function createSettingsHarness(options: {
  initialSettings?: PublicSettings;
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

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string): Promise<T> {
      getCalls.push(path);
      if (path === '/api/settings') {
        return { settings: currentSettings } as T;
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
        const patch = body as UpdateSettingsPayload;
        let nextHasOpenlistToken = currentSettings.hasOpenlistToken;
        if (patch.clearOpenlistToken) {
          nextHasOpenlistToken = false;
        } else if (typeof patch.openlistToken === 'string' && patch.openlistToken.trim().length > 0) {
          nextHasOpenlistToken = true;
        }
        const nextOpenlistUrl =
          patch.openlistUrl !== undefined
            ? patch.openlistUrl
              ? patch.openlistUrl.trim().replace(/\/+$/, '')
              : null
            : currentSettings.openlistUrl;
        currentSettings = {
          ...currentSettings,
          ...(body as Partial<PublicSettings>),
          openlistUrl: nextOpenlistUrl,
          hasOpenlistToken: nextHasOpenlistToken,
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

    // Add via Browse Folder action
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

    // Add empty row, then browse into it — blank label and default placeholder id auto-fill
    component.addEmptyRoot();
    component.openFolderBrowserForRow(1);
    component.onLibraryRootFolderSelected('/media/rclone/tv');

    expect(component.libraryRoots()[1]).toEqual({
      id: 'tv',
      label: 'Tv',
      containerPath: '/media/rclone/tv',
      jellyfinPath: '',
    });

    // Save refreshes GET /api/files/roots immediately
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

function fakeInputEvent(value: string): Event {
  return { target: { value } } as unknown as Event;
}

function fakeCheckboxEvent(checked: boolean): Event {
  return { target: { checked } } as unknown as Event;
}

describe('SettingsComponent OpenList Settings & Test Connection (T02)', () => {
  it('hydrates OpenList fields from GET /api/settings, preserves saved token on blank save, and handles write-only set/clear transitions', async () => {
    const { component, putPayloads, toastSuccesses } = createSettingsHarness({
      initialSettings: makePublicSettings({
        openlistEnabled: true,
        openlistUrl: 'http://192.168.1.50:5244',
        hasOpenlistToken: true,
        openlistDownloadMode: 'proxy',
      }),
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
    });

    await component.loadAll();

    expect(component.openlistEnabled()).toBe(true);
    expect(component.openlistUrl()).toBe('http://192.168.1.50:5244');
    expect(component.openlistTokenInput()).toBe('');
    expect(component.clearOpenlistToken()).toBe(false);
    expect(component.openlistDownloadMode()).toBe('proxy');

    // Switch mode to direct without touching token -> blank token omitted, stored token preserved
    component.selectOpenlistDownloadMode('direct');
    component.onOpenlistUrlInput(fakeInputEvent('  http://192.168.1.50:5244/  '));
    await component.saveOpenlistSettings();

    expect(putPayloads.at(-1)).toEqual({
      openlistEnabled: true,
      openlistUrl: 'http://192.168.1.50:5244',
      openlistDownloadMode: 'direct',
    });
    expect(component.settings()?.hasOpenlistToken).toBe(true);
    expect(component.openlistDownloadMode()).toBe('direct');
    expect(toastSuccesses).toContain('OpenList settings saved');

    // Enter a token, then toggle Clear saved token -> input cleared and clearOpenlistToken sent exclusively
    component.onOpenlistTokenInput(fakeInputEvent('temp-token'));
    expect(component.openlistTokenInput()).toBe('temp-token');
    component.onClearOpenlistTokenToggle(fakeCheckboxEvent(true));
    expect(component.clearOpenlistToken()).toBe(true);
    expect(component.openlistTokenInput()).toBe('');

    await component.saveOpenlistSettings();
    expect(putPayloads.at(-1)).toEqual({
      openlistEnabled: true,
      openlistUrl: 'http://192.168.1.50:5244',
      clearOpenlistToken: true,
      openlistDownloadMode: 'direct',
    });
    expect(component.settings()?.hasOpenlistToken).toBe(false);
    expect(component.clearOpenlistToken()).toBe(false);

    // Typing a new token resets clearOpenlistToken and clears write-only input after save
    component.onClearOpenlistTokenToggle(fakeCheckboxEvent(true));
    component.onOpenlistTokenInput(fakeInputEvent('  alist-fresh-token  '));
    expect(component.clearOpenlistToken()).toBe(false);

    await component.saveOpenlistSettings();
    expect(putPayloads.at(-1)).toEqual({
      openlistEnabled: true,
      openlistUrl: 'http://192.168.1.50:5244',
      openlistToken: 'alist-fresh-token',
      openlistDownloadMode: 'direct',
    });
    expect(component.settings()?.hasOpenlistToken).toBe(true);
    expect(component.openlistTokenInput()).toBe('');
  });

  it('validates OpenList URL before calling PUT /api/settings or POST /api/settings/test-openlist', async () => {
    const { component, putPayloads, postCalls } = createSettingsHarness({
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
    });

    await component.loadAll();

    // Enabling OpenList with blank URL fails client-side validation
    component.onOpenlistEnabledChange(true);
    await component.saveOpenlistSettings();
    expect(component.openlistError()).toContain('OpenList Base URL is required');
    expect(putPayloads.length).toBe(0);

    // Invalid URL scheme fails both save and test without network calls
    component.onOpenlistUrlInput(fakeInputEvent('ftp://192.168.1.50:5244'));
    await component.saveOpenlistSettings();
    expect(component.openlistError()).toContain('http:// or https://');
    expect(putPayloads.length).toBe(0);

    await component.testOpenlist();
    expect(component.openlistError()).toContain('http:// or https://');
    expect(postCalls.length).toBe(0);
  });

  it('calls POST /api/settings/test-openlist with unsaved draft overrides and renders drives or error', async () => {
    let mode: 'ok' | 'fail' | 'throw' = 'ok';
    const { component, postCalls } = createSettingsHarness({
      initialSettings: makePublicSettings({
        openlistEnabled: false,
        openlistUrl: 'http://old.local:5244',
        hasOpenlistToken: true,
      }),
      rootsResponses: [{ roots: [], mode: 'explicit', browseFilesystemAllowed: false }],
      postHandler: async (path) => {
        if (path !== '/api/settings/test-openlist') {
          throw new Error(`Unexpected POST ${path}`);
        }
        if (mode === 'ok') {
          return {
            ok: true,
            drives: [
              { name: 'baidu', path: '/baidu' },
              { name: 'quark', path: '/quark' },
            ],
          } satisfies OpenListTestResult;
        }
        if (mode === 'fail') {
          return {
            ok: false,
            error: 'OpenList authentication failed (HTTP 401)',
          } satisfies OpenListTestResult;
        }
        throw new ApiError('OpenList unreachable', 502);
      },
    });

    await component.loadAll();

    // Test with unsaved URL + unsaved token
    component.onOpenlistUrlInput(fakeInputEvent('http://192.168.1.50:5244/'));
    component.onOpenlistTokenInput(fakeInputEvent('  draft-admin-token  '));
    await component.testOpenlist();

    expect(component.testingOpenlist()).toBe(false);
    expect(postCalls.at(-1)).toEqual({
      path: '/api/settings/test-openlist',
      body: {
        openlistUrl: 'http://192.168.1.50:5244',
        openlistToken: 'draft-admin-token',
      },
    });
    expect(component.openlistTestResult()).toEqual({
      ok: true,
      drives: [
        { name: 'baidu', path: '/baidu' },
        { name: 'quark', path: '/quark' },
      ],
    });

    // Editing URL clears stale test result
    component.onOpenlistUrlInput(fakeInputEvent('http://192.168.1.51:5244'));
    expect(component.openlistTestResult()).toBeNull();

    // Test with Clear saved token checked -> sends clearOpenlistToken: true and captures error result
    mode = 'fail';
    component.onClearOpenlistTokenToggle(fakeCheckboxEvent(true));
    await component.testOpenlist();

    expect(postCalls.at(-1)).toEqual({
      path: '/api/settings/test-openlist',
      body: {
        openlistUrl: 'http://192.168.1.51:5244',
        clearOpenlistToken: true,
      },
    });
    expect(component.openlistTestResult()).toEqual({
      ok: false,
      error: 'OpenList authentication failed (HTTP 401)',
    });

    // Thrown ApiError is captured cleanly
    mode = 'throw';
    await component.testOpenlist();
    expect(component.testingOpenlist()).toBe(false);
    expect(component.openlistTestResult()).toEqual({
      ok: false,
      error: 'OpenList unreachable',
    });
  });
});
