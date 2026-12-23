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
  lucideDownload,
  lucidePause,
  lucidePlay,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideTrash2,
  lucideXCircle,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmCard } from '@spartan-ng/helm/card';
import { HlmProgress, HlmProgressIndicator } from '@spartan-ng/helm/progress';
import { ApiError, ApiService } from '../../core/api.service';
import {
  DownloadsStoreService,
  computeDownloadPercent,
  formatSpeedLabel,
} from '../../core/downloads-store.service';
import type { DownloadDTO, DownloadsListResponse } from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { PaginationComponent } from '../../shared/pagination.component';
import { formatBytes, formatEpisodeCode, formatEta } from '../requests/requests.utils';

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
    HlmProgress,
    HlmProgressIndicator,
    NgIcon,
    PaginationComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideDownload,
      lucideRefreshCw,
      lucidePause,
      lucidePlay,
      lucideXCircle,
      lucideRotateCcw,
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
          Active Queue ({{ store.activeDownloads().length }})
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
          <section hlmCard class="space-y-3 p-4">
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
                    {{ dl.status.toUpperCase() }}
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
                  <button
                    hlmBtn
                    type="button"
                    size="sm"
                    [disabled]="busyId() === dl.id"
                    (click)="retry(dl)"
                  >
                    <ng-icon name="lucideRotateCcw" size="13" />
                    Retry (Re-fetch URL)
                  </button>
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
                {{ activeTab() === 'active' ? 'No active downloads' : 'No download history yet' }}
              </h2>
              <p class="mt-1 text-xs text-muted-foreground">
                {{
                  activeTab() === 'active'
                    ? 'Queue media from Search or fulfill a user request to watch live progress here.'
                    : 'Completed, failed, and cancelled transfers will appear here.'
                }}
              </p>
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

  protected readonly historyDownloads = signal<DownloadDTO[]>([]);
  protected readonly historyPage = signal<number>(1);
  protected readonly historyTotal = signal<number>(0);
  protected readonly historyTotalPages = signal<number>(1);
  protected readonly loadingHistory = signal<boolean>(false);
  protected readonly historyError = signal<string | null>(null);

  protected readonly currentDownloads = computed(() =>
    this.activeTab() === 'active' ? this.store.activeDownloads() : this.historyDownloads(),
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

  protected refreshAll(): void {
    void this.store.refreshDownloads();
    void this.loadHistoryPage(this.historyPage());
  }

  protected onHistoryPageChange(nextPage: number): void {
    this.historyPage.set(nextPage);
    void this.loadHistoryPage(nextPage, { scrollTop: true });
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

    if (!silent) {
      this.loadingHistory.set(true);
    }

    try {
      const res = await this.api.get<DownloadsListResponse>('/api/downloads', {
        status: HISTORY_STATUS_QUERY,
        page: targetPage,
        pageSize: this.historyPageSize,
      });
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
      if (seq === this.historyLoadSeq && !silent) {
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

  protected statusTelemetry(dl: DownloadDTO): string {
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
    if (this.busyId() !== null) return;
    this.busyId.set(dl.id);
    try {
      await this.store.retryDownload(dl.id);
      this.activeTab.set('active');
      this.toast.success(`Re-queued ${dl.title} with fresh stream URL`);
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
