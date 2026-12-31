import '@angular/compiler';
import {
  ElementRef,
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
  signal,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { describe, expect, it } from 'bun:test';
import { BehaviorSubject } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  BulkHideResponse,
  BulkUnhideResponse,
  RequestDTO,
  RequestSortBy,
  RequestSortDir,
  RequestsListResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { RequestsComponent } from './requests.component';
import type { RequestSortOption, RequestVisibilityMode } from './requests.utils';

function makeRequest(overrides: Partial<RequestDTO> = {}): RequestDTO {
  return {
    id: 10,
    userId: 2,
    username: 'alex',
    mediaType: 'movie',
    imdbId: 'tt1375666',
    title: 'Inception',
    year: '2010',
    posterUrl: 'https://images.example.com/inception.jpg',
    note: null,
    status: 'available',
    origin: 'request',
    fulfilledAt: 1_700_000_500_000,
    fulfillmentMode: 'download',
    fulfillmentNote: null,
    declineReason: null,
    version: 1,
    counts: {
      total: 1,
      available: 1,
      downloading: 0,
      pending: 0,
      failed: 0,
      declined: 0,
      cancelled: 0,
    },
    progress: 100,
    items: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_500_000,
    ...overrides,
  };
}

interface InspectableRequestsComponent {
  visibilityMode: () => RequestVisibilityMode;
  sortBy: () => RequestSortBy;
  sortDir: () => RequestSortDir;
  availableSortOptions: () => RequestSortOption[];
  page: () => number;
  requests: () => RequestDTO[];
  selectMode: () => boolean;
  selectedIds: () => Set<number>;
  eligibleBulkIds: () => number[];
  ngOnInit: () => void;
  ngOnDestroy: () => void;
  onSortByChange: (value: string) => void;
  toggleSortDir: () => void;
  toggleVisibilityMode: () => void;
  onPageChange: (nextPage: number) => void;
  toggleSelectMode: () => void;
  selectAllEligibleOnPage: () => void;
  toggleRequestSelection: (req: RequestDTO, checked: boolean) => void;
  submitBulkHide: () => Promise<void>;
  submitBulkUnhide: () => Promise<void>;
  isDirectDownload: (req: RequestDTO) => boolean;
}

function createRequestsHarness(options: {
  isAdmin: boolean;
  listResponder: (params: Record<string, string | number>) => RequestsListResponse;
  bulkHideResult?: BulkHideResponse;
  bulkUnhideResult?: BulkUnhideResponse;
}) {
  const getCalls: Array<{ path: string; params: Record<string, string | number> }> = [];
  const bulkHideCalls: number[][] = [];
  const bulkUnhideCalls: number[][] = [];
  const toastCalls: Array<{ message: string; variant: string; hasUndo: boolean }> = [];

  const hiddenRequestCount = signal(0);
  const requestsRevision = signal(0);
  const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));

  const mockApi: Partial<ApiService> = {
    async get<T>(
      path: string,
      params?: Record<string, string | number | boolean | null | undefined>,
    ): Promise<T> {
      const normalized = (params ?? {}) as Record<string, string | number>;
      getCalls.push({ path, params: normalized });
      if (path === '/api/requests') {
        return options.listResponder(normalized) as T;
      }
      throw new Error(`Unexpected GET ${path}`);
    },
  };

  const mockAuth: Partial<AuthService> = {
    isAdmin: signal(options.isAdmin),
  };

  const mockStore: Partial<DownloadsStoreService> = {
    hiddenRequestCount,
    requestsRevision,
    connected: signal(true),
    reconnecting: signal(false),
    setPendingRequestCount: () => {},
    setHiddenRequestCount: (count: number) => hiddenRequestCount.set(count),
    refreshRequests: async () => [],
    bulkHideRequests: async (requestIds: readonly number[]) => {
      bulkHideCalls.push([...requestIds]);
      const res = options.bulkHideResult ?? {
        hiddenIds: [...requestIds],
        skippedIds: [],
        hiddenCount: requestIds.length,
      };
      hiddenRequestCount.set(res.hiddenCount);
      return res;
    },
    bulkUnhideRequests: async (requestIds: readonly number[]) => {
      bulkUnhideCalls.push([...requestIds]);
      const res = options.bulkUnhideResult ?? {
        unhiddenIds: [...requestIds],
        hiddenCount: 0,
      };
      hiddenRequestCount.set(res.hiddenCount);
      return res;
    },
  };

  const mockToast: Partial<ToastService> = {
    show: (message, variant = 'default', opts) => {
      toastCalls.push({ message, variant, hasUndo: Boolean(opts?.action) });
      return 1;
    },
    success: (message) => {
      toastCalls.push({ message, variant: 'success', hasUndo: false });
      return 1;
    },
    error: (message) => {
      toastCalls.push({ message, variant: 'error', hasUndo: false });
      return 1;
    },
    info: (message) => {
      toastCalls.push({ message, variant: 'default', hasUndo: false });
      return 1;
    },
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
      { provide: AuthService, useValue: mockAuth },
      { provide: DownloadsStoreService, useValue: mockStore },
      { provide: ToastService, useValue: mockToast },
      {
        provide: ActivatedRoute,
        useValue: {
          queryParamMap: queryParamMap$.asObservable(),
          snapshot: { queryParamMap: convertToParamMap({}) },
        },
      },
      {
        provide: Router,
        useValue: { navigate: async () => true },
      },
      {
        provide: ElementRef,
        useValue: new ElementRef(null),
      },
      { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
      {
        provide: ɵEffectScheduler,
        useValue: { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
      },
    ],
    null as unknown as EnvironmentInjector,
  );

  const instance = runInInjectionContext(injector, () => new RequestsComponent());
  const component = instance as unknown as InspectableRequestsComponent;

  return { component, getCalls, bulkHideCalls, bulkUnhideCalls, toastCalls, hiddenRequestCount };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('RequestsComponent sorting, bulk hide/unhide, and direct badge (T04)', () => {
  it('defaults to createdAt desc on both views, enforces role/visibility sort options, resets page on sort change, and resets hiddenAt when leaving Hidden view', async () => {
    const req1 = makeRequest({ id: 1, title: 'Dune', origin: 'direct' });
    const req2 = makeRequest({ id: 2, title: 'Arrival', origin: 'request', hidden: true });

    const { component, getCalls } = createRequestsHarness({
      isAdmin: false,
      listResponder: (params) => ({
        requests: params['visibility'] === 'hidden' ? [req2] : [req1],
        pagination: { page: Number(params['page'] ?? 1), pageSize: 20, total: 25, totalPages: 2 },
        statusCounts: {
          all: 25,
          pending: 0,
          active: 0,
          partialFailed: 0,
          completed: 25,
          declined: 0,
        },
        hiddenCount: 1,
      }),
    });

    component.ngOnInit();
    await flushMicrotasks();

    // Default Active view: createdAt desc, no username/hiddenAt for normal users
    expect(component.sortBy()).toBe('createdAt');
    expect(component.sortDir()).toBe('desc');
    expect(component.availableSortOptions().map((o) => o.key)).toEqual([
      'createdAt',
      'fulfilledAt',
      'updatedAt',
      'title',
      'status',
    ]);
    expect(getCalls[0].params).toEqual({
      visibility: 'active',
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortDir: 'desc',
    });

    // Direct origin helper identifies direct-download requests
    expect(component.isDirectDownload(req1)).toBe(true);
    expect(component.isDirectDownload(req2)).toBe(false);

    // Move to page 2, then change sort -> resets to page 1 and sends sortBy=title
    component.onPageChange(2);
    await flushMicrotasks();
    expect(component.page()).toBe(2);

    component.onSortByChange('title');
    await flushMicrotasks();
    expect(component.page()).toBe(1);
    expect(component.sortBy()).toBe('title');
    expect(getCalls[getCalls.length - 1].params).toEqual({
      visibility: 'active',
      page: 1,
      pageSize: 20,
      sortBy: 'title',
      sortDir: 'desc',
    });

    // Toggle sort direction -> resets to page 1 and sends sortDir=asc
    component.onPageChange(2);
    await flushMicrotasks();
    component.toggleSortDir();
    await flushMicrotasks();
    expect(component.page()).toBe(1);
    expect(component.sortDir()).toBe('asc');
    expect(getCalls[getCalls.length - 1].params).toEqual({
      visibility: 'active',
      page: 1,
      pageSize: 20,
      sortBy: 'title',
      sortDir: 'asc',
    });

    // Normal user attempting sortBy='username' is normalized back to 'createdAt'
    component.onSortByChange('username');
    await flushMicrotasks();
    expect(component.sortBy()).toBe('createdAt');

    // Switch to Hidden view: hiddenAt option appears; selecting it sends sortBy=hiddenAt
    component.toggleVisibilityMode();
    await flushMicrotasks();
    expect(component.visibilityMode()).toBe('hidden');
    const hiddenKeys = component.availableSortOptions().map((o) => o.key);
    expect(hiddenKeys).toContain('hiddenAt');
    expect(hiddenKeys.includes('username')).toBe(false);

    component.onSortByChange('hiddenAt');
    await flushMicrotasks();
    expect(component.sortBy()).toBe('hiddenAt');
    expect(getCalls[getCalls.length - 1].params).toEqual({
      visibility: 'hidden',
      page: 1,
      pageSize: 20,
      sortBy: 'hiddenAt',
      sortDir: 'asc',
    });

    // Leaving Hidden view resets hiddenAt -> createdAt before loading Active page 1
    component.toggleVisibilityMode();
    await flushMicrotasks();
    expect(component.visibilityMode()).toBe('active');
    expect(component.sortBy()).toBe('createdAt');
    expect(getCalls[getCalls.length - 1].params).toEqual({
      visibility: 'active',
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortDir: 'asc',
    });

    component.ngOnDestroy();
  });

  it('supports admin multi-select bulk hide (skipping active cards) and bulk restore with auto-return to Active', async () => {
    const hideable1 = makeRequest({ id: 101, title: 'Finished 1', status: 'available' });
    const activePending = makeRequest({
      id: 102,
      title: 'Still Pending',
      status: 'pending',
      counts: {
        total: 1,
        available: 0,
        downloading: 0,
        pending: 1,
        failed: 0,
        declined: 0,
        cancelled: 0,
      },
    });
    const hideable2 = makeRequest({
      id: 103,
      title: 'Finished 2',
      status: 'declined',
      counts: {
        total: 1,
        available: 0,
        downloading: 0,
        pending: 0,
        failed: 0,
        declined: 1,
        cancelled: 0,
      },
    });
    const hiddenCard = makeRequest({
      id: 201,
      title: 'Archived',
      status: 'available',
      hidden: true,
    });

    let hiddenRemaining = 1;
    const { component, bulkHideCalls, bulkUnhideCalls, toastCalls, getCalls } =
      createRequestsHarness({
        isAdmin: true,
        listResponder: (params) => ({
          requests:
            params['visibility'] === 'hidden'
              ? hiddenRemaining > 0
                ? [hiddenCard]
                : []
              : [hideable1, activePending, hideable2],
          pagination: { page: 1, pageSize: 20, total: 3, totalPages: 1 },
          statusCounts: {
            all: 3,
            pending: 1,
            active: 0,
            partialFailed: 0,
            completed: 1,
            declined: 1,
          },
          hiddenCount: hiddenRemaining,
        }),
        bulkHideResult: {
          hiddenIds: [101],
          skippedIds: [103],
          hiddenCount: 2,
        },
        bulkUnhideResult: {
          unhiddenIds: [201],
          hiddenCount: 0,
        },
      });

    component.ngOnInit();
    await flushMicrotasks();

    // Admin sees username sort option in Active view
    expect(component.availableSortOptions().map((o) => o.key)).toContain('username');

    // Enter select mode: eligible IDs exclude active pending card 102
    component.toggleSelectMode();
    expect(component.selectMode()).toBe(true);
    expect(component.eligibleBulkIds()).toEqual([101, 103]);

    // Attempting to select active card 102 is ignored
    component.toggleRequestSelection(activePending, true);
    expect(component.selectedIds().has(102)).toBe(false);

    // Select All selects only eligible cards 101 and 103
    component.selectAllEligibleOnPage();
    expect([...component.selectedIds()]).toEqual([101, 103]);

    // Submit bulk hide -> calls store, removes hidden ID, clears selection, reports skipped active item
    await component.submitBulkHide();
    await flushMicrotasks();
    expect(bulkHideCalls).toEqual([[101, 103]]);
    expect(component.selectMode()).toBe(false);
    expect(component.selectedIds().size).toBe(0);
    expect(toastCalls[0]).toEqual({
      message: 'Hid 1 request (1 skipped because it is active or unavailable)',
      variant: 'warning',
      hasUndo: true,
    });

    // Switch to Hidden view, sort by hiddenAt, bulk restore the last hidden card -> auto-returns to Active and resets sortBy
    component.toggleVisibilityMode();
    await flushMicrotasks();
    component.onSortByChange('hiddenAt');
    await flushMicrotasks();

    component.toggleSelectMode();
    component.selectAllEligibleOnPage();
    expect([...component.selectedIds()]).toEqual([201]);

    hiddenRemaining = 0;
    await component.submitBulkUnhide();
    await flushMicrotasks();

    expect(bulkUnhideCalls).toEqual([[201]]);
    expect(component.visibilityMode()).toBe('active');
    expect(component.sortBy()).toBe('createdAt');
    expect(getCalls[getCalls.length - 1].params).toEqual({
      visibility: 'active',
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortDir: 'desc',
    });

    component.ngOnDestroy();
  });
});
