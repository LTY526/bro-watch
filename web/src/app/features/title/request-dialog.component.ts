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
import {
  lucideAlertTriangle,
  lucideCheck,
  lucideCoins,
  lucideMail,
  lucidePlus,
  lucideRefreshCw,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { HlmSwitch } from '@spartan-ng/helm/switch';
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
  NotificationTargetDTO,
  NotificationTargetResponse,
  NotificationTargetsListResponse,
} from '../../core/models';
import {
  MAX_NOTIFICATION_TARGETS_PER_CHANNEL,
  buildCreateRequestNotifyTargets,
  computeInitialNotifySelection,
  isRequestSubmitBlockedByEmail,
  isTargetEmailSelected,
  toggleSelectedTargetEmail,
  validateEmailTargetInput,
} from '../../core/notifications.utils';
import { ToastService } from '../../core/toast.service';
import { formatDedupeRequestSummary, formatEpisodeCode } from '../requests/requests.utils';
import type { BatchEpisodeSelection } from './source-picker.utils';

@Component({
  selector: 'app-request-dialog',
  standalone: true,
  imports: [
    HlmButton,
    HlmBadge,
    HlmInput,
    HlmSwitch,
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertTriangle,
      lucideCheck,
      lucideCoins,
      lucideMail,
      lucidePlus,
      lucideRefreshCw,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open()) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/65 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[min(92dvh,calc(100dvh-env(safe-area-inset-top,0px)-1rem))] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:max-h-[88vh] sm:rounded-2xl sm:pb-0"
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

            @if (emailEnabled()) {
              <div class="space-y-3 rounded-xl border border-border bg-muted/25 p-3.5">
                <div class="flex items-center justify-between gap-3">
                  <label class="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                    <ng-icon name="lucideMail" size="15" class="shrink-0 accent-text" />
                    <span>Notify me by email when ready</span>
                  </label>
                  <hlm-switch
                    [checked]="notifyByEmail()"
                    [disabled]="submitting()"
                    (checkedChange)="onNotifyToggle($event)"
                  />
                </div>

                @if (notifyByEmail()) {
                  @if (loadingTargets()) {
                    <div class="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <ng-icon name="lucideRefreshCw" size="13" class="animate-spin" />
                      Loading saved emails…
                    </div>
                  } @else {
                    @if (targetsError()) {
                      <p class="text-xs text-destructive">{{ targetsError() }}</p>
                    }

                    @if (savedTargets().length > 0) {
                      <div class="space-y-1.5">
                        <div class="flex items-center justify-between text-[11px] text-muted-foreground">
                          <span>Select email addresses ({{ selectedTargetEmails().length }} selected)</span>
                          <span class="font-mono">
                            {{ savedTargets().length }} / {{ maxTargetsPerChannel() }} saved
                          </span>
                        </div>

                        <div class="flex flex-wrap gap-1.5">
                          @for (target of savedTargets(); track target.id) {
                            @let selected = isTargetSelected(target.target);
                            <button
                              type="button"
                              class="inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              [class]="
                                selected
                                  ? 'border-ring accent-tint-bg accent-text font-semibold'
                                  : 'border-border bg-card text-foreground hover:bg-muted/60'
                              "
                              [attr.aria-pressed]="selected"
                              [disabled]="submitting()"
                              (click)="toggleTargetSelection(target.target)"
                            >
                              @if (selected) {
                                <ng-icon name="lucideCheck" size="12" class="shrink-0" />
                              }
                              <span class="truncate">{{ target.target }}</span>
                              @if (target.label) {
                                <span class="truncate text-[10px] opacity-75">({{ target.label }})</span>
                              }
                            </button>
                          }
                        </div>
                      </div>
                    } @else {
                      <p class="text-xs text-muted-foreground">
                        No saved email addresses yet. Add one below to receive an email when this request finishes.
                      </p>
                    }

                    @if (!atTargetLimit()) {
                      @if (inlineAddOpen() || savedTargets().length === 0) {
                        <div class="space-y-1.5 pt-0.5">
                          <div class="flex items-center gap-1.5">
                            <input
                              hlmInput
                              type="email"
                              autocomplete="email"
                              placeholder="Add email address..."
                              class="h-8 flex-1 text-xs"
                              [disabled]="addingInlineTarget() || submitting()"
                              [value]="inlineEmailInput()"
                              (input)="inlineEmailInput.set($any($event.target).value); inlineAddError.set(null)"
                              (keydown.enter)="$event.preventDefault(); saveInlineEmailTarget()"
                            />
                            <button
                              hlmBtn
                              type="button"
                              size="sm"
                              class="h-8 shrink-0 px-2.5 text-xs"
                              [disabled]="addingInlineTarget() || submitting() || inlineEmailInput().trim().length === 0"
                              (click)="saveInlineEmailTarget()"
                            >
                              {{ addingInlineTarget() ? 'Saving…' : 'Save' }}
                            </button>
                            @if (savedTargets().length > 0) {
                              <button
                                hlmBtn
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label="Cancel add email"
                                [disabled]="addingInlineTarget()"
                                (click)="cancelInlineAdd()"
                              >
                                <ng-icon name="lucideX" size="13" />
                              </button>
                            }
                          </div>
                          @if (inlineAddError()) {
                            <p class="text-[11px] text-destructive">{{ inlineAddError() }}</p>
                          }
                        </div>
                      } @else {
                        <button
                          type="button"
                          class="inline-flex items-center gap-1 text-xs font-medium accent-text hover:underline"
                          [disabled]="submitting()"
                          (click)="openInlineAdd()"
                        >
                          <ng-icon name="lucidePlus" size="13" />
                          Add email
                        </button>
                      }
                    } @else {
                      <div class="flex items-center justify-between text-[11px] text-muted-foreground">
                        <span>Saved email limit reached.</span>
                        <span hlmBadge variant="outline" class="font-mono text-[10px]">
                          {{ savedTargets().length }} / {{ maxTargetsPerChannel() }}
                        </span>
                      </div>
                    }

                    @if (notifyNeedsSelection()) {
                      <p class="text-[11px] text-amber-600 dark:text-amber-400">
                        Select at least one saved email above, or turn off email notifications.
                      </p>
                    }
                  }
                }
              </div>
            }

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

  protected readonly savedTargets = signal<NotificationTargetDTO[]>([]);
  protected readonly maxTargetsPerChannel = signal<number>(MAX_NOTIFICATION_TARGETS_PER_CHANNEL);
  protected readonly loadingTargets = signal<boolean>(false);
  protected readonly targetsError = signal<string | null>(null);
  protected readonly notifyByEmail = signal<boolean>(false);
  protected readonly selectedTargetEmails = signal<string[]>([]);
  protected readonly inlineAddOpen = signal<boolean>(false);
  protected readonly inlineEmailInput = signal<string>('');
  protected readonly addingInlineTarget = signal<boolean>(false);
  protected readonly inlineAddError = signal<string | null>(null);

  private targetsLoadSeq = 0;

  protected readonly creditSummary = this.store.creditSummary;
  protected readonly creditsEnabled = this.store.creditsEnabled;
  protected readonly emailEnabled = this.store.emailEnabled;

  protected readonly blockedByCredits = computed(() =>
    isRequestBlockedByCredits(this.creditSummary()),
  );

  protected readonly atTargetLimit = computed(
    () => this.savedTargets().length >= this.maxTargetsPerChannel(),
  );

  protected readonly selectedNotifyTargetsPayload = computed(() =>
    buildCreateRequestNotifyTargets(
      this.notifyByEmail(),
      this.selectedTargetEmails(),
      this.savedTargets(),
      this.emailEnabled(),
    ),
  );

  protected readonly notifyNeedsSelection = computed(
    () =>
      this.emailEnabled() &&
      this.notifyByEmail() &&
      !this.loadingTargets() &&
      this.selectedNotifyTargetsPayload() === undefined,
  );

  protected readonly nextRefillLabel = computed(() => {
    const summary = this.creditSummary();
    return formatRefillTime(summary?.nextRefillAt, summary?.serverTimezone);
  });

  protected readonly submitDisabled = computed(
    () =>
      this.submitting() ||
      this.addingInlineTarget() ||
      this.blockedByCredits() ||
      isRequestSubmitBlockedByEmail({
        emailEnabled: this.emailEnabled(),
        loadingTargets: this.loadingTargets(),
        notifyByEmail: this.notifyByEmail(),
        notifyTargets: this.selectedNotifyTargetsPayload(),
      }) ||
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
        this.inlineAddOpen.set(false);
        this.inlineEmailInput.set('');
        this.inlineAddError.set(null);
        void this.store.refreshCredits();
      }
    });

    effect(() => {
      const isOpen = this.open();
      const enabled = this.emailEnabled();
      if (!isOpen) {
        this.targetsLoadSeq += 1;
        this.loadingTargets.set(false);
        return;
      }
      if (!enabled) {
        this.targetsLoadSeq += 1;
        this.loadingTargets.set(false);
        this.targetsError.set(null);
        this.notifyByEmail.set(false);
        this.selectedTargetEmails.set([]);
        this.inlineAddOpen.set(false);
        this.inlineEmailInput.set('');
        this.inlineAddError.set(null);
        return;
      }
      void this.loadNotificationTargets();
    });

    effect(() => {
      if (!this.creditsEnabled()) {
        this.insufficientCreditsError.set(null);
      }
    });
  }

  protected onNotifyToggle(checked: boolean): void {
    if (!this.emailEnabled()) return;
    this.notifyByEmail.set(checked);
    this.inlineAddError.set(null);
    if (checked && this.selectedTargetEmails().length === 0) {
      const defaults = computeInitialNotifySelection(this.savedTargets()).selectedTargets;
      if (defaults.length > 0) {
        this.selectedTargetEmails.set(defaults);
      }
    }
  }

  protected isTargetSelected(targetEmail: string): boolean {
    return isTargetEmailSelected(this.selectedTargetEmails(), targetEmail);
  }

  protected toggleTargetSelection(targetEmail: string): void {
    this.selectedTargetEmails.update((prev) => toggleSelectedTargetEmail(prev, targetEmail));
  }

  protected openInlineAdd(): void {
    this.inlineAddError.set(null);
    this.inlineAddOpen.set(true);
  }

  protected cancelInlineAdd(): void {
    this.inlineAddOpen.set(false);
    this.inlineEmailInput.set('');
    this.inlineAddError.set(null);
  }

  protected async saveInlineEmailTarget(): Promise<void> {
    if (!this.emailEnabled() || this.addingInlineTarget() || this.atTargetLimit()) return;

    const validation = validateEmailTargetInput(
      this.inlineEmailInput(),
      this.savedTargets(),
      this.maxTargetsPerChannel(),
    );
    if (!validation.ok) {
      this.inlineAddError.set(validation.error);
      return;
    }

    this.addingInlineTarget.set(true);
    this.inlineAddError.set(null);
    try {
      const res = await this.api.post<NotificationTargetResponse>(
        '/api/me/notification-targets',
        {
          channel: 'email',
          target: validation.normalizedEmail,
        },
      );
      this.savedTargets.update((list) => [...list, res.target]);
      this.selectedTargetEmails.update((prev) =>
        isTargetEmailSelected(prev, res.target.target) ? prev : [...prev, res.target.target],
      );
      this.inlineEmailInput.set('');
      this.inlineAddOpen.set(false);
      this.toast.success(`Saved ${res.target.target}`);
    } catch (err) {
      this.inlineAddError.set(
        err instanceof ApiError ? err.message : 'Unable to save email address.',
      );
    } finally {
      this.addingInlineTarget.set(false);
    }
  }

  private async loadNotificationTargets(): Promise<void> {
    const seq = ++this.targetsLoadSeq;
    this.loadingTargets.set(true);
    this.targetsError.set(null);
    try {
      const res = await this.api.get<NotificationTargetsListResponse>(
        '/api/me/notification-targets',
        { channel: 'email' },
      );
      if (seq !== this.targetsLoadSeq) return;
      if (typeof res.emailEnabled === 'boolean') {
        this.store.applyEmailConfigEnabled(res.emailEnabled);
        if (!res.emailEnabled) {
          this.notifyByEmail.set(false);
          this.selectedTargetEmails.set([]);
          return;
        }
      }
      this.savedTargets.set(res.targets);
      if (typeof res.maxPerChannel === 'number' && res.maxPerChannel > 0) {
        this.maxTargetsPerChannel.set(res.maxPerChannel);
      }
      const initial = computeInitialNotifySelection(res.targets);
      this.notifyByEmail.set(initial.enabled);
      this.selectedTargetEmails.set(initial.selectedTargets);
    } catch (err) {
      if (seq !== this.targetsLoadSeq) return;
      this.targetsError.set(
        err instanceof ApiError ? err.message : 'Unable to load saved email addresses.',
      );
      this.notifyByEmail.set(false);
      this.selectedTargetEmails.set([]);
    } finally {
      if (seq === this.targetsLoadSeq) {
        this.loadingTargets.set(false);
      }
    }
  }

  protected formatServerRefill(nextRefillAt: number | null): string {
    return formatRefillTime(nextRefillAt, this.creditSummary()?.serverTimezone);
  }

  protected close(): void {
    if (this.submitting() || this.addingInlineTarget()) return;
    this.errorMessage.set(null);
    this.insufficientCreditsError.set(null);
    this.notifyByEmail.set(false);
    this.selectedTargetEmails.set([]);
    this.inlineAddOpen.set(false);
    this.inlineEmailInput.set('');
    this.inlineAddError.set(null);
    this.note.set('');
    this.closed.emit();
  }

  protected async submit(): Promise<void> {
    if (this.submitDisabled()) return;

    const currentMeta = this.meta();
    const trimmedNote = this.note().trim();
    const notifyTargets = this.selectedNotifyTargetsPayload();

    const payload: CreateRequestPayload = {
      mediaType: currentMeta.mediaType,
      imdbId: currentMeta.imdbId,
      title: currentMeta.title,
      year: currentMeta.year ?? null,
      posterUrl: currentMeta.posterUrl ?? null,
      note: trimmedNote.length > 0 ? trimmedNote : null,
      ...(notifyTargets ? { notifyTargets } : {}),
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
