import '@angular/compiler';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { SIGNAL, signalSetFn } from '@angular/core/primitives/signals';
import { describe, expect, it } from 'bun:test';
import { ApiService } from '../../core/api.service';
import type {
  FulfillmentProviderDTO,
  OpenListEntryDTO,
  OpenListListResponse,
} from '../../core/models';
import type { ExternalSourceCandidate } from './external-fulfillment.utils';
import { OpenListBrowserComponent } from './openlist-browser.component';

function makeEntry(name: string, path: string): OpenListEntryDTO {
  return {
    name,
    path,
    isDir: false,
    sizeBytes: 1_000_000,
    modifiedAt: null,
    extension: '.mp4',
    detectedRole: 'video',
  };
}

function makeBrowserProvider(
  overrides: Partial<FulfillmentProviderDTO> = {},
): FulfillmentProviderDTO {
  return {
    id: 'openlist',
    displayName: 'OpenList',
    shortLabel: 'OpenList',
    description: 'Browse mounted cloud drives',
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

interface InspectableOpenListBrowser {
  currentPath: () => string;
  entries: () => OpenListEntryDTO[];
  totalEntries: () => number;
  loading: () => boolean;
  loadingMore: () => boolean;
  hasMoreEntries: () => boolean;
  selectedCount: () => number;
  toggleFileSelection: (entry: OpenListEntryDTO) => void;
  browse: (path: string, refresh: boolean) => Promise<void>;
  loadMore: () => Promise<void>;
  proceed: () => void;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFlushingEffectScheduler() {
  const effects = new Set<{ run: () => void }>();
  return {
    add(e: { run: () => void }) {
      effects.add(e);
    },
    schedule() {},
    flush() {
      for (const e of [...effects]) {
        e.run();
      }
    },
    remove(e: { run: () => void }) {
      effects.delete(e);
    },
  };
}

describe('OpenListBrowserComponent dynamic provider browsing & race safety (T03, V10, V14)', () => {
  it('resets loadingMore cleanly when browse/refresh interrupts an in-flight loadMore request', async () => {
    let callIdx = 0;
    const page2Deferred = createDeferred<OpenListListResponse>();
    const postCalls: Array<{ path: string; body: unknown }> = [];

    const mockApi: Partial<ApiService> = {
      async post<T>(path: string, body?: unknown): Promise<T> {
        postCalls.push({ path, body });
        callIdx += 1;
        if (callIdx === 1) {
          return {
            path: '/',
            parentPath: null,
            total: 400,
            entries: [makeEntry('E01.mp4', '/E01.mp4')],
          } as T;
        }
        if (callIdx === 2) {
          return page2Deferred.promise as Promise<T>;
        }
        if (callIdx === 3) {
          return {
            path: '/',
            parentPath: null,
            total: 400,
            entries: [makeEntry('E01-refreshed.mp4', '/E01-refreshed.mp4')],
          } as T;
        }
        return {
          path: '/',
          parentPath: null,
          total: 400,
          entries: [makeEntry('E02-after-refresh.mp4', '/E02-after-refresh.mp4')],
        } as T;
      },
    };

    const injector = createEnvironmentInjector(
      [
        { provide: ApiService, useValue: mockApi },
        { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
        {
          provide: ɵEffectScheduler,
          useValue: { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
        },
      ],
      null as unknown as EnvironmentInjector,
    );

    const instance = runInInjectionContext(injector, () => new OpenListBrowserComponent());
    const providerNode = (instance.provider as unknown as Record<symbol, unknown>)[SIGNAL];
    signalSetFn(providerNode as never, makeBrowserProvider());

    const component = instance as unknown as InspectableOpenListBrowser;

    // 1. Initial browse loads page 1 with total 400
    await component.browse('/', false);
    expect(component.hasMoreEntries()).toBe(true);
    expect(component.loadingMore()).toBe(false);
    expect(postCalls[0].path).toBe('/api/providers/openlist/list');

    // 2. Start loadMore (page 2 stays pending)
    const staleLoadMorePromise = component.loadMore();
    expect(component.loadingMore()).toBe(true);

    // 3. Interrupt with a refresh browse before page 2 settles
    await component.browse('/', true);
    expect(component.loadingMore()).toBe(false);
    expect(component.entries().map((e) => e.name)).toEqual(['E01-refreshed.mp4']);

    // 4. Stale page 2 resolves afterward — must be ignored and must not stick loadingMore
    page2Deferred.resolve({
      path: '/',
      parentPath: null,
      total: 400,
      entries: [makeEntry('E02-stale.mp4', '/E02-stale.mp4')],
    });
    await staleLoadMorePromise;
    expect(component.loadingMore()).toBe(false);
    expect(component.entries().map((e) => e.name)).toEqual(['E01-refreshed.mp4']);

    // 5. Subsequent loadMore works cleanly
    await component.loadMore();
    expect(component.loadingMore()).toBe(false);
    expect(component.entries().map((e) => e.name)).toEqual([
      'E01-refreshed.mp4',
      'E02-after-refresh.mp4',
    ]);
    expect(postCalls.length).toBe(4);
  });

  it('resets path, entries, and selection when switching between two remote_browser providers and emits custom provider candidates (V14)', async () => {
    const postCalls: Array<{ path: string; body: unknown }> = [];
    const emitted: ExternalSourceCandidate[][] = [];
    const effectScheduler = createFlushingEffectScheduler();

    const mockApi: Partial<ApiService> = {
      async post<T>(path: string, body?: unknown): Promise<T> {
        postCalls.push({ path, body });
        const reqPath = (body as { path?: string })?.path ?? '/';
        if (path === '/api/providers/openlist/list') {
          return {
            path: reqPath,
            parentPath: reqPath === '/' ? null : '/',
            total: 1,
            entries: [
              makeEntry('OpenList.E01.mp4', `${reqPath === '/' ? '' : reqPath}/OpenList.E01.mp4`),
            ],
          } as T;
        }
        if (path === '/api/providers/webdav/list') {
          return {
            path: reqPath,
            parentPath: null,
            total: 1,
            entries: [makeEntry('WebDAV.S01E01.mkv', '/WebDAV.S01E01.mkv')],
          } as T;
        }
        throw new Error(`Unexpected POST ${path}`);
      },
    };

    const injector = createEnvironmentInjector(
      [
        { provide: ApiService, useValue: mockApi },
        { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: effectScheduler },
      ],
      null as unknown as EnvironmentInjector,
    );

    const instance = runInInjectionContext(injector, () => new OpenListBrowserComponent());
    instance.proceedToMapper.subscribe((cands) => emitted.push(cands));

    const providerNode = (instance.provider as unknown as Record<symbol, unknown>)[SIGNAL];
    const openlistProvider = makeBrowserProvider();
    const webdavProvider = makeBrowserProvider({
      id: 'webdav',
      displayName: 'NAS WebDAV',
      shortLabel: 'WebDAV',
      icon: 'folder',
      accentToken: 'indigo',
      order: 40,
      endpoints: {
        browse: '/api/providers/webdav/list',
        probe: null,
        test: '/api/providers/webdav/test',
      },
    });

    signalSetFn(providerNode as never, openlistProvider);
    effectScheduler.flush();
    await Promise.resolve();
    await Promise.resolve();

    const component = instance as unknown as InspectableOpenListBrowser;
    await component.browse('/quark/Show', false);
    component.toggleFileSelection(component.entries()[0]!);
    expect(component.currentPath()).toBe('/quark/Show');
    expect(component.selectedCount()).toBe(1);

    // Switch to synthetic 4th remote_browser provider (webdav)
    signalSetFn(providerNode as never, webdavProvider);
    effectScheduler.flush();
    await Promise.resolve();
    await Promise.resolve();

    expect(component.currentPath()).toBe('/');
    expect(component.selectedCount()).toBe(0);
    expect(component.entries().map((e) => e.name)).toEqual(['WebDAV.S01E01.mkv']);
    expect(postCalls[postCalls.length - 1]).toEqual({
      path: '/api/providers/webdav/list',
      body: { path: '/', refresh: false, page: 1, perPage: 200 },
    });

    // Selecting and proceeding emits candidates stamped with sourceProvider: 'webdav' & sourceRef.kind: 'webdav'
    component.toggleFileSelection(component.entries()[0]!);
    component.proceed();
    expect(emitted.length).toBe(1);
    expect(emitted[0][0].sourceProvider).toBe('webdav');
    expect(emitted[0][0].sourceRef).toEqual({
      kind: 'webdav',
      path: '/WebDAV.S01E01.mkv',
    });
  });
});
