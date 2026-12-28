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
import type { DownloadDTO, DownloadsListResponse, RetryDownloadPayload } from '../../core/models';
import { ToastService } from '../../core/toast.service';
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

interface InspectableDownloadsComponent {
  directRetryTarget: () => DownloadDTO | null;
  directRetryUrl: { set: (v: string) => void };
  directRetryCookie: { set: (v: string) => void };
  directRetrySkipRedirect: { set: (v: boolean) => void };
  directRetryError: () => string | null;
  activeTab: () => 'active' | 'history';
  providerBadge: (dl: DownloadDTO) => 'OpenList' | 'Direct URL' | null;
  isExtraFile: (dl: DownloadDTO) => boolean;
  retry: (dl: DownloadDTO) => Promise<void>;
  openDirectRetryModal: (dl: DownloadDTO) => void;
  submitDirectRetry: () => Promise<void>;
}

function createDownloadsHarness() {
  const retryCalls: Array<{ id: number; payload: RetryDownloadPayload | undefined }> = [];
  const toastSuccesses: string[] = [];

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string): Promise<T> {
      if (path === '/api/downloads') {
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
    activeDownloads: signal<DownloadDTO[]>([]),
    connected: signal(true),
    reconnecting: signal(false),
    loadingDownloads: signal(false),
    downloadsHistoryRevision: signal(0),
    refreshDownloads: async () => [],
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
    retryCalls,
    toastSuccesses,
  };
}

describe('DownloadsComponent multi-source badges & Direct URL retry (T03)', () => {
  it('renders provider and Extra badges accurately for OpenList, Direct URL, and uncategorized rows', () => {
    const { component } = createDownloadsHarness();

    expect(component.providerBadge(makeDownload({ sourceProvider: 'openlist' }))).toBe('OpenList');
    expect(component.providerBadge(makeDownload({ sourceProvider: 'direct_url' }))).toBe('Direct URL');
    expect(component.providerBadge(makeDownload({ sourceProvider: 'aiostreams' }))).toBeNull();
    expect(component.isExtraFile(makeDownload({ fileRole: 'uncategorized' }))).toBe(true);
    expect(component.isExtraFile(makeDownload({ fileRole: 'video' }))).toBe(false);
  });

  it('uses one-click empty-body retry for OpenList and AIOStreams downloads', async () => {
    const { component, retryCalls, toastSuccesses } = createDownloadsHarness();

    await component.retry(makeDownload({ id: 11, title: 'JDrama', sourceProvider: 'openlist' }));
    await component.retry(makeDownload({ id: 12, title: 'Movie', sourceProvider: 'aiostreams' }));

    expect(retryCalls).toEqual([
      { id: 11, payload: undefined },
      { id: 12, payload: undefined },
    ]);
    expect(component.directRetryTarget()).toBeNull();
    expect(toastSuccesses[0]).toContain('OpenList');
    expect(toastSuccesses[1]).toContain('fresh stream URL');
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
});
