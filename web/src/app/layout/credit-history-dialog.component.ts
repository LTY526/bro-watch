import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideClock,
  lucideCoins,
  lucideRefreshCw,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { ApiError, ApiService } from '../core/api.service';
import {
  extractCreditSummary,
  formatCreditDelta,
  formatCreditLedgerReason,
  formatLedgerTimestamp,
  formatRefillTime,
} from '../core/credits.utils';
import { DownloadsStoreService } from '../core/downloads-store.service';
import type {
  CreditLedgerEntryDTO,
  CreditSummaryDTO,
  MyCreditsResponse,
  PaginationMeta,
  UserCreditsResponse,
} from '../core/models';
import { PaginationComponent } from '../shared/pagination.component';

@Component({
  selector: 'app-credit-history-dialog',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    HlmAlert,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    NgIcon,
    PaginationComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideAlertCircle,
      lucideClock,
      lucideCoins,
      lucideRefreshCw,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ng-template #panelBody>
      <div class="space-y-4">
        @if (summary(); as s) {
          <div class="grid gap-2.5 sm:grid-cols-2">
            <div class="rounded-xl border border-border bg-muted/30 px-3.5 py-3">
              <div class="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Current Balance
              </div>
              <div class="mt-1 flex items-baseline gap-2">
                @if (s.unlimited) {
                  <span class="font-mono text-2xl font-bold accent-text">∞</span>
                  <span class="text-xs text-muted-foreground">Unlimited (Admin)</span>
                } @else {
                  <span class="font-mono text-2xl font-bold text-foreground">
                    {{ s.balance ?? 0 }}
                  </span>
                  <span class="text-xs text-muted-foreground">
                    / {{ s.dailyAllowance ?? s.defaultDailyCredits }} daily
                  </span>
                  @if (s.dailyAllowanceOverride !== null) {
                    <span hlmBadge variant="outline" class="font-mono text-[10px]">OVERRIDE</span>
                  }
                }
              </div>
            </div>

            <div class="rounded-xl border border-border bg-muted/30 px-3.5 py-3">
              <div class="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                <ng-icon name="lucideClock" size="12" />
                <span>Next Daily Refill</span>
              </div>
              @if (s.unlimited) {
                <div class="mt-1.5 text-xs text-muted-foreground">
                  No refill needed for administrator accounts.
                </div>
              } @else {
                <div class="mt-1 text-xs font-medium text-foreground">
                  {{ formatNextRefill(s.nextRefillAt, s.serverTimezone) }}
                </div>
                <div class="mt-0.5 text-[11px] text-muted-foreground">
                  Tops up to {{ s.dailyAllowance ?? s.defaultDailyCredits }} if below daily allowance.
                </div>
              }
            </div>
          </div>
        }

        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Ledger History
          </div>
          <button
            hlmBtn
            type="button"
            variant="ghost"
            size="xs"
            [disabled]="loading()"
            (click)="reload()"
          >
            <ng-icon name="lucideRefreshCw" size="13" [class.animate-spin]="loading()" />
            Refresh
          </button>
        </div>

        @if (errorMessage()) {
          <div hlmAlert variant="destructive">
            <ng-icon name="lucideAlertCircle" size="15" />
            <p hlmAlertDescription class="text-xs">{{ errorMessage() }}</p>
          </div>
        }

        @if (loading() && entries().length === 0) {
          <div class="rounded-xl border border-border bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
            Loading credit ledger…
          </div>
        } @else if (entries().length === 0) {
          <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-8 text-center">
            <div class="text-sm font-medium text-foreground">No credit activity yet</div>
            <p class="mt-1 text-xs text-muted-foreground">
              Daily refills, request charges, refunds, and admin adjustments will appear here.
            </p>
          </div>
        } @else {
          <div class="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            @for (entry of entries(); track entry.id) {
              <div class="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs">
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span
                      class="inline-flex min-w-10 justify-center rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold"
                      [class]="
                        entry.delta > 0
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                          : 'bg-rose-500/15 text-rose-700 dark:text-rose-400'
                      "
                    >
                      {{ formatDelta(entry.delta) }}
                    </span>
                    <span hlmBadge variant="secondary" class="text-[10.5px]">
                      {{ formatReason(entry.reason) }}
                    </span>
                    @if (entry.requestId !== null) {
                      <span class="font-mono text-[11px] text-muted-foreground">
                        Request #{{ entry.requestId }}
                      </span>
                    }
                    @if (entry.actorUsername && entry.reason === 'admin_adjust') {
                      <span class="text-[11px] text-muted-foreground">
                        by {{ entry.actorUsername }}
                      </span>
                    }
                  </div>

                  @if (entry.note) {
                    <p class="break-words text-xs text-foreground/90">{{ entry.note }}</p>
                  }

                  <div class="text-[11px] text-muted-foreground">
                    {{ formatTimestamp(entry.createdAt) }}
                  </div>
                </div>

                <div class="shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                  <div class="font-semibold text-foreground">{{ entry.balanceAfter }}</div>
                  <div class="text-[10px]">balance</div>
                </div>
              </div>
            }
          </div>

          <app-pagination
            [page]="pagination().page"
            [pageSize]="pagination().pageSize"
            [total]="pagination().total"
            [totalPages]="pagination().totalPages"
            [disabled]="loading()"
            (pageChange)="onPageChange($event)"
          />
        }
      </div>
    </ng-template>

    @if (embedded()) {
      <ng-container [ngTemplateOutlet]="panelBody" />
    } @else if (open()) {
      <div
        class="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
        (click)="close()"
      >
        <div
          class="flex max-h-[88dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-safe shadow-2xl sm:rounded-2xl sm:pb-0"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="dialogTitle()"
          (click)="$event.stopPropagation()"
        >
          <div class="mx-auto mt-2 h-1 w-10 rounded-full bg-muted-foreground/30 sm:hidden"></div>

          <div class="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
            <div class="flex min-w-0 items-center gap-2">
              <ng-icon name="lucideCoins" size="17" class="shrink-0 accent-text" />
              <div class="min-w-0">
                <h2 class="truncate text-base font-semibold text-foreground">
                  {{ dialogTitle() }}
                </h2>
                <p class="truncate text-xs text-muted-foreground">{{ dialogSubtitle() }}</p>
              </div>
            </div>
            <button
              hlmBtn
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close credit history"
              (click)="close()"
            >
              <ng-icon name="lucideX" size="16" />
            </button>
          </div>

          <div class="flex-1 overflow-y-auto p-5">
            <ng-container [ngTemplateOutlet]="panelBody" />
          </div>

          <div class="flex justify-end border-t border-border px-5 py-3">
            <button hlmBtn type="button" variant="outline" (click)="close()">Close</button>
          </div>
        </div>
      </div>
    }
  `,
})
export class CreditHistoryDialogComponent {
  private readonly api = inject(ApiService);
  private readonly store = inject(DownloadsStoreService);

  readonly open = input<boolean>(false);
  readonly embedded = input<boolean>(false);
  readonly userId = input<number | null>(null);
  readonly userLabel = input<string | null>(null);
  readonly pageSize = input<number>(15);
  readonly refreshTrigger = input<number>(0);

  readonly closed = output<void>();

  protected readonly summary = signal<CreditSummaryDTO | null>(null);
  protected readonly entries = signal<CreditLedgerEntryDTO[]>([]);
  protected readonly pagination = signal<PaginationMeta>({
    page: 1,
    pageSize: 15,
    total: 0,
    totalPages: 1,
  });
  protected readonly page = signal<number>(1);
  protected readonly loading = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly isVisible = computed(() => this.embedded() || this.open());

  protected readonly dialogTitle = computed(() => {
    const label = this.userLabel();
    return label ? `${label} — Credit History` : 'Request Credits';
  });

  protected readonly dialogSubtitle = computed(() =>
    this.userId() !== null
      ? 'Credit balance, daily allowance, and ledger audit log.'
      : 'Your balance, daily refill schedule, and activity ledger.',
  );

  private loadSeq = 0;
  private lastScopeKey: string | null = null;

  constructor() {
    effect(() => {
      const visible = this.isVisible();
      const targetUserId = this.userId();
      const size = this.pageSize();
      const trigger = this.refreshTrigger();
      const storeRev = targetUserId === null ? this.store.creditsRevision() : 0;
      void trigger;
      void storeRev;

      if (!visible) {
        this.loadSeq += 1;
        this.lastScopeKey = null;
        return;
      }

      const scopeKey = `${targetUserId ?? 'me'}:${size}`;
      let targetPage = this.page();
      if (this.lastScopeKey !== scopeKey) {
        this.lastScopeKey = scopeKey;
        if (targetPage !== 1) {
          untracked(() => this.page.set(1));
          targetPage = 1;
        }
      }

      void this.loadPage(targetUserId, targetPage, size);
    });
  }

  protected close(): void {
    this.closed.emit();
  }

  protected reload(): void {
    void this.loadPage(this.userId(), this.page(), this.pageSize());
  }

  protected onPageChange(nextPage: number): void {
    this.page.set(nextPage);
  }

  protected formatDelta(delta: number): string {
    return formatCreditDelta(delta);
  }

  protected formatReason(reason: CreditLedgerEntryDTO['reason']): string {
    return formatCreditLedgerReason(reason);
  }

  protected formatNextRefill(nextRefillAt: number | null, tz: string): string {
    return formatRefillTime(nextRefillAt, tz);
  }

  protected formatTimestamp(epochMs: number): string {
    return formatLedgerTimestamp(epochMs, this.summary()?.serverTimezone);
  }

  private async loadPage(
    targetUserId: number | null,
    page: number,
    pageSize: number,
  ): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.errorMessage.set(null);

    try {
      if (targetUserId !== null) {
        const res = await this.api.get<UserCreditsResponse>(
          `/api/users/${targetUserId}/credits`,
          { page, pageSize },
        );
        if (seq !== this.loadSeq) return;
        this.summary.set(extractCreditSummary(res));
        this.entries.set(res.entries);
        this.pagination.set(res.pagination);
      } else {
        const res = await this.api.get<MyCreditsResponse>('/api/credits/me', {
          page,
          pageSize,
        });
        if (seq !== this.loadSeq) return;
        const extracted = extractCreditSummary(res);
        this.summary.set(extracted);
        this.entries.set(res.entries);
        this.pagination.set(res.pagination);
        this.store.creditSummary.set(extracted);
      }
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Failed to load credit history.',
      );
    } finally {
      if (seq === this.loadSeq) {
        this.loading.set(false);
      }
    }
  }
}
