import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideChevronLeft, lucideChevronRight } from '@ng-icons/lucide';
import { HlmButton } from '@spartan-ng/helm/button';
import { buildPaginationTokens, computePaginationRange } from './pagination.utils';

export {
  buildPaginationTokens,
  computePaginationRange,
  type PaginationRangeSummary,
  type PaginationToken,
} from './pagination.utils';

@Component({
  selector: 'app-pagination',
  standalone: true,
  imports: [HlmButton, NgIcon],
  viewProviders: [
    provideIcons({
      lucideChevronLeft,
      lucideChevronRight,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.block]': 'total() > 0',
    '[class.hidden]': 'total() <= 0',
  },
  template: `
    @if (total() > 0) {
      <div
        class="flex flex-col items-center justify-between gap-3 border-t border-border pt-4 sm:flex-row"
      >
        <p class="text-xs text-muted-foreground tabular-nums">
          {{ rangeSummary().label }}
        </p>

        @if (safeTotalPages() > 1) {
          <nav
            aria-label="Pagination"
            class="flex flex-wrap items-center justify-center gap-1"
          >
            <button
              hlmBtn
              type="button"
              variant="outline"
              size="sm"
              class="h-8 gap-1 px-2.5 text-xs"
              aria-label="Previous page"
              [disabled]="disabled() || safePage() <= 1"
              (click)="selectPage(safePage() - 1)"
            >
              <ng-icon name="lucideChevronLeft" size="14" />
              <span>Prev</span>
            </button>

            @for (token of tokens(); track token.key) {
              @if (token.kind === 'ellipsis') {
                <span
                  aria-hidden="true"
                  class="select-none px-1.5 text-xs text-muted-foreground"
                >
                  …
                </span>
              } @else {
                <button
                  hlmBtn
                  type="button"
                  size="sm"
                  class="h-8 min-w-8 px-2.5 text-xs tabular-nums"
                  [class.cursor-default]="token.page === safePage()"
                  [variant]="token.page === safePage() ? 'default' : 'outline'"
                  [attr.aria-label]="'Page ' + token.page"
                  [attr.aria-current]="token.page === safePage() ? 'page' : null"
                  [disabled]="disabled()"
                  (click)="selectPage(token.page)"
                >
                  {{ token.page }}
                </button>
              }
            }

            <button
              hlmBtn
              type="button"
              variant="outline"
              size="sm"
              class="h-8 gap-1 px-2.5 text-xs"
              aria-label="Next page"
              [disabled]="disabled() || safePage() >= safeTotalPages()"
              (click)="selectPage(safePage() + 1)"
            >
              <span>Next</span>
              <ng-icon name="lucideChevronRight" size="14" />
            </button>
          </nav>
        }
      </div>
    }
  `,
})
export class PaginationComponent {
  readonly page = input.required<number>();
  readonly pageSize = input.required<number>();
  readonly total = input.required<number>();
  readonly totalPages = input.required<number>();
  readonly disabled = input<boolean>(false);

  readonly pageChange = output<number>();

  protected readonly safeTotalPages = computed(() =>
    Math.max(1, Math.floor(Number.isFinite(this.totalPages()) ? this.totalPages() : 1)),
  );

  protected readonly safePage = computed(() =>
    Math.min(
      this.safeTotalPages(),
      Math.max(1, Math.floor(Number.isFinite(this.page()) ? this.page() : 1)),
    ),
  );

  protected readonly tokens = computed(() =>
    buildPaginationTokens(this.safePage(), this.safeTotalPages()),
  );

  protected readonly rangeSummary = computed(() =>
    computePaginationRange(this.safePage(), this.pageSize(), this.total()),
  );

  protected selectPage(nextPage: number): void {
    if (this.disabled()) return;
    const clamped = Math.min(this.safeTotalPages(), Math.max(1, Math.floor(nextPage)));
    if (clamped === this.safePage()) return;
    this.pageChange.emit(clamped);
  }
}
