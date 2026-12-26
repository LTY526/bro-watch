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
import { ApiError, ApiService } from '../../core/api.service';
import type { BrowseMediaResult, MediaRootsResponse } from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { FolderBrowserComponent } from './folder-browser.component';
import {
  buildFolderBreadcrumbs,
  buildFolderBrowseParams,
  buildFolderRootChoices,
  canConfirmFolderSelection,
  isFolderRootChipActive,
} from './folder-browser.utils';

interface BrowseCall {
  path: string;
  params?: Record<string, string | number | boolean>;
}

interface PostCall {
  path: string;
  body: unknown;
}

interface InspectableFolderBrowser {
  open: unknown;
  initialPath: unknown;
  browseScope: unknown;
  selected: FolderBrowserComponent['selected'];
  closed: FolderBrowserComponent['closed'];
  browseResult: () => BrowseMediaResult | null;
  newFolderName: { set: (value: string) => void };
  canConfirmSelection: () => boolean;
  initialize: () => Promise<void>;
  browse: (targetPath?: string) => Promise<void>;
  confirmSelection: () => void;
  createFolder: () => Promise<void>;
}

function setSignalInput<T>(inputRef: unknown, value: T): void {
  const node = (inputRef as Record<symbol, unknown>)[SIGNAL];
  signalSetFn(node as never, value);
}

function createFolderBrowserHarness(options: {
  rootsResponse?: MediaRootsResponse;
  browseHandler: (
    params?: Record<string, string | number | boolean>,
  ) => BrowseMediaResult | Promise<BrowseMediaResult>;
}) {
  const getCalls: BrowseCall[] = [];
  const postCalls: PostCall[] = [];
  const selectedPaths: string[] = [];
  let closedCount = 0;

  const mockApi: Partial<ApiService> = {
    async get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
      getCalls.push({ path, params });
      if (path === '/api/files/roots') {
        return (options.rootsResponse ?? {
          roots: [],
          mode: 'dynamic',
          browseFilesystemAllowed: true,
        }) as T;
      }
      if (path === '/api/files/browse') {
        return (await options.browseHandler(params)) as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      postCalls.push({ path, body });
      return { path: '/media/new', mountRoot: '/media', name: 'new' } as T;
    },
  };

  const mockToast: Partial<ToastService> = {
    success: () => 1,
    error: () => 1,
    warning: () => 1,
    info: () => 1,
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
      { provide: ToastService, useValue: mockToast },
      { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
      {
        provide: ɵEffectScheduler,
        useValue: { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
      },
    ],
    null as unknown as EnvironmentInjector,
  );

  const instance = runInInjectionContext(injector, () => new FolderBrowserComponent());
  const component = instance as unknown as InspectableFolderBrowser;

  component.selected.subscribe((picked) => selectedPaths.push(picked));
  component.closed.subscribe(() => {
    closedCount += 1;
  });

  return {
    component,
    getCalls,
    postCalls,
    selectedPaths,
    getClosedCount: () => closedCount,
  };
}

describe('FolderBrowserComponent filesystem scope (T03)', () => {
  it('defaults to { path: "/", scope: "filesystem" } when initialPath is blank and falls back to "/" when initialPath is missing', async () => {
    const { component, getCalls } = createFolderBrowserHarness({
      rootsResponse: { roots: [], mode: 'dynamic', browseFilesystemAllowed: true },
      browseHandler: (params) => {
        if (params?.['path'] === '/does-not-exist') {
          throw new ApiError('Directory does not exist', 404, { code: 'NOT_FOUND' });
        }
        return {
          path: String(params?.['path'] ?? '/'),
          mountRoot: '/',
          parentPath: null,
          directories: [{ name: 'media', path: '/media', type: 'directory' }],
          files: [],
        };
      },
    });

    setSignalInput(component.browseScope, 'filesystem');
    setSignalInput(component.initialPath, '   ');

    await component.initialize();

    const firstBrowse = getCalls.find((call) => call.path === '/api/files/browse');
    expect(firstBrowse?.params).toEqual({ path: '/', scope: 'filesystem' });

    getCalls.length = 0;
    setSignalInput(component.initialPath, '/does-not-exist');
    await component.initialize();

    const browseCalls = getCalls.filter((call) => call.path === '/api/files/browse');
    expect(browseCalls.map((call) => call.params)).toEqual([
      { path: '/does-not-exist', scope: 'filesystem' },
      { path: '/', scope: 'filesystem' },
    ]);
  });

  it('passes scope: "filesystem" when browsing folders/root chips, disables confirming "/", and blocks mkdir', async () => {
    const { component, getCalls, postCalls, selectedPaths } = createFolderBrowserHarness({
      rootsResponse: {
        roots: [{ path: '/media/movies', exists: true, writable: true }],
        mode: 'dynamic',
        browseFilesystemAllowed: true,
      },
      browseHandler: (params) => {
        const currentPath = String(params?.['path'] ?? '/');
        return {
          path: currentPath,
          mountRoot: '/',
          parentPath: currentPath === '/' ? null : '/',
          directories: [{ name: 'movies', path: '/media/movies', type: 'directory' }],
          files: [],
        };
      },
    });

    setSignalInput(component.browseScope, 'filesystem');
    await component.initialize();

    // At "/", confirming must be disabled and emit nothing
    expect(component.canConfirmSelection()).toBe(false);
    component.confirmSelection();
    expect(selectedPaths).toEqual([]);

    // Inline folder creation must be blocked in filesystem mode
    component.newFolderName.set('should-not-create');
    await component.createFolder();
    expect(postCalls).toEqual([]);

    // Clicking a root chip / folder passes scope: 'filesystem' and enables confirming
    await component.browse('/media/movies');
    expect(getCalls.at(-1)).toEqual({
      path: '/api/files/browse',
      params: { path: '/media/movies', scope: 'filesystem' },
    });
    expect(component.canConfirmSelection()).toBe(true);
    component.confirmSelection();
    expect(selectedPaths).toEqual(['/media/movies']);
  });

  it('preserves default roots scope without sending scope param and keeps mkdir enabled', async () => {
    const { component, getCalls, postCalls, selectedPaths } = createFolderBrowserHarness({
      rootsResponse: {
        roots: [{ path: '/media/tv', exists: true, writable: true }],
        mode: 'explicit',
        browseFilesystemAllowed: false,
      },
      browseHandler: (params) => {
        const currentPath = String(params?.['path'] ?? '/media/tv');
        return {
          path: currentPath,
          mountRoot: '/media/tv',
          parentPath: currentPath === '/media/tv' ? null : '/media/tv',
          directories: [],
          files: [],
        };
      },
    });

    await component.initialize();
    const firstBrowse = getCalls.find((call) => call.path === '/api/files/browse');
    expect(firstBrowse?.params).toEqual({ path: '/media/tv' });

    component.newFolderName.set('Anime');
    await component.createFolder();
    expect(postCalls).toEqual([
      {
        path: '/api/files/mkdir',
        body: { parentPath: '/media/tv', name: 'Anime' },
      },
    ]);

    component.confirmSelection();
    expect(selectedPaths).toEqual(['/media/new']);
  });
});

describe('folder-browser.utils', () => {
  it('builds browse query params, breadcrumbs, root choices, and chip active states for both scopes', () => {
    expect(buildFolderBrowseParams('', 'filesystem')).toEqual({ path: '/', scope: 'filesystem' });
    expect(buildFolderBrowseParams('/media/tv', 'filesystem')).toEqual({
      path: '/media/tv',
      scope: 'filesystem',
    });
    expect(buildFolderBrowseParams('', 'roots')).toBe(undefined);
    expect(buildFolderBrowseParams('/media/tv', 'roots')).toEqual({ path: '/media/tv' });

    const rootDir: BrowseMediaResult = {
      path: '/',
      mountRoot: '/',
      parentPath: null,
      directories: [],
      files: [],
    };
    const nestedDir: BrowseMediaResult = {
      path: '/media/rclone/movies',
      mountRoot: '/',
      parentPath: '/media/rclone',
      directories: [],
      files: [],
    };
    const rootsScopeDir: BrowseMediaResult = {
      path: '/media/tv/Andor',
      mountRoot: '/media/tv',
      parentPath: '/media/tv',
      directories: [],
      files: [],
    };

    expect(canConfirmFolderSelection(null, 'filesystem')).toBe(false);
    expect(canConfirmFolderSelection(rootDir, 'filesystem')).toBe(false);
    expect(canConfirmFolderSelection(nestedDir, 'filesystem')).toBe(true);
    expect(canConfirmFolderSelection(rootsScopeDir, 'roots')).toBe(true);

    expect(buildFolderBreadcrumbs(rootDir)).toEqual([{ label: '/', path: '/' }]);
    expect(buildFolderBreadcrumbs(nestedDir)).toEqual([
      { label: '/', path: '/' },
      { label: 'media', path: '/media' },
      { label: 'rclone', path: '/media/rclone' },
      { label: 'movies', path: '/media/rclone/movies' },
    ]);
    expect(buildFolderBreadcrumbs(rootsScopeDir)).toEqual([
      { label: '/media/tv', path: '/media/tv' },
      { label: 'Andor', path: '/media/tv/Andor' },
    ]);

    const fsChoices = buildFolderRootChoices(
      [{ id: 'movies', label: 'Movies', containerPath: '/media/rclone/movies' }],
      [
        { path: '/media/rclone/movies', exists: true, writable: true },
        { path: '/media/tv', exists: true, writable: true },
      ],
      'filesystem',
    );
    expect(fsChoices).toEqual([
      { label: '/ (Container Root)', path: '/' },
      { label: 'Movies (/media/rclone/movies)', path: '/media/rclone/movies' },
      { label: '/media/tv', path: '/media/tv' },
    ]);

    expect(isFolderRootChipActive(rootDir, '/', 'filesystem')).toBe(true);
    expect(isFolderRootChipActive(nestedDir, '/', 'filesystem')).toBe(false);
    expect(isFolderRootChipActive(nestedDir, '/media/rclone/movies', 'filesystem')).toBe(true);
    expect(isFolderRootChipActive(nestedDir, '/media/rclone', 'filesystem')).toBe(true);
    expect(isFolderRootChipActive(nestedDir, '/media/rclone/mov', 'filesystem')).toBe(false);
    expect(isFolderRootChipActive(rootsScopeDir, '/media/tv', 'roots')).toBe(true);
  });
});
