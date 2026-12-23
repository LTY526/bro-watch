import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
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
import { ApiError } from '../../core/api.service';
import {
  DownloadsStoreService,
  computeDownloadPercent,
  formatSpeedLabel,
} from '../../core/downloads-store.service';
import type { DownloadDTO } from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { formatBytes, formatEpisodeCode, formatEta } from '../requests/requests.utils';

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
            [disabled]="store.loadingDownloads()"
            (click)="store.refreshDownloads()"
          >
            <ng-icon name="lucideRefreshCw" size="14" [class.animate-spin]="store.loadingDownloads()" />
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
          (click)="activeTab.set('active')"
        >
          Active Queue ({{ store.activeDownloads().length }})
        </button>
        <button
          hlmBtn
          type="button"
          size="sm"
          class="rounded-full"
          [variant]="activeTab() === 'history' ? 'default' : 'outline'"
          (click)="activeTab.set('history')"
        >
          History ({{ store.historyDownloads().length }})
        </button>
      </div>

      @if (activeTab() === 'history' && store.historyDownloads().length > 0) {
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
      </div>
    </div>
  `,
})
export class DownloadsComponent implements OnInit {
  protected readonly store = inject(DownloadsStoreService);
  private readonly toast = inject(ToastService);

  protected readonly activeTab = signal<'active' | 'history'>('active');
  protected readonly busyId = signal<number | null>(null);

  protected readonly currentDownloads = computed(() =>
    this.activeTab() === 'active' ? this.store.activeDownloads() : this.store.historyDownloads(),
  );

  ngOnInit(): void {
    void this.store.refreshDownloads();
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
    } catch (err) {
      this.toast.error(err instanceof ApiError ? err.message : 'Unable to remove history entry.');
    } finally {
      this.busyId.set(null);
    }
  }
}
