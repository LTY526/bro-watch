import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideChevronDown,
  lucideChevronUp,
  lucideCloud,
  lucideDownload,
  lucideFile,
  lucideFolder,
  lucideGlobe,
  lucideLink,
  lucidePause,
  lucidePlay,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideSparkles,
  lucideTrash2,
  lucideX,
  lucideXCircle,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmProgress, HlmProgressIndicator } from '@spartan-ng/helm/progress';
import { HlmSwitch } from '@spartan-ng/helm/switch';
import { ApiError, ApiService } from '../../core/api.service';
import {
  DownloadsStoreService,
  computeDownloadPercent,
  formatSpeedLabel,
} from '../../core/downloads-store.service';
import type {
  DownloadDTO,
  DownloadsListResponse,
  FulfillmentProviderDTO,
  ProviderRetryStrategy,
  ProvidersResponse,
} from '../../core/models';
import { sortProvidersByOrder } from '../../core/provider-settings.utils';
import { ToastService } from '../../core/toast.service';
import { PaginationComponent } from '../../shared/pagination.component';
import { formatBytes, formatEpisodeCode, formatEta } from '../requests/requests.utils';
import {
  type DownloadProviderBadgeInfo,
  buildDirectUrlRetryPayload,
  buildDownloadsProviderFilterOptions,
  formatFallbackProviderLabel,
  isUncategorizedDownload,
  normalizeDownloadSourceProvider,
  resolveDownloadProviderBadge,
  resolveDownloadRetryButtonLabel,
  resolveDownloadRetryStrategy,
} from '../title/external-fulfillment.utils';

const HISTORY_STATUS_QUERY = 'completed,failed,cancelled';

@Component({
  selector: 'app-downloads',
  standalone: true,
  imports: [
    RouterLink,
    HlmAlert,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmCard,
    HlmInput,
    HlmProgress,
    HlmProgressIndicator,
    HlmSwitch,
    NgIcon,
    PaginationComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideChevronDown,
      lucideChevronUp,
      lucideCloud,
      lucideDownload,
      lucideFile,
      lucideFolder,
      lucideGlobe,
      lucideLink,
      lucideRefreshCw,
      lucidePause,
      lucidePlay,
      lucideX,
      lucideXCircle,
      lucideRotateCcw,
      lucideSparkles,
      lucideTrash2,
      lucideAlertCircle,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-xl font-bold tracking-tight">Downloads Queue</h1>
          <p class="mt-0.5 text-sm text-muted-foreground">
            Live transfer progress, pause/resume controls, fresh-URL retries, and history management.
          </p>
        </div>

        <div class="flex items-center gap-2">
          <span
            hlmBadge
            variant="secondary"
            class="font-mono text-[10.5px]"
            [class.bg-emerald-500/15]="store.connected()"
            [class.text-emerald-600]="store.connected()"
            [class.dark:text-emerald-400]="store.connected()"
          >
            {{ store.connected() ? '● LIVE SSE' : store.reconnecting() ? '○ RECONNECTING' : '○ DISCONNECTED' }}
          </span>
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            [disabled]="store.loadingDownloads() || loadingHistory()"
            (click)="refreshAll()"
          >
            <ng-icon
              name="lucideRefreshCw"
              size="14"
              [class.animate-spin]="store.loadingDownloads() || loadingHistory()"
            />
            Refresh
          </button>
        </div>
      </div>

      <!-- Queue / History Tabs -->
      <div class="flex gap-1.5">
        <button
          hlmBtn
          type="button"
          size="sm"
          class="rounded-full"
          [variant]="activeTab() === 'active' ? 'default' : 'outline'"
          (click)="selectTab('active')"
        >
          Active Queue ({{ filteredActiveDownloads().length }})
        </button>
        <button
          hlmBtn
          type="button"
          size="sm"
          class="rounded-full"
          [variant]="activeTab() === 'history' ? 'default' : 'outline'"
          (click)="selectTab('history')"
        >
          History ({{ historyTotal() }})
        </button>
      </div>

      <!-- Dynamic Scrollable Provider Filter Bar (D11, D12) -->
      @if (providerFilterOptions().length > 0) {
        <div
          class="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar"
          role="group"
          aria-label="Filter downloads by provider"
        >
          <button
            hlmBtn
            type="button"
            size="sm"
            class="h-7 shrink-0 rounded-full px-3 text-xs"
            [variant]="selectedProvider() === 'all' ? 'default' : 'outline'"
            [attr.aria-pressed]="selectedProvider() === 'all'"
            (click)="selectProviderFilter('all')"
          >
            All
            <span class="ml-1 font-mono text-[10px] opacity-80">({{ store.activeDownloads().length }})</span>
          </button>
          @for (opt of providerFilterOptions(); track opt.id) {
            <button
              hlmBtn
              type="button"
              size="sm"
              class="h-7 shrink-0 gap-1.5 rounded-full px-3 text-xs"
              [variant]="selectedProvider() === opt.id ? 'default' : 'outline'"
              [attr.aria-pressed]="selectedProvider() === opt.id"
              (click)="selectProviderFilter(opt.id)"
            >
              <ng-icon [name]="opt.iconName" size="12" />
              {{ opt.label }}
              @if (opt.activeCount > 0) {
                <span class="font-mono text-[10px] opacity-80">({{ opt.activeCount }})</span>
              }
            </button>
          }
        </div>
      }

      @if (activeTab() === 'history' && historyError()) {
        <div hlmAlert variant="destructive">
          <div hlmAlertDescription>{{ historyError() }}</div>
        </div>
      }

      @if (activeTab() === 'history' && historyTotal() > 0) {
        <p class="text-xs text-muted-foreground">
          Removing a history entry deletes only the queue record — downloaded media files in your library remain untouched.
        </p>
      }

      <div class="space-y-3">
        @for (dl of currentDownloads(); track dl.id) {
          @let pct = progressPercent(dl);
          <section hlmCard class="gap-3 p-4">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-[200px] flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <a
                    [routerLink]="['/title', dl.mediaType, dl.imdbId]"
                    class="text-sm font-bold text-foreground hover:underline"
                  >
                    {{ dl.title }}
                  </a>
                  @if (dl.mediaType === 'series' && dl.seasonKey >= 0 && dl.episodeKey >= 0) {
                    <span hlmBadge variant="outline" class="font-mono text-[10px]">
                      {{ formatEp(dl.seasonKey, dl.episodeKey) }}
                    </span>
                  }
                  @if (providerBadgeInfo(dl); as badge) {
                    <span
                      hlmBadge
                      variant="secondary"
                      class="gap-1 font-mono text-[10px]"
                      [class]="badge.badgeClasses"
                    >
                      <ng-icon [name]="badge.iconName" size="10" />
                      {{ badge.label }}
                    </span>
                  }
                  @if (isExtraFile(dl)) {
                    <span
                      hlmBadge
                      variant="outline"
                      class="gap-1 font-mono text-[10px]"
                    >
                      <ng-icon name="lucideFile" size="10" />
                      Extra
                    </span>
                  }
                  <span
                    hlmBadge
                    class="font-mono text-[10px]"
                    [variant]="dl.status === 'failed' ? 'destructive' : 'secondary'"
                    [class.bg-emerald-500/15]="dl.status === 'completed'"
                    [class.text-emerald-600]="dl.status === 'completed'"
                    [class.dark:text-emerald-400]="dl.status === 'completed'"
                    [class.bg-sky-500/15]="dl.status === 'downloading' || dl.status === 'validating' || dl.status === 'moving'"
                    [class.text-sky-600]="dl.status === 'downloading' || dl.status === 'validating' || dl.status === 'moving'"
                    [class.dark:text-sky-400]="dl.status === 'downloading' || dl.status === 'validating' || dl.status === 'moving'"
                  >
                    {{ statusLabel(dl.status) }}
                  </span>
                </div>

                <div class="break-all font-mono text-[11px] text-muted-foreground">
                  {{ dl.destinationPath }}
                </div>
              </div>

              <!-- Controls -->
              <div class="flex flex-wrap items-center gap-1.5">
                @if (dl.status === 'downloading' || dl.status === 'queued') {
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    [disabled]="busyId() === dl.id"
                    (click)="pause(dl)"
                  >
                    <ng-icon name="lucidePause" size="13" />
                    Pause
                  </button>
                }

                @if (dl.status === 'paused') {
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    [disabled]="busyId() === dl.id"
                    (click)="resume(dl)"
                  >
                    <ng-icon name="lucidePlay" size="13" />
                    Resume
                  </button>
                }

                @if (isActive(dl.status)) {
                  <button
                    hlmBtn
                    type="button"
                    variant="destructive"
                    size="sm"
                    [disabled]="busyId() === dl.id"
                    (click)="cancel(dl)"
                  >
                    <ng-icon name="lucideXCircle" size="13" />
                    Cancel
                  </button>
                }

                @if (dl.status === 'failed' || dl.status === 'cancelled') {
                  @if (requiresFreshUrlRetry(dl)) {
                    <button
                      hlmBtn
                      type="button"
                      size="sm"
                      [disabled]="busyId() === dl.id"
                      (click)="openDirectRetryModal(dl)"
                    >
                      <ng-icon name="lucideRotateCcw" size="13" />
                      {{ retryButtonLabel(dl) }}
                    </button>
                  } @else {
                    <button
                      hlmBtn
                      type="button"
                      size="sm"
                      [disabled]="busyId() === dl.id"
                      (click)="retry(dl)"
                    >
                      <ng-icon name="lucideRotateCcw" size="13" />
                      {{ retryButtonLabel(dl) }}
                    </button>
                  }
                }

                @if (isTerminal(dl.status)) {
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    title="Removes history entry only — downloaded media files remain untouched"
                    [disabled]="busyId() === dl.id"
                    (click)="removeHistory(dl)"
                  >
                    <ng-icon name="lucideTrash2" size="13" />
                    Remove from History
                  </button>
                }
              </div>
            </div>

            @if (dl.errorMessage) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertCircle" size="15" />
                <div hlmAlertDescription class="break-words text-xs">{{ dl.errorMessage }}</div>
              </div>
            }

            <div class="space-y-1.5">
              <hlm-progress [value]="pct" [max]="100" class="h-1.5">
                <hlm-progress-indicator />
              </hlm-progress>
              <div class="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
                <span>
                  {{ formatSize(dl.downloadedBytes) }} / {{ formatSize(dl.totalBytes > 0 ? dl.totalBytes : dl.expectedBytes) }} ({{ pct }}%)
                </span>
                <span>{{ statusTelemetry(dl) }}</span>
              </div>
            </div>
          </section>
        } @empty {
          @if (activeTab() === 'history' && loadingHistory()) {
            <div class="flex items-center justify-center gap-2 rounded-2xl border border-border bg-muted/20 px-6 py-12 text-xs text-muted-foreground">
              <ng-icon name="lucideRefreshCw" size="15" class="animate-spin" />
              Loading download history...
            </div>
          } @else {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
              <div class="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ng-icon name="lucideDownload" size="20" />
              </div>
              <h2 class="mt-3 text-sm font-semibold text-foreground">
                @if (selectedProvider() !== 'all') {
                  {{
                    activeTab() === 'active'
                      ? 'No active downloads for ' + selectedProviderLabel()
                      : 'No download history for ' + selectedProviderLabel()
                  }}
                } @else {
                  {{ activeTab() === 'active' ? 'No active downloads' : 'No download history yet' }}
                }
              </h2>
              <p class="mt-1 text-xs text-muted-foreground">
                @if (selectedProvider() !== 'all') {
                  Switch back to All providers to see transfers from other sources.
                } @else {
                  {{
                    activeTab() === 'active'
                      ? 'Queue media from Search or fulfill a user request to watch live progress here.'
                      : 'Completed, failed, and cancelled transfers will appear here.'
                  }}
                }
              </p>
              @if (selectedProvider() !== 'all') {
                <div class="mt-3">
                  <button
                    hlmBtn
                    type="button"
                    variant="outline"
                    size="sm"
                    (click)="selectProviderFilter('all')"
                  >
                    Show All Providers
                  </button>
                </div>
              }
            </div>
          }
        }
      </div>

      @if (activeTab() === 'history') {
        <app-pagination
          [page]="historyPage()"
          [pageSize]="historyPageSize"
          [total]="historyTotal()"
          [totalPages]="historyTotalPages()"
          [disabled]="loadingHistory()"
          (pageChange)="onHistoryPageChange($event)"
        />
      }

      <!-- Direct URL Retry with Fresh URL Modal -->
      @if (directRetryTarget(); as retryTarget) {
        <div
          class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
          (click)="closeDirectRetryModal()"
        >
          <div
            class="flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
            role="dialog"
            aria-modal="true"
            aria-label="Retry with Fresh URL"
            (click)="$event.stopPropagation()"
          >
            <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

            <div class="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
              <div class="min-w-0">
                <h2 class="truncate text-base font-semibold text-foreground">Retry with Fresh URL</h2>
                <p class="truncate text-xs text-muted-foreground">
                  {{ retryTarget.title }}
                  @if (retryTarget.mediaType === 'series' && retryTarget.seasonKey >= 0 && retryTarget.episodeKey >= 0) {
                    · {{ formatEp(retryTarget.seasonKey, retryTarget.episodeKey) }}
                  }
                </p>
              </div>
              <button
                hlmBtn
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close retry modal"
                (click)="closeDirectRetryModal()"
              >
                <ng-icon name="lucideX" size="16" />
              </button>
            </div>

            <div class="flex-1 space-y-3.5 overflow-y-auto p-5">
              <div class="space-y-1.5">
                <label for="retry-fresh-url" class="text-xs font-semibold text-foreground">
                  Replacement HTTP(S) URL
                </label>
                <input
                  id="retry-fresh-url"
                  hlmInput
                  type="url"
                  class="font-mono text-xs"
                  placeholder="https://..."
                  [value]="directRetryUrl()"
                  (input)="directRetryUrl.set($any($event.target).value); directRetryError.set(null)"
                />
              </div>

              <div class="rounded-xl border border-border bg-muted/20">
                <button
                  type="button"
                  class="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs font-semibold text-foreground hover:bg-muted/40"
                  [attr.aria-expanded]="directRetryHeadersOpen()"
                  (click)="directRetryHeadersOpen.set(!directRetryHeadersOpen())"
                >
                  <span>Optional Request Headers</span>
                  <ng-icon
                    [name]="directRetryHeadersOpen() ? 'lucideChevronUp' : 'lucideChevronDown'"
                    size="14"
                    class="text-muted-foreground"
                  />
                </button>

                @if (directRetryHeadersOpen()) {
                  <div class="space-y-2.5 border-t border-border/70 p-3.5">
                    <div class="space-y-1">
                      <label for="retry-ua" class="text-[11px] font-medium text-muted-foreground">
                        User-Agent
                      </label>
                      <input
                        id="retry-ua"
                        hlmInput
                        class="h-8 text-xs"
                        placeholder="Mozilla/5.0 ..."
                        [value]="directRetryUserAgent()"
                        (input)="directRetryUserAgent.set($any($event.target).value)"
                      />
                    </div>
                    <div class="space-y-1">
                      <label for="retry-cookie" class="text-[11px] font-medium text-muted-foreground">
                        Cookie
                      </label>
                      <input
                        id="retry-cookie"
                        hlmInput
                        type="password"
                        class="h-8 text-xs"
                        placeholder="Optional cookie string..."
                        [value]="directRetryCookie()"
                        (input)="directRetryCookie.set($any($event.target).value)"
                      />
                    </div>
                    <div class="space-y-1">
                      <label for="retry-referer" class="text-[11px] font-medium text-muted-foreground">
                        Referer
                      </label>
                      <input
                        id="retry-referer"
                        hlmInput
                        class="h-8 text-xs"
                        placeholder="https://..."
                        [value]="directRetryReferer()"
                        (input)="directRetryReferer.set($any($event.target).value)"
                      />
                    </div>
                    <div class="space-y-1">
                      <label for="retry-custom-headers" class="text-[11px] font-medium text-muted-foreground">
                        Additional Headers (<code class="font-mono">Header-Name: value</code>)
                      </label>
                      <textarea
                        id="retry-custom-headers"
                        rows="2"
                        class="w-full rounded-lg border border-input bg-background px-3 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                        placeholder="Authorization: Bearer ..."
                        [value]="directRetryCustomHeaders()"
                        (input)="directRetryCustomHeaders.set($any($event.target).value)"
                      ></textarea>
                    </div>
                  </div>
                }
              </div>

              <label class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <hlm-switch
                  [checked]="directRetrySkipRedirect()"
                  (checkedChange)="directRetrySkipRedirect.set($event)"
                />
                <span>Skip redirect pre-probe (recommended for signed / single-use links)</span>
              </label>

              @if (directRetryError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertCircle" size="15" />
                  <div hlmAlertDescription class="text-xs">{{ directRetryError() }}</div>
                </div>
              }
            </div>

            <div class="flex justify-end gap-2 border-t border-border bg-card px-5 py-3">
              <button
                hlmBtn
                type="button"
                variant="outline"
                [disabled]="directRetrySubmitting()"
                (click)="closeDirectRetryModal()"
              >
                Cancel
              </button>
              <button
                hlmBtn
                type="button"
                [disabled]="directRetrySubmitting() || directRetryUrl().trim().length === 0"
                (click)="submitDirectRetry()"
              >
                <ng-icon name="lucideRotateCcw" size="14" />
                {{ directRetrySubmitting() ? 'Queueing...' : 'Retry Download' }}
              </button>
            </div>
          </div>
        </div>
      }
    </div>
  `,
})
export class DownloadsComponent implements OnInit, OnDestroy {
  protected readonly store = inject(DownloadsStoreService);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  protected readonly historyPageSize = 20;

  protected readonly activeTab = signal<'active' | 'history'>('active');
  protected readonly busyId = signal<number | null>(null);
  protected readonly providers = signal<FulfillmentProviderDTO[]>([]);
  protected readonly selectedProvider = signal<string>('all');

  protected readonly providerMap = computed<ReadonlyMap<string, FulfillmentProviderDTO>>(() => {
    const map = new Map<string, FulfillmentProviderDTO>();
    for (const provider of this.providers()) {
      map.set(provider.id, provider);
    }
    return map;
  });

  protected readonly providerFilterOptions = computed(() =>
    buildDownloadsProviderFilterOptions(
      this.providers(),
      this.store.activeDownloads(),
      this.selectedProvider(),
    ),
  );

  protected readonly selectedProviderLabel = computed(() => {
    const selected = this.selectedProvider();
    if (selected === 'all') return 'All';
    const meta = this.providerMap().get(selected);
    return meta?.shortLabel || meta?.displayName || formatFallbackProviderLabel(selected);
  });

  protected readonly filteredActiveDownloads = computed(() => {
    const selected = this.selectedProvider();
    const active = this.store.activeDownloads();
    if (selected === 'all') return active;
    return active.filter((dl) => normalizeDownloadSourceProvider(dl.sourceProvider) === selected);
  });

  protected readonly directRetryTarget = signal<DownloadDTO | null>(null);
  protected readonly directRetryUrl = signal<string>('');
  protected readonly directRetryHeadersOpen = signal<boolean>(false);
  protected readonly directRetryUserAgent = signal<string>('');
  protected readonly directRetryCookie = signal<string>('');
  protected readonly directRetryReferer = signal<string>('');
  protected readonly directRetryCustomHeaders = signal<string>('');
  protected readonly directRetrySkipRedirect = signal<boolean>(true);
  protected readonly directRetrySubmitting = signal<boolean>(false);
  protected readonly directRetryError = signal<string | null>(null);

  protected readonly historyDownloads = signal<DownloadDTO[]>([]);
  protected readonly historyPage = signal<number>(1);
  protected readonly historyTotal = signal<number>(0);
  protected readonly historyTotalPages = signal<number>(1);
  protected readonly loadingHistory = signal<boolean>(false);
  protected readonly historyError = signal<string | null>(null);

  protected readonly currentDownloads = computed(() =>
    this.activeTab() === 'active' ? this.filteredActiveDownloads() : this.historyDownloads(),
  );

  private historyLoadSeq = 0;
  private historyReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHistoryRevision = this.store.downloadsHistoryRevision();

  constructor() {
    effect(() => {
      const rev = this.store.downloadsHistoryRevision();
      if (rev === this.lastHistoryRevision) return;
      this.lastHistoryRevision = rev;
      this.scheduleHistoryReload();
    });
  }

  ngOnInit(): void {
    void this.store.refreshDownloads();
    void this.loadProviders();
    void this.loadHistoryPage(1);
  }

  ngOnDestroy(): void {
    this.historyLoadSeq += 1;
    if (this.historyReloadTimer) {
      clearTimeout(this.historyReloadTimer);
      this.historyReloadTimer = null;
    }
  }

  protected selectTab(tab: 'active' | 'history'): void {
    this.activeTab.set(tab);
    if (tab === 'history') {
      void this.loadHistoryPage(this.historyPage(), { silent: this.historyDownloads().length > 0 });
    }
  }

  protected selectProviderFilter(providerId: string): void {
    if (this.selectedProvider() === providerId) return;
    this.selectedProvider.set(providerId);
    this.historyPage.set(1);
    this.historyDownloads.set([]);
    this.historyError.set(null);
    if (this.historyReloadTimer) {
      clearTimeout(this.historyReloadTimer);
      this.historyReloadTimer = null;
    }
    void this.loadHistoryPage(1, { silent: this.activeTab() !== 'history' });
  }

  protected refreshAll(): void {
    void this.store.refreshDownloads();
    if (this.providers().length === 0) {
      void this.loadProviders();
    }
    void this.loadHistoryPage(this.historyPage());
  }

  protected onHistoryPageChange(nextPage: number): void {
    this.historyPage.set(nextPage);
    void this.loadHistoryPage(nextPage, { scrollTop: true });
  }

  private async loadProviders(): Promise<void> {
    try {
      const res = await this.api.get<ProvidersResponse>('/api/providers');
      this.providers.set(sortProvidersByOrder(res.providers ?? []));
    } catch {
      // Fallback provider formatting and retry strategies keep Downloads functional
    }
  }

  private scheduleHistoryReload(): void {
    if (this.historyReloadTimer) return;
    this.historyReloadTimer = setTimeout(() => {
      this.historyReloadTimer = null;
      void this.loadHistoryPage(this.historyPage(), { silent: true });
    }, 150);
  }

  private async loadHistoryPage(
    targetPage: number,
    options?: { silent?: boolean; allowClamp?: boolean; scrollTop?: boolean },
  ): Promise<void> {
    const seq = ++this.historyLoadSeq;
    const silent = options?.silent ?? false;
    const allowClamp = options?.allowClamp ?? true;
    const selectedProvider = this.selectedProvider();

    if (!silent) {
      this.loadingHistory.set(true);
    }

    try {
      const params: Record<string, string | number> = {
        status: HISTORY_STATUS_QUERY,
        page: targetPage,
        pageSize: this.historyPageSize,
      };
      if (selectedProvider !== 'all') {
        params['sourceProvider'] = selectedProvider;
      }

      const res = await this.api.get<DownloadsListResponse>('/api/downloads', params);
      if (seq !== this.historyLoadSeq) return;

      const pagination = res.pagination ?? {
        page: targetPage,
        pageSize: this.historyPageSize,
        total: res.downloads.length,
        totalPages: 1,
      };

      if (res.downloads.length === 0 && targetPage > 1 && allowClamp) {
        const clampedPage = Math.max(1, Math.min(targetPage - 1, pagination.totalPages));
        if (clampedPage !== targetPage) {
          this.historyPage.set(clampedPage);
          await this.loadHistoryPage(clampedPage, { silent, allowClamp: false });
          return;
        }
      }

      this.historyDownloads.set(res.downloads);
      this.historyPage.set(pagination.page);
      this.historyTotal.set(pagination.total);
      this.historyTotalPages.set(pagination.totalPages);
      this.historyError.set(null);

      if (options?.scrollTop && typeof globalThis.window?.scrollTo === 'function') {
        try {
          globalThis.window.scrollTo({ top: 0, behavior: 'smooth' });
        } catch {
          globalThis.window.scrollTo(0, 0);
        }
      }
    } catch (err) {
      if (seq !== this.historyLoadSeq) return;
      if (!silent) {
        this.historyError.set(
          err instanceof ApiError ? err.message : 'Unable to load download history right now.',
        );
      }
    } finally {
      if (seq === this.historyLoadSeq) {
        this.loadingHistory.set(false);
      }
    }
  }

  protected isActive(status: DownloadDTO['status']): boolean {
    return (
      status === 'queued' ||
      status === 'downloading' ||
      status === 'paused' ||
      status === 'validating' ||
      status === 'moving'
    );
  }

  protected isTerminal(status: DownloadDTO['status']): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled';
  }

  protected progressPercent(dl: DownloadDTO): number {
    return computeDownloadPercent(dl);
  }

  protected formatEp(season: number, episode: number): string {
    return formatEpisodeCode(season, episode);
  }

  protected formatSize(bytes: number | null | undefined): string {
    return formatBytes(bytes);
  }

  protected providerBadgeInfo(dl: DownloadDTO): DownloadProviderBadgeInfo | null {
    return resolveDownloadProviderBadge(dl.sourceProvider, this.providerMap());
  }

  protected providerBadge(dl: DownloadDTO): string | null {
    return this.providerBadgeInfo(dl)?.label ?? null;
  }

  protected retryStrategy(dl: DownloadDTO): ProviderRetryStrategy {
    return resolveDownloadRetryStrategy(dl, this.providerMap());
  }

  protected requiresFreshUrlRetry(dl: DownloadDTO): boolean {
    return this.retryStrategy(dl) === 'fresh_url_required';
  }

  protected retryButtonLabel(dl: DownloadDTO): string {
    return resolveDownloadRetryButtonLabel(this.retryStrategy(dl));
  }

  protected isExtraFile(dl: DownloadDTO): boolean {
    return isUncategorizedDownload(dl);
  }

  protected openDirectRetryModal(dl: DownloadDTO): void {
    this.directRetryTarget.set(dl);
    this.directRetryUrl.set('');
    this.directRetryHeadersOpen.set(false);
    this.directRetryUserAgent.set('');
    this.directRetryCookie.set('');
    this.directRetryReferer.set('');
    this.directRetryCustomHeaders.set('');
    this.directRetrySkipRedirect.set(true);
    this.directRetryError.set(null);
  }

  protected closeDirectRetryModal(): void {
    if (this.directRetrySubmitting()) return;
    this.directRetryTarget.set(null);
    this.directRetryError.set(null);
  }

  protected async submitDirectRetry(): Promise<void> {
    const target = this.directRetryTarget();
    if (!target || this.directRetrySubmitting()) return;

    const built = buildDirectUrlRetryPayload({
      url: this.directRetryUrl(),
      userAgent: this.directRetryUserAgent(),
      cookie: this.directRetryCookie(),
      referer: this.directRetryReferer(),
      customHeaders: this.directRetryCustomHeaders(),
      skipRedirectResolve: this.directRetrySkipRedirect(),
    });
    if (!built.payload || built.errors.length > 0) {
      this.directRetryError.set(built.errors[0] ?? 'Invalid retry parameters.');
      return;
    }

    this.directRetrySubmitting.set(true);
    this.directRetryError.set(null);
    try {
      await this.store.retryDownload(target.id, built.payload);
      this.directRetryTarget.set(null);
      this.activeTab.set('active');
      const providerLabel = this.providerBadge(target) ?? 'Direct URL';
      this.toast.success(`Re-queued ${target.title} with fresh ${providerLabel}`);
      void this.loadHistoryPage(this.historyPage(), { silent: true });
    } catch (err) {
      this.directRetryError.set(
        err instanceof ApiError ? err.message : 'Unable to retry download with the supplied URL.',
      );
    } finally {
      this.directRetrySubmitting.set(false);
    }
  }

  protected statusLabel(status: DownloadDTO['status']): string {
    if (status === 'queued') return 'QUEUING';
    return status.toUpperCase();
  }

  protected statusTelemetry(dl: DownloadDTO): string {
    if (dl.status === 'queued') return 'Queuing...';
    if (dl.status === 'downloading') {
      const parts: string[] = [];
      const speed = formatSpeedLabel(dl.speedBytes);
      if (speed) parts.push(speed);
      const eta = formatEta(dl.etaSeconds);
      if (eta) parts.push(eta);
      return parts.length > 0 ? parts.join(' · ') : 'Downloading...';
    }
    if (dl.status === 'validating') return 'Validating media container...';
    if (dl.status === 'moving') return 'Moving atomically to library...';
    return dl.status;
  }

  protected async pause(dl: DownloadDTO): Promise<void> {
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.pauseDownload(dl.id);
      this.toast.info(`Paused ${dl.title}`);
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to pause download.');
    } finally {
      this.busyId.set(null);
    }
  }

  protected async resume(dl: DownloadDTO): Promise<void> {
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.resumeDownload(dl.id);
      this.toast.info(`Resumed ${dl.title}`);
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to resume download.');
    } finally {
      this.busyId.set(null);
    }
  }

  protected async cancel(dl: DownloadDTO): Promise<void> {
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.cancelDownload(dl.id);
      this.toast.info(`Cancelled ${dl.title}`);
      void this.loadHistoryPage(this.historyPage(), { silent: true });
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to cancel download.');
    } finally {
      this.busyId.set(null);
    }
  }

  protected async retry(dl: DownloadDTO): Promise<void> {
    const strategy = this.retryStrategy(dl);
    if (strategy === 'fresh_url_required') {
      this.openDirectRetryModal(dl);
      return;
    }
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.retryDownload(dl.id);
      this.activeTab.set('active');
      const providerLabel = this.providerBadge(dl) ?? 'Provider';
      this.toast.success(
        strategy === 'auto_resolve_ref'
          ? `Re-queued ${dl.title} (${providerLabel} will re-resolve link on dispatch)`
          : `Re-queued ${dl.title} with fresh stream URL`,
      );
      void this.loadHistoryPage(this.historyPage(), { silent: true });
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : 'Could not re-fetch a fresh stream URL. Open the title page to choose a new source.';
      this.toast.error(msg);
    } finally {
      this.busyId.set(null);
    }
  }

  protected async removeHistory(dl: DownloadDTO): Promise<void> {
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.deleteDownloadHistory(dl.id);
      this.toast.info(
        `Removed "${dl.title}" from history`,
        'Downloaded media files remain untouched.',
      );
      await this.loadHistoryPage(this.historyPage(), { silent: true });
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to remove history entry.');
    } finally {
      this.busyId.set(null);
    }
  }
}
