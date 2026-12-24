import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideAlertTriangle, lucideCheck, lucideCoins, lucideX } from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmButton } from '@spartan-ng/helm/button';
import { ApiError, ApiService, createIdempotencyKey } from '../../core/api.service';
import {
  type InsufficientCreditsInfo,
  formatRefillTime,
  isRequestBlockedByCredits,
  parseInsufficientCreditsError,
} from '../../core/credits.utils';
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
  imports: [HlmButton, HlmAlert, HlmAlertTitle, HlmAlertDescription, NgIcon],
  viewProviders: [provideIcons({ lucideAlertTriangle, lucideCheck, lucideCoins, lucideX })],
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

            @if (creditsEnabled() && creditSummary(); as credits) {
              <div
                class="flex items-start justify-between gap-3 rounded-xl border border-border bg-muted/30 px-3.5 py-2.5 text-xs"
              >
                <div class="flex items-start gap-2">
                  <ng-icon name="lucideCoins" size="15" class="mt-0.5 shrink-0 accent-text" />
                  <div class="space-y-0.5">
                    <div class="font-medium text-foreground">
                      @if (credits.unlimited) {
                        Request cost: Unlimited
                      } @else {
                        Request cost: 1 credit
                      }
                    </div>
                    <p class="text-[11px] text-muted-foreground">
                      @if (credits.unlimited) {
                        Administrator accounts have unlimited request credits.
                      } @else {
                        1 credit covers this entire request. Duplicates and items already in your library cost 0 credits.
                      }
                    </p>
                  </div>
                </div>
                <div class="shrink-0 text-right font-mono">
                  @if (credits.unlimited) {
                    <span class="accent-tint-bg accent-text inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold">
                      ∞
                    </span>
                  } @else {
                    <span
                      class="inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold"
                      [class]="
                        (credits.balance ?? 0) === 0
                          ? 'bg-destructive/15 text-destructive'
                          : 'accent-tint-bg accent-text'
                      "
                    >
                      {{ credits.balance ?? 0 }} / {{ credits.dailyAllowance ?? credits.defaultDailyCredits }}
                    </span>
                    <div class="mt-0.5 text-[10px] text-muted-foreground">remaining</div>
                  }
                </div>
              </div>

              @if (blockedByCredits() && !insufficientCreditsError()) {
                <div hlmAlert variant="destructive">
                  <ng-icon name="lucideAlertTriangle" size="16" />
                  <h3 hlmAlertTitle>No request credits remaining</h3>
                  <p hlmAlertDescription class="text-xs">
                    You have 0 of {{ credits.dailyAllowance ?? credits.defaultDailyCredits }} daily
                    credits left. Your credits refill at
                    <span class="font-medium">{{ nextRefillLabel() }}</span>.
                  </p>
                </div>
              }
            }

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

            @if (insufficientCreditsError(); as creditErr) {
              <div hlmAlert variant="destructive">
                <ng-icon name="lucideAlertTriangle" size="16" />
                <h3 hlmAlertTitle>Insufficient request credits</h3>
                <p hlmAlertDescription class="text-xs">
                  This request requires {{ creditErr.required }}
                  credit{{ creditErr.required === 1 ? '' : 's' }}, and you currently have
                  {{ creditErr.balance }} remaining. Your credits refill at
                  <span class="font-medium">{{ formatServerRefill(creditErr.nextRefillAt) }}</span>.
                </p>
              </div>
            } @else if (errorMessage()) {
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
              [disabled]="submitDisabled()"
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
  protected readonly insufficientCreditsError = signal<InsufficientCreditsInfo | null>(null);

  protected readonly creditSummary = this.store.creditSummary;
  protected readonly creditsEnabled = this.store.creditsEnabled;

  protected readonly blockedByCredits = computed(() =>
    isRequestBlockedByCredits(this.creditSummary()),
  );

  protected readonly nextRefillLabel = computed(() => {
    const summary = this.creditSummary();
    return formatRefillTime(summary?.nextRefillAt, summary?.serverTimezone);
  });

  protected readonly submitDisabled = computed(
    () =>
      this.submitting() ||
      this.blockedByCredits() ||
      (this.meta().mediaType === 'series' && this.selectedEpisodes().length === 0),
  );

  protected readonly episodePreviewLabels = computed(() =>
    this.selectedEpisodes()
      .slice(0, 12)
      .map((ep) => formatEpisodeCode(ep.season, ep.episode)),
  );

  protected readonly remainingEpisodeCount = computed(() =>
    Math.max(0, this.selectedEpisodes().length - 12),
  );

  constructor() {
    effect(() => {
      if (this.open()) {
        this.errorMessage.set(null);
        this.insufficientCreditsError.set(null);
        void this.store.refreshCredits();
      }
    });

    effect(() => {
      if (!this.creditsEnabled()) {
        this.insufficientCreditsError.set(null);
      }
    });
  }

  protected formatServerRefill(nextRefillAt: number | null): string {
    return formatRefillTime(nextRefillAt, this.creditSummary()?.serverTimezone);
  }

  protected close(): void {
    if (this.submitting()) return;
    this.errorMessage.set(null);
    this.insufficientCreditsError.set(null);
    this.note.set('');
    this.closed.emit();
  }

  protected async submit(): Promise<void> {
    if (this.submitDisabled()) return;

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
    this.insufficientCreditsError.set(null);

    try {
      const response = await this.api.post<CreateRequestResponse>('/api/requests', payload, {
        headers: { 'Idempotency-Key': createIdempotencyKey('req') },
      });

      if (response.creditSummary) {
        this.store.applyCreditSummary(response.creditSummary);
      }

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
      const creditErr = parseInsufficientCreditsError(err);
      if (creditErr) {
        this.insufficientCreditsError.set(creditErr);
        const current = this.creditSummary();
        if (current) {
          this.store.applyCreditSummary({
            ...current,
            balance: creditErr.balance,
            dailyAllowance: creditErr.dailyAllowance ?? current.dailyAllowance,
            nextRefillAt: creditErr.nextRefillAt ?? current.nextRefillAt,
          });
        } else {
          void this.store.refreshCredits();
        }
      } else {
        this.errorMessage.set(
          err instanceof ApiError ? err.message : 'Failed to submit request. Please try again.',
        );
      }
    } finally {
      this.submitting.set(false);
    }
  }
}
