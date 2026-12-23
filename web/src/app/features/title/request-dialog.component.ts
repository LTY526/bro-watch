import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideCheck, lucideX } from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { ApiError, ApiService, createIdempotencyKey } from '../../core/api.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  CatalogMetaDTO,
  CreateRequestPayload,
  CreateRequestResponse,
} from '../../core/models';
import { ToastService } from '../../core/toast.service';
import { formatDedupeRequestSummary, formatEpisodeCode } from '../requests/requests.utils';
import type { BatchEpisodeSelection } from './source-picker.utils';

@Component({
  selector: 'app-request-dialog',
  standalone: true,
  imports: [HlmButton, HlmAlert, HlmAlertDescription, NgIcon],
  viewProviders: [provideIcons({ lucideCheck, lucideX })],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open()) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="'Request ' + meta().title"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <div class="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
            <div class="min-w-0">
              <h2 class="truncate text-base font-semibold text-foreground">
                Request {{ meta().title }}
              </h2>
              <p class="text-xs text-muted-foreground">
                {{ meta().mediaType === 'movie' ? 'Movie' : 'TV Series' }}
                @if (meta().year) { · {{ meta().year }} }
              </p>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close request dialog"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 space-y-4 overflow-y-auto p-5">
            <div class="rounded-xl border border-border bg-muted/35 p-3.5 text-xs">
              @if (meta().mediaType === 'movie') {
                <div class="font-medium text-foreground">
                  Movie request for {{ meta().title }}
                  @if (meta().year) { ({{ meta().year }}) }
                </div>
              } @else {
                <div class="font-medium text-foreground">
                  {{ selectedEpisodes().length }} episode{{ selectedEpisodes().length === 1 ? '' : 's' }} selected
                </div>
                <div class="mt-1.5 flex flex-wrap gap-1.5 font-mono text-[11px] text-muted-foreground">
                  @for (label of episodePreviewLabels(); track label) {
                    <span class="rounded border border-border bg-card px-1.5 py-0.5">{{ label }}</span>
                  }
                  @if (remainingEpisodeCount() > 0) {
                    <span class="px-1 py-0.5">+{{ remainingEpisodeCount() }} more</span>
                  }
                </div>
              }
            </div>

            <div class="space-y-1.5">
              <label for="request-note" class="text-xs font-medium text-muted-foreground">
                Optional note for admin
              </label>
              <textarea
                id="request-note"
                rows="3"
                maxlength="1000"
                class="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="e.g. Prefer 4K HDR or dual audio if available"
                [value]="note()"
                (input)="note.set($any($event.target).value)"
              ></textarea>
            </div>

            @if (errorMessage()) {
              <div hlmAlert variant="destructive">
                <div hlmAlertDescription>{{ errorMessage() }}</div>
              </div>
            }
          </div>

          <div class="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" [disabled]="submitting()" (click)="close()">
              Cancel
            </button>
            <button
              hlmBtn
              type="button"
              [disabled]="submitting() || (meta().mediaType === 'series' && selectedEpisodes().length === 0)"
              (click)="submit()"
            >
              <ng-icon name="lucideCheck" size="15" />
              {{ submitting() ? 'Submitting...' : 'Submit Request' }}
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class RequestDialogComponent {
  private readonly api = inject(ApiService);
  private readonly store = inject(DownloadsStoreService);
  private readonly toast = inject(ToastService);

  readonly open = input.required<boolean>();
  readonly meta = input.required<CatalogMetaDTO>();
  readonly selectedEpisodes = input<readonly BatchEpisodeSelection[]>([]);

  readonly closed = output<void>();
  readonly submitted = output<CreateRequestResponse>();

  protected readonly note = signal<string>('');
  protected readonly submitting = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly episodePreviewLabels = computed(() =>
    this.selectedEpisodes()
      .slice(0, 12)
      .map((ep) => formatEpisodeCode(ep.season, ep.episode)),
  );

  protected readonly remainingEpisodeCount = computed(() =>
    Math.max(0, this.selectedEpisodes().length - 12),
  );

  protected close(): void {
    if (this.submitting()) return;
    this.errorMessage.set(null);
    this.note.set('');
    this.closed.emit();
  }

  protected async submit(): Promise<void> {
    if (this.submitting()) return;

    const currentMeta = this.meta();
    const trimmedNote = this.note().trim();

    const payload: CreateRequestPayload = {
      mediaType: currentMeta.mediaType,
      imdbId: currentMeta.imdbId,
      title: currentMeta.title,
      year: currentMeta.year ?? null,
      posterUrl: currentMeta.posterUrl ?? null,
      note: trimmedNote.length > 0 ? trimmedNote : null,
      ...(currentMeta.mediaType === 'series'
        ? {
            episodes: this.selectedEpisodes().map((ep) => ({
              season: ep.season,
              episode: ep.episode,
              episodeTitle: ep.episodeTitle ?? null,
            })),
          }
        : {}),
    };

    this.submitting.set(true);
    this.errorMessage.set(null);

    try {
      const response = await this.api.post<CreateRequestResponse>('/api/requests', payload, {
        headers: { 'Idempotency-Key': createIdempotencyKey('req') },
      });

      const summary = formatDedupeRequestSummary(response);
      if (summary.variant === 'success') {
        this.toast.success(summary.message);
      } else {
        this.toast.info(summary.message);
      }

      if (response.request) {
        this.store.upsertRequest(response.request);
      } else {
        void this.store.refreshRequests();
      }

      this.note.set('');
      this.submitted.emit(response);
      this.closed.emit();
    } catch (err) {
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Failed to submit request. Please try again.',
      );
    } finally {
      this.submitting.set(false);
    }
  }
}
