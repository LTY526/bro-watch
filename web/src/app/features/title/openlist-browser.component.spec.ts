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
import type { OpenListEntryDTO, OpenListListResponse } from '../../core/models';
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

interface InspectableOpenListBrowser {
  entries: () => OpenListEntryDTO[];
  totalEntries: () => number;
  loading: () => boolean;
  loadingMore: () => boolean;
  hasMoreEntries: () => boolean;
  browse: (path: string, refresh: boolean) => Promise<void>;
  loadMore: () => Promise<void>;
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

describe('OpenListBrowserComponent pagination race safety (B3)', () => {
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
    const enabledNode = (instance.openlistEnabled as unknown as Record<symbol, unknown>)[SIGNAL];
    const urlNode = (instance.openlistUrl as unknown as Record<symbol, unknown>)[SIGNAL];
    signalSetFn(enabledNode as never, true);
    signalSetFn(urlNode as never, 'http://openlist.local:5244');

    const component = instance as unknown as InspectableOpenListBrowser;

    // 1. Initial browse loads page 1 with total 400
    await component.browse('/', false);
    expect(component.hasMoreEntries()).toBe(true);
    expect(component.loadingMore()).toBe(false);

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
});
