import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  lucideAlertCircle,
  lucideArrowLeft,
  lucideChevronRight,
  lucideFilm,
  lucideRefreshCw,
  lucideRotateCcw,
  lucideSearch,
  lucideSlidersHorizontal,
  lucideTv,
  lucideUser,
  lucideX,
} from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  CatalogPreferencesResponse,
  CatalogSearchCard,
  CatalogSearchResponse,
  CatalogSearchType,
  DiscoverBrowseResponse,
  LibraryAvailabilityResult,
  UserCatalogPreferences,
  UserCatalogShelf,
} from '../../core/models';
import {
  SEARCH_BATCH_SIZE,
  SearchStateService,
  buildSearchQueryParams,
  clampVisibleCount,
  parseSearchRouteParams,
  type SearchSnapshot,
} from '../../core/search-state.service';
import { ToastService } from '../../core/toast.service';
import { CatalogCustomizeDialogComponent } from './catalog-customize-dialog.component';
import {
  buildDiscoverBrowseParams,
  buildDiscoverShelfQueryKey,
  collectUniqueImdbIds,
  filterShelvesByMediaType,
  getEnabledShelves,
  mergeDiscoverPageItems,
  parseDiscoverRouteShelfId,
  resolveDiscoverViewState,
  resolveShelfTitle,
  sliceShelfPreview,
  type DiscoverShelfLoadStatus,
} from './discover.utils';

const FALLBACK_GRADIENTS = [
  'linear-gradient(135deg, #0e4d64 0%, #0b1120 100%)',
  'linear-gradient(135deg, #1e3a5f 0%, #0f172a 100%)',
  'linear-gradient(135deg, #164e63 0%, #111827 100%)',
  'linear-gradient(135deg, #1f2937 0%, #0b1120 100%)',
];

const MAX_CONCURRENT_SHELF_LOADS = 3;
const MAX_CONCURRENT_AVAILABILITY_CHECKS = 4;

interface ShelfRuntimeState {
  status: DiscoverShelfLoadStatus;
  items: CatalogSearchCard[];
  resolvedGenre: string | null;
  errorMessage: string | null;
}

type PosterClickContext = 'search' | 'discover' | 'see-all';

@Component({
  selector: 'app-search',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    RouterLink,
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmInput,
    NgIcon,
    CatalogCustomizeDialogComponent,
  ],
  viewProviders: [
    provideIcons({
      lucideSearch,
      lucideSlidersHorizontal,
      lucideFilm,
      lucideTv,
      lucideAlertCircle,
      lucideArrowLeft,
      lucideChevronRight,
      lucideRefreshCw,
      lucideRotateCcw,
      lucideUser,
      lucideX,
    }),
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-5">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-xl font-bold tracking-tight">Search Catalog</h1>
          <p class="mt-0.5 text-sm text-muted-foreground">
            @if (auth.isAdmin()) {
              Discover movies and series from Cinemeta, pick HTTP streams, and download directly to your media library.
            } @else {
              Search movies and series to request for your Jellyfin library.
            }
          </p>
        </div>

        @if (!hasSearched() && !loading()) {
          <button
            hlmBtn
            type="button"
            variant="outline"
            size="sm"
            class="min-h-9 shrink-0"
            [disabled]="discoverPreferencesLoading()"
            (click)="openCustomizeDialog()"
          >
            <ng-icon name="lucideSlidersHorizontal" size="14" />
            Customize
          </button>
        }
      </div>

      <!-- Search Input + Type Filter Chips -->
      <div class="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <div class="relative w-full sm:max-w-md">
          <ng-icon
            name="lucideSearch"
            size="16"
            class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            hlmInput
            type="search"
            class="w-full pl-9 pr-9"
            placeholder="Search movies, series, or people (e.g. Dune, Denis Villeneuve)..."
            aria-label="Search catalog"
            [value]="query()"
            (input)="onQueryInput($any($event.target).value)"
            (keydown.enter)="runSearchNow()"
          />
          @if (query().length > 0) {
            <button
              type="button"
              class="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
              (click)="clearQuery()"
            >
              <ng-icon name="lucideX" size="14" />
            </button>
          }
        </div>

        <div class="flex gap-1.5 overflow-x-auto no-scrollbar">
          @for (opt of typeFilters; track opt.key) {
            <button
              hlmBtn
              type="button"
              size="sm"
              class="rounded-full"
              [variant]="typeFilter() === opt.key ? 'default' : 'outline'"
              (click)="setTypeFilter(opt.key)"
            >
              {{ opt.label }}
            </button>
          }
        </div>
      </div>

      <!-- Dismissible Active Person Credits Banner -->
      @if (activePerson(); as person) {
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-secondary px-3 py-1 text-xs font-medium text-foreground"
          >
            <ng-icon name="lucideUser" size="13" class="shrink-0 text-muted-foreground" />
            <span class="truncate">Credits: {{ person }}</span>
            <button
              type="button"
              class="ml-0.5 rounded-full p-0.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
              aria-label="Clear person filter"
              (click)="clearPersonFilter()"
            >
              <ng-icon name="lucideX" size="12" />
            </button>
          </span>
        </div>
      }

      @if (errorMessage()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <h4 hlmAlertTitle>Search unavailable</h4>
          <div hlmAlertDescription>{{ errorMessage() }}</div>
        </div>
      }

      <!-- Shared Poster Card Template -->
      <ng-template #posterCard let-card let-clickContext="clickContext" let-cardClass="cardClass">
        @let avail = availabilityMap().get(card.imdbId);
        @let requested = requestedImdbIds().has(card.imdbId);
        <a
          [routerLink]="['/title', card.mediaType, card.imdbId]"
          [state]="{ fromSearch: true }"
          (click)="onCardClick(clickContext)"
          [class]="
            'group flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xs transition hover:-translate-y-0.5 hover:border-ring/60 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
            (cardClass ?? '')
          "
        >
          <div
            class="relative aspect-[2/3] w-full overflow-hidden bg-muted"
            [style.background]="fallbackGradient(card.imdbId)"
          >
            @if (card.posterUrl && !brokenPosters().has(card.imdbId)) {
              <img
                [src]="card.posterUrl"
                [alt]="card.title"
                loading="lazy"
                class="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                (error)="markPosterBroken(card.imdbId)"
              />
            } @else {
              <div class="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center text-white/75">
                <ng-icon [name]="card.mediaType === 'movie' ? 'lucideFilm' : 'lucideTv'" size="28" />
                <span class="line-clamp-3 text-xs font-semibold">{{ card.title }}</span>
              </div>
            }

            <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-black/30"></div>

            <div class="absolute left-2 right-2 top-2 flex flex-wrap items-center justify-between gap-1">
              <span
                hlmBadge
                variant="secondary"
                class="border-white/15 bg-black/65 font-mono text-[10px] text-white backdrop-blur-xs"
              >
                {{ card.mediaType === 'movie' ? 'MOVIE' : 'SERIES' }}
              </span>

              @if (avail?.inLibrary) {
                <span
                  hlmBadge
                  variant="secondary"
                  class="border-white/15 bg-emerald-600/90 font-mono text-[10px] text-white"
                >
                  IN JELLYFIN
                </span>
              } @else if (requested) {
                <span
                  hlmBadge
                  variant="secondary"
                  class="accent-tint-bg accent-text border-white/10 font-mono text-[10px] backdrop-blur-xs"
                >
                  REQUESTED
                </span>
              }
            </div>
          </div>

          <div class="flex-1 p-2.5">
            <div class="truncate text-sm font-semibold text-card-foreground">{{ card.title }}</div>
            <div class="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{{ card.year ?? '—' }}</span>
              <span class="truncate font-mono text-[10px] opacity-75">{{ card.imdbId }}</span>
            </div>
          </div>
        </a>
      </ng-template>

      <!-- Main Body -->
      @if (loading()) {
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
          @for (n of skeletonSlots; track n) {
            <div class="overflow-hidden rounded-xl border border-border bg-card">
              <div class="aspect-[2/3] w-full animate-pulse bg-muted"></div>
              <div class="space-y-2 p-2.5">
                <div class="h-3.5 w-3/4 animate-pulse rounded bg-muted"></div>
                <div class="h-3 w-1/3 animate-pulse rounded bg-muted"></div>
              </div>
            </div>
          }
        </div>
      } @else if (hasSearched()) {
        @if (results().length === 0) {
          <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
            <h2 class="text-sm font-semibold text-foreground">No titles found for "{{ lastQuery() }}"</h2>
            <p class="mt-1 text-xs text-muted-foreground">
              Try a different title, remove extra punctuation, or switch the Movies / TV Series filter.
            </p>
          </div>
        } @else {
          <div class="flex items-center justify-between text-xs text-muted-foreground">
            <span class="tabular-nums">
              Showing {{ visibleResults().length }} of {{ results().length }} result{{ results().length === 1 ? '' : 's' }} for "{{ lastQuery() }}"
            </span>
          </div>

          <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
            @for (card of visibleResults(); track card.mediaType + ':' + card.imdbId) {
              <ng-container
                [ngTemplateOutlet]="posterCard"
                [ngTemplateOutletContext]="{ $implicit: card, clickContext: 'search', cardClass: '' }"
              />
            }
          </div>

          @if (hasMoreResults()) {
            <div
              #scrollSentinel
              class="flex flex-col items-center justify-center gap-2 py-4"
            >
              <button
                hlmBtn
                type="button"
                variant="outline"
                size="sm"
                (click)="loadMoreResults()"
              >
                Load more results ({{ nextBatchCount() }} more)
              </button>
              <span class="text-[11px] text-muted-foreground tabular-nums">
                Showing {{ visibleResults().length }} of {{ results().length }}
              </span>
            </div>
          }
        }
      } @else if (activeSeeAllShelf(); as shelf) {
        <!-- Expanded "See all" Browse View -->
        <div class="space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2.5">
              <button
                hlmBtn
                type="button"
                variant="outline"
                size="sm"
                (click)="closeSeeAll()"
              >
                <ng-icon name="lucideArrowLeft" size="15" />
                Back to Discover
              </button>
              <div class="flex items-center gap-2">
                <h2 class="text-lg font-semibold tracking-tight text-foreground">
                  {{ shelfDisplayTitle(shelf, seeAllResolvedGenre()) }}
                </h2>
                <span hlmBadge variant="secondary" class="font-mono text-[10px]">
                  {{ shelf.mediaType === 'movie' ? 'MOVIE' : 'SERIES' }}
                </span>
              </div>
            </div>

            @if (seeAllItems().length > 0) {
              <span class="text-xs text-muted-foreground tabular-nums">
                Showing {{ seeAllItems().length }} title{{ seeAllItems().length === 1 ? '' : 's' }}
              </span>
            }
          </div>

          @if (seeAllLoading()) {
            <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
              @for (n of skeletonSlots; track n) {
                <div class="overflow-hidden rounded-xl border border-border bg-card">
                  <div class="aspect-[2/3] w-full animate-pulse bg-muted"></div>
                  <div class="space-y-2 p-2.5">
                    <div class="h-3.5 w-3/4 animate-pulse rounded bg-muted"></div>
                    <div class="h-3 w-1/3 animate-pulse rounded bg-muted"></div>
                  </div>
                </div>
              }
            </div>
          } @else if (seeAllError() && seeAllItems().length === 0) {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center space-y-3">
              <div class="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ng-icon name="lucideAlertCircle" size="20" />
              </div>
              <div>
                <h3 class="text-sm font-semibold text-foreground">Unable to load catalog</h3>
                <p class="mt-1 text-xs text-muted-foreground">{{ seeAllError() }}</p>
              </div>
              <div class="flex flex-wrap items-center justify-center gap-2">
                <button hlmBtn type="button" variant="outline" size="sm" (click)="retrySeeAll()">
                  <ng-icon name="lucideRefreshCw" size="14" />
                  Retry
                </button>
                <button hlmBtn type="button" variant="ghost" size="sm" (click)="closeSeeAll()">
                  Back to Discover
                </button>
              </div>
            </div>
          } @else if (seeAllItems().length === 0) {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center space-y-3">
              <h3 class="text-sm font-semibold text-foreground">No titles found in this catalog</h3>
              <p class="text-xs text-muted-foreground">
                Try another Discover shelf or search by title above.
              </p>
              <button hlmBtn type="button" variant="outline" size="sm" (click)="closeSeeAll()">
                <ng-icon name="lucideArrowLeft" size="14" />
                Back to Discover
              </button>
            </div>
          } @else {
            <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
              @for (card of seeAllItems(); track card.mediaType + ':' + card.imdbId) {
                <ng-container
                  [ngTemplateOutlet]="posterCard"
                  [ngTemplateOutletContext]="{ $implicit: card, clickContext: 'see-all', cardClass: '' }"
                />
              }
            </div>

            @if (seeAllLoadMoreError()) {
              <div class="flex flex-wrap items-center justify-center gap-2 rounded-xl border border-border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
                <span>{{ seeAllLoadMoreError() }}</span>
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  (click)="loadMoreSeeAll()"
                >
                  <ng-icon name="lucideRefreshCw" size="13" />
                  Retry
                </button>
              </div>
            }

            @if (seeAllHasMore()) {
              <div
                #seeAllSentinel
                class="flex flex-col items-center justify-center gap-2 py-4"
              >
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  [disabled]="seeAllLoadingMore()"
                  (click)="loadMoreSeeAll()"
                >
                  <ng-icon
                    name="lucideRefreshCw"
                    size="14"
                    [class.animate-spin]="seeAllLoadingMore()"
                  />
                  {{ seeAllLoadingMore() ? 'Loading more...' : 'Load more titles' }}
                </button>
                <span class="text-[11px] text-muted-foreground tabular-nums">
                  Showing {{ seeAllItems().length }} title{{ seeAllItems().length === 1 ? '' : 's' }}
                </span>
              </div>
            }
          }
        </div>
      } @else if (activeDiscoverShelfId() !== null && discoverPreferencesLoading()) {
        <!-- Cold-load Skeleton for See all route while preferences resolve -->
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
          @for (n of skeletonSlots; track n) {
            <div class="overflow-hidden rounded-xl border border-border bg-card">
              <div class="aspect-[2/3] w-full animate-pulse bg-muted"></div>
              <div class="space-y-2 p-2.5">
                <div class="h-3.5 w-3/4 animate-pulse rounded bg-muted"></div>
                <div class="h-3 w-1/3 animate-pulse rounded bg-muted"></div>
              </div>
            </div>
          }
        </div>
      } @else {
        <!-- Discover Shelves View (empty search query) -->
        @switch (discoverViewState()) {
          @case ('loading') {
            <div class="space-y-6">
              @for (row of shelfSkeletonRows; track row) {
                <section class="space-y-3">
                  <div class="flex items-center justify-between">
                    <div class="h-5 w-40 animate-pulse rounded bg-muted"></div>
                    <div class="h-7 w-16 animate-pulse rounded bg-muted"></div>
                  </div>
                  <div class="flex gap-3 overflow-x-auto pb-2 no-scrollbar sm:gap-4">
                    @for (slot of shelfSkeletonCards; track slot) {
                      <div class="w-[144px] shrink-0 overflow-hidden rounded-xl border border-border bg-card sm:w-[168px] lg:w-[180px]">
                        <div class="aspect-[2/3] w-full animate-pulse bg-muted"></div>
                        <div class="space-y-2 p-2.5">
                          <div class="h-3.5 w-3/4 animate-pulse rounded bg-muted"></div>
                          <div class="h-3 w-1/3 animate-pulse rounded bg-muted"></div>
                        </div>
                      </div>
                    }
                  </div>
                </section>
              }
            </div>
          }

          @case ('fallback-empty') {
            <!-- D06: Graceful degradation to default empty search placeholder -->
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-14 text-center">
              <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ng-icon name="lucideSearch" size="22" />
              </div>
              <h2 class="mt-3 text-base font-semibold text-foreground">Find something to watch</h2>
              <p class="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                Type at least 2 characters to search movies, TV series, or cast and crew. Titles already in your Jellyfin library are automatically marked.
              </p>
            </div>
          }

          @case ('no-enabled-shelves') {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-14 text-center space-y-3">
              <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ng-icon name="lucideSearch" size="22" />
              </div>
              <div>
                <h2 class="text-base font-semibold text-foreground">All recommendation shelves are hidden</h2>
                <p class="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                  You have disabled all Discover shelves. Restore the default shelves or type at least 2 characters above to search directly.
                </p>
              </div>
              <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  hlmBtn
                  type="button"
                  size="sm"
                  class="min-h-9"
                  (click)="openCustomizeDialog()"
                >
                  <ng-icon name="lucideSlidersHorizontal" size="14" />
                  Customize Shelves
                </button>
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  class="min-h-9"
                  [disabled]="discoverResetting()"
                  (click)="resetDiscoverPreferences()"
                >
                  <ng-icon
                    name="lucideRotateCcw"
                    size="14"
                    [class.animate-spin]="discoverResetting()"
                  />
                  {{ discoverResetting() ? 'Restoring...' : 'Restore default shelves' }}
                </button>
              </div>
            </div>
          }

          @case ('no-matching-filter') {
            <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center space-y-3">
              <div>
                <h2 class="text-sm font-semibold text-foreground">
                  No {{ typeFilter() === 'movie' ? 'movie' : 'TV series' }} shelves enabled
                </h2>
                <p class="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
                  Switch back to All to view your enabled recommendation shelves, or search directly above.
                </p>
              </div>
              <div class="flex flex-wrap items-center justify-center gap-2">
                <button
                  hlmBtn
                  type="button"
                  variant="outline"
                  size="sm"
                  class="min-h-9"
                  (click)="setTypeFilter('all')"
                >
                  Show all shelves
                </button>
                <button
                  hlmBtn
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="min-h-9"
                  (click)="openCustomizeDialog()"
                >
                  <ng-icon name="lucideSlidersHorizontal" size="14" />
                  Customize
                </button>
              </div>
            </div>
          }

          @case ('shelves') {
            <div class="space-y-6">
              @for (shelf of filteredDiscoverShelves(); track shelf.id) {
                @let state = shelfStateFor(shelf.id);
                <section class="space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <div class="flex min-w-0 items-center gap-2">
                      <h2 class="truncate text-base font-semibold tracking-tight text-foreground">
                        {{ shelfDisplayTitle(shelf, state?.resolvedGenre ?? null) }}
                      </h2>
                    </div>
                    <button
                      hlmBtn
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="shrink-0 gap-1 text-xs text-muted-foreground hover:text-foreground"
                      (click)="openSeeAll(shelf)"
                    >
                      See all
                      <ng-icon name="lucideChevronRight" size="14" />
                    </button>
                  </div>

                  @if (!state || state.status === 'idle' || state.status === 'loading') {
                    <div class="flex gap-3 overflow-x-auto pb-2 no-scrollbar sm:gap-4">
                      @for (slot of shelfSkeletonCards; track slot) {
                        <div class="w-[144px] shrink-0 overflow-hidden rounded-xl border border-border bg-card sm:w-[168px] lg:w-[180px]">
                          <div class="aspect-[2/3] w-full animate-pulse bg-muted"></div>
                          <div class="space-y-2 p-2.5">
                            <div class="h-3.5 w-3/4 animate-pulse rounded bg-muted"></div>
                            <div class="h-3 w-1/3 animate-pulse rounded bg-muted"></div>
                          </div>
                        </div>
                      }
                    </div>
                  } @else if (state.status === 'error') {
                    <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-4">
                      <div class="flex items-center gap-2 text-xs text-muted-foreground">
                        <ng-icon name="lucideAlertCircle" size="15" class="shrink-0" />
                        <span>Couldn't load this shelf right now.</span>
                      </div>
                      <button
                        hlmBtn
                        type="button"
                        variant="outline"
                        size="sm"
                        (click)="retryDiscoverShelf(shelf)"
                      >
                        <ng-icon name="lucideRefreshCw" size="13" />
                        Retry
                      </button>
                    </div>
                  } @else if (state.items.length === 0) {
                    <div class="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-6 text-center text-xs text-muted-foreground">
                      No titles available in this catalog right now.
                    </div>
                  } @else {
                    <div class="flex gap-3 overflow-x-auto pb-2 snap-x snap-mandatory scroll-smooth no-scrollbar sm:gap-4">
                      @for (card of previewCardsFor(state.items); track card.mediaType + ':' + card.imdbId) {
                        <ng-container
                          [ngTemplateOutlet]="posterCard"
                          [ngTemplateOutletContext]="{
                            $implicit: card,
                            clickContext: 'discover',
                            cardClass: 'w-[144px] shrink-0 snap-start sm:w-[168px] lg:w-[180px]'
                          }"
                        />
                      }
                    </div>
                  }
                </section>
              }
            </div>
          }
        }
      }
      <app-catalog-customize-dialog
        [open]="customizeDialogOpen()"
        [shelves]="discoverPreferences()?.shelves ?? []"
        [isDefault]="discoverPreferences()?.isDefault ?? false"
        (closed)="customizeDialogOpen.set(false)"
        (preferencesChanged)="onCustomizePreferencesChanged($event)"
      />
    </div>
  `,
})
export class SearchComponent implements OnDestroy {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(ApiService);
  private readonly store = inject(DownloadsStoreService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly searchState = inject(SearchStateService);
  private readonly toast = inject(ToastService);

  protected readonly query = signal<string>('');
  protected readonly lastQuery = signal<string>('');
  protected readonly typeFilter = signal<CatalogSearchType>('all');
  protected readonly activePerson = signal<string | null>(null);
  protected readonly loading = signal<boolean>(false);
  protected readonly hasSearched = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly results = signal<CatalogSearchCard[]>([]);
  protected readonly visibleCount = signal<number>(SEARCH_BATCH_SIZE);
  protected readonly brokenPosters = signal<Set<string>>(new Set());
  protected readonly availabilityMap = signal<Map<string, LibraryAvailabilityResult>>(
    this.searchState.getAvailabilityMap(),
  );

  // Discover state
  protected readonly discoverPreferences = signal<UserCatalogPreferences | null>(null);
  protected readonly discoverPreferencesLoading = signal<boolean>(false);
  protected readonly discoverPreferencesFailed = signal<boolean>(false);
  protected readonly discoverResetting = signal<boolean>(false);
  protected readonly customizeDialogOpen = signal<boolean>(false);
  protected readonly shelfStates = signal<Map<string, ShelfRuntimeState>>(new Map());

  // Expanded "See all" state
  protected readonly activeDiscoverShelfId = signal<string | null>(null);
  protected readonly seeAllItems = signal<CatalogSearchCard[]>([]);
  protected readonly seeAllLoading = signal<boolean>(false);
  protected readonly seeAllLoadingMore = signal<boolean>(false);
  protected readonly seeAllHasMore = signal<boolean>(false);
  protected readonly seeAllNextSkip = signal<number>(0);
  protected readonly seeAllResolvedGenre = signal<string | null>(null);
  protected readonly seeAllError = signal<string | null>(null);
  protected readonly seeAllLoadMoreError = signal<string | null>(null);

  private readonly scrollSentinel = viewChild<ElementRef<HTMLElement>>('scrollSentinel');
  private readonly seeAllSentinel = viewChild<ElementRef<HTMLElement>>('seeAllSentinel');

  protected readonly visibleResults = computed(() =>
    this.results().slice(0, this.visibleCount()),
  );

  protected readonly hasMoreResults = computed(
    () => this.visibleCount() < this.results().length,
  );

  protected readonly remainingResultsCount = computed(() =>
    Math.max(0, this.results().length - this.visibleCount()),
  );

  protected readonly nextBatchCount = computed(() =>
    Math.min(SEARCH_BATCH_SIZE, this.remainingResultsCount()),
  );

  protected readonly enabledDiscoverShelves = computed(() =>
    getEnabledShelves(this.discoverPreferences()?.shelves ?? []),
  );

  protected readonly filteredDiscoverShelves = computed(() =>
    filterShelvesByMediaType(this.enabledDiscoverShelves(), this.typeFilter()),
  );

  protected readonly discoverViewState = computed(() => {
    const statuses = new Map<string, DiscoverShelfLoadStatus>();
    for (const [id, state] of this.shelfStates().entries()) {
      statuses.set(id, state.status);
    }
    return resolveDiscoverViewState({
      preferencesLoading: this.discoverPreferencesLoading(),
      preferencesFailed: this.discoverPreferencesFailed(),
      enabledShelves: this.enabledDiscoverShelves(),
      filteredShelves: this.filteredDiscoverShelves(),
      shelfStatuses: statuses,
    });
  });

  protected readonly activeSeeAllShelf = computed<UserCatalogShelf | null>(() => {
    const shelfId = this.activeDiscoverShelfId();
    if (!shelfId) return null;
    const shelves = this.discoverPreferences()?.shelves ?? [];
    return shelves.find((shelf) => shelf.id === shelfId) ?? null;
  });

  protected readonly skeletonSlots = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  protected readonly shelfSkeletonRows = [1, 2, 3];
  protected readonly shelfSkeletonCards = [1, 2, 3, 4, 5, 6];

  protected readonly typeFilters: ReadonlyArray<{ key: CatalogSearchType; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'movie', label: 'Movies' },
    { key: 'series', label: 'TV Series' },
  ];

  protected readonly requestedImdbIds = computed(() => {
    const active = new Set<string>();
    for (const req of this.store.requests()) {
      if (req.status !== 'cancelled' && req.status !== 'declined') {
        active.add(req.imdbId);
      }
    }
    return active;
  });

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private searchSeq = 0;
  private discoverPrefsSeq = 0;
  private discoverShelvesSeq = 0;
  private seeAllSeq = 0;
  private appliedRouteKey = '';
  private isRestoringScroll = false;
  private restoreRaf1: number | null = null;
  private restoreRaf2: number | null = null;
  private scrollObserver: IntersectionObserver | null = null;
  private seeAllObserver: IntersectionObserver | null = null;
  private destroyed = false;

  // Bounded, deduplicated component-wide availability hydration queue
  private readonly availabilityQueue: string[] = [];
  private readonly queuedAvailabilityIds = new Set<string>();
  private readonly inFlightAvailabilityIds = new Set<string>();
  private activeAvailabilityWorkers = 0;

  private readonly onWindowScroll = (): void => {
    if (this.isRestoringScroll) return;
    const scrollY = globalThis.window?.scrollY ?? 0;

    if (this.hasSearched()) {
      const activeQ = this.lastQuery().trim();
      if (!activeQ) return;
      this.searchState.updateScrollY(scrollY, {
        query: activeQ,
        type: this.typeFilter(),
      });
      return;
    }

    const seeAllShelf = this.activeSeeAllShelf();
    if (seeAllShelf) {
      this.searchState.updateDiscoverBrowseScrollY(
        buildDiscoverShelfQueryKey(seeAllShelf),
        scrollY,
      );
      return;
    }

    if (this.discoverViewState() === 'shelves') {
      this.searchState.setDiscoverScrollY(scrollY);
    }
  };

  constructor() {
    if (typeof globalThis.window?.addEventListener === 'function') {
      globalThis.window.addEventListener('scroll', this.onWindowScroll, { passive: true });
    }

    effect(() => {
      const sentinelRef = this.scrollSentinel();
      this.disconnectScrollObserver();

      if (!sentinelRef || typeof globalThis.IntersectionObserver !== 'function') {
        return;
      }

      this.scrollObserver = new globalThis.IntersectionObserver(
        (entries) => {
          if (this.isRestoringScroll) return;
          if (entries.some((entry) => entry.isIntersecting)) {
            this.loadMoreResults();
          }
        },
        { rootMargin: '250px 0px' },
      );
      this.scrollObserver.observe(sentinelRef.nativeElement);
    });

    effect(() => {
      const sentinelRef = this.seeAllSentinel();
      this.disconnectSeeAllObserver();

      if (!sentinelRef || typeof globalThis.IntersectionObserver !== 'function') {
        return;
      }

      this.seeAllObserver = new globalThis.IntersectionObserver(
        (entries) => {
          if (this.isRestoringScroll) return;
          if (entries.some((entry) => entry.isIntersecting)) {
            void this.loadMoreSeeAll();
          }
        },
        { rootMargin: '250px 0px' },
      );
      this.seeAllObserver.observe(sentinelRef.nativeElement);
    });

    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((paramMap) => {
      this.handleRouteParams(paramMap);
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.searchSeq += 1;
    this.discoverPrefsSeq += 1;
    this.discoverShelvesSeq += 1;
    this.seeAllSeq += 1;
    this.availabilityQueue.length = 0;
    this.queuedAvailabilityIds.clear();
    this.inFlightAvailabilityIds.clear();
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.disconnectScrollObserver();
    this.disconnectSeeAllObserver();
    this.cancelPendingScrollRestore();
    if (typeof globalThis.window?.removeEventListener === 'function') {
      globalThis.window.removeEventListener('scroll', this.onWindowScroll);
    }
  }

  /**
   * Reloads the authenticated user's catalog preferences and enabled shelves.
   * Exposed cleanly so T04's Customize sheet can apply saved changes without rewriting T03.
   */
  public reloadDiscoverPreferences(updatedPreferences?: UserCatalogPreferences): void {
    this.discoverShelvesSeq += 1;
    this.seeAllSeq += 1;
    this.searchState.clearDiscoverCache();
    this.shelfStates.set(new Map());
    if (updatedPreferences) {
      this.searchState.setDiscoverPreferences(updatedPreferences);
      this.discoverPreferences.set(updatedPreferences);
      this.discoverPreferencesFailed.set(false);
      this.discoverPreferencesLoading.set(false);
      void this.hydrateDiscoverForCurrentRoute();
      return;
    }
    void this.ensureDiscoverLoaded(true);
  }

  protected async openCustomizeDialog(): Promise<void> {
    if (this.discoverPreferencesLoading()) return;
    if (!this.discoverPreferences()) {
      await this.ensureDiscoverLoaded(true);
      if (this.destroyed) return;
      if (!this.discoverPreferences()) {
        this.toast.error('Unable to load catalog preferences right now.');
        return;
      }
    }
    this.customizeDialogOpen.set(true);
  }

  protected onCustomizePreferencesChanged(updatedPreferences: UserCatalogPreferences): void {
    this.reloadDiscoverPreferences(updatedPreferences);
  }

  protected shelfDisplayTitle(
    shelf: UserCatalogShelf,
    resolvedGenre: string | null,
  ): string {
    return resolveShelfTitle(shelf, resolvedGenre);
  }

  protected shelfStateFor(shelfId: string): ShelfRuntimeState | undefined {
    return this.shelfStates().get(shelfId);
  }

  protected previewCardsFor(items: readonly CatalogSearchCard[]): CatalogSearchCard[] {
    return sliceShelfPreview(items);
  }

  protected onQueryInput(value: string): void {
    this.query.set(value);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const trimmed = value.trim();
    const currentPerson = this.activePerson();
    if (currentPerson && trimmed.toLowerCase() !== currentPerson.toLowerCase()) {
      this.activePerson.set(null);
    }

    if (trimmed.length === 0) {
      this.clearQuery();
      return;
    }

    if (trimmed.length < 2) {
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.syncUrlAndSearch(trimmed, this.typeFilter(), this.activePerson());
    }, 280);
  }

  protected setTypeFilter(type: CatalogSearchType): void {
    if (this.typeFilter() === type && !this.activeDiscoverShelfId()) return;
    this.typeFilter.set(type);
    const trimmed = this.query().trim();
    if (trimmed.length >= 1) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      this.syncUrlAndSearch(trimmed, type, this.activePerson());
      return;
    }

    this.searchState.setDiscoverTypeFilter(type);
    if (this.activeDiscoverShelfId()) {
      this.closeSeeAll();
    }
  }

  protected runSearchNow(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const trimmed = this.query().trim();
    if (trimmed.length >= 1) {
      this.syncUrlAndSearch(trimmed, this.typeFilter(), this.activePerson());
    }
  }

  protected clearQuery(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.cancelPendingScrollRestore();
    this.searchSeq += 1;
    this.seeAllSeq += 1;
    this.searchState.clearActiveState();
    this.searchState.setDiscoverScrollY(0);
    this.searchState.setDiscoverTypeFilter('all');
    this.resetLocalState();
    this.clearSeeAllState();
    const hasUrlParams = this.route.snapshot.queryParamMap.keys.length > 0;
    if (hasUrlParams) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          ...buildSearchQueryParams({ query: '', type: 'all', person: null }),
          discover: null,
        },
        replaceUrl: true,
      });
    } else {
      void this.ensureDiscoverLoaded(false);
    }
  }

  protected clearPersonFilter(): void {
    this.clearQuery();
  }

  protected openSeeAll(shelf: UserCatalogShelf): void {
    const currentScrollY = globalThis.window?.scrollY ?? 0;
    this.searchState.setDiscoverScrollY(currentScrollY);
    this.searchState.clearActiveState();

    // Reset target shelf's See all scrollY when opening fresh from Discover
    const queryKey = buildDiscoverShelfQueryKey(shelf);
    this.searchState.updateDiscoverBrowseScrollY(queryKey, 0);

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        q: null,
        type: null,
        person: null,
        discover: shelf.id,
      },
    });
  }

  protected closeSeeAll(): void {
    this.seeAllSeq += 1;
    this.clearSeeAllState();
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        q: null,
        type: null,
        person: null,
        discover: null,
      },
    });
  }

  protected retryDiscoverShelf(shelf: UserCatalogShelf): void {
    void this.fetchDiscoverShelf(shelf, this.discoverShelvesSeq, true);
  }

  protected retrySeeAll(): void {
    const shelf = this.activeSeeAllShelf();
    if (!shelf) return;
    void this.loadSeeAllShelf(shelf, true);
  }

  protected async resetDiscoverPreferences(): Promise<void> {
    if (this.discoverResetting()) return;
    this.discoverResetting.set(true);
    try {
      const res = await this.api.delete<CatalogPreferencesResponse>('/api/catalog/preferences');
      if (this.destroyed) return;
      this.toast.success('Catalog shelves reset to defaults');
      this.reloadDiscoverPreferences(res.preferences);
    } catch (err) {
      if (this.destroyed) return;
      this.discoverPreferencesFailed.set(true);
      this.toast.error(
        err instanceof ApiError ? err.message : 'Unable to reset catalog preferences right now.',
      );
    } finally {
      if (!this.destroyed) {
        this.discoverResetting.set(false);
      }
    }
  }

  protected loadMoreResults(): void {
    const all = this.results();
    const prevCount = this.visibleCount();
    if (prevCount >= all.length) return;

    const nextCount = Math.min(all.length, prevCount + SEARCH_BATCH_SIZE);
    this.visibleCount.set(nextCount);

    const activeQ = this.lastQuery().trim();
    if (activeQ) {
      this.searchState.updateVisibleCount(nextCount, {
        query: activeQ,
        type: this.typeFilter(),
      });
    }

    this.enqueueAvailabilityHydration(all.slice(prevCount, nextCount));
  }

  protected async loadMoreSeeAll(): Promise<void> {
    const shelf = this.activeSeeAllShelf();
    if (!shelf) return;
    if (this.seeAllLoading() || this.seeAllLoadingMore() || !this.seeAllHasMore()) {
      return;
    }

    const seq = this.seeAllSeq;
    const skip = this.seeAllNextSkip();
    const queryKey = buildDiscoverShelfQueryKey(shelf);
    this.seeAllLoadingMore.set(true);
    this.seeAllLoadMoreError.set(null);

    try {
      const res = await this.api.get<DiscoverBrowseResponse>(
        '/api/catalog/discover/browse',
        buildDiscoverBrowseParams(shelf, skip),
      );
      if (this.destroyed || seq !== this.seeAllSeq) return;

      const existing = this.seeAllItems();
      const { items: merged, addedCount } = mergeDiscoverPageItems(existing, res.items);
      const nextSkip = res.skip + res.items.length;
      const hasMore = res.hasMore && res.items.length > 0 && addedCount > 0;
      const resolvedGenre = res.genre ?? this.seeAllResolvedGenre();

      this.seeAllItems.set(merged);
      this.seeAllNextSkip.set(nextSkip);
      this.seeAllHasMore.set(hasMore);
      this.seeAllResolvedGenre.set(resolvedGenre);

      const currentScrollY = globalThis.window?.scrollY ?? 0;
      this.searchState.setDiscoverBrowseCache(queryKey, {
        items: merged,
        nextSkip,
        hasMore,
        resolvedGenre,
        scrollY: currentScrollY,
        fetchedAt: Date.now(),
      });

      if (addedCount > 0) {
        this.enqueueAvailabilityHydration(merged.slice(existing.length));
      }
    } catch (err) {
      if (this.destroyed || seq !== this.seeAllSeq) return;
      this.seeAllLoadMoreError.set(
        err instanceof ApiError ? err.message : 'Unable to load more titles right now.',
      );
    } finally {
      if (!this.destroyed && seq === this.seeAllSeq) {
        this.seeAllLoadingMore.set(false);
      }
    }
  }

  protected onCardClick(context: PosterClickContext): void {
    const scrollY = globalThis.window?.scrollY ?? 0;

    if (context === 'search') {
      const activeQ = this.lastQuery().trim();
      if (!activeQ) return;
      const target = {
        query: activeQ,
        type: this.typeFilter(),
      };
      this.searchState.updateScrollY(scrollY, target);
      this.searchState.updateVisibleCount(this.visibleCount(), target);
      return;
    }

    if (context === 'see-all') {
      const shelf = this.activeSeeAllShelf();
      if (!shelf) return;
      this.searchState.updateDiscoverBrowseScrollY(
        buildDiscoverShelfQueryKey(shelf),
        scrollY,
      );
      return;
    }

    this.searchState.setDiscoverScrollY(scrollY);
  }

  protected markPosterBroken(imdbId: string): void {
    this.brokenPosters.update((prev) => {
      const next = new Set(prev);
      next.add(imdbId);
      return next;
    });
  }

  protected fallbackGradient(imdbId: string): string {
    let hash = 0;
    for (let i = 0; i < imdbId.length; i += 1) {
      hash = (hash * 31 + imdbId.charCodeAt(i)) >>> 0;
    }
    return FALLBACK_GRADIENTS[hash % FALLBACK_GRADIENTS.length];
  }

  private handleRouteParams(paramMap: {
    get(name: string): string | null;
    has(name: string): boolean;
  }): void {
    const parsed = parseSearchRouteParams(paramMap);
    const discoverShelfId = parseDiscoverRouteShelfId(paramMap);

    // 1. Explicit search query (?q=... or ?person=...) takes precedence
    if (parsed.query) {
      this.seeAllSeq += 1;
      this.clearSeeAllState();

      const routeKey = this.buildRouteKey(parsed.query, parsed.type, parsed.person);
      if (routeKey === this.appliedRouteKey && (this.hasSearched() || this.loading())) {
        return;
      }

      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }

      this.query.set(parsed.query);
      this.typeFilter.set(parsed.type);
      this.activePerson.set(parsed.person);
      this.errorMessage.set(null);
      this.appliedRouteKey = routeKey;

      const cached = this.searchState.getCachedEntry(parsed.query, parsed.type);
      if (cached) {
        this.restoreFromSnapshot({ ...cached, person: parsed.person }, false);
        return;
      }

      void this.executeSearch(parsed.query, parsed.type, parsed.person);
      return;
    }

    // 2. Expanded "See all" mode (?discover=<shelfId>)
    if (discoverShelfId) {
      this.resetLocalState();
      this.typeFilter.set(this.searchState.getDiscoverTypeFilter());
      this.activeDiscoverShelfId.set(discoverShelfId);
      void this.ensureDiscoverLoaded(false);
      return;
    }

    // 3. Bare /search route: restore active search if user navigated away from an active search
    if (!parsed.hasExplicitParams) {
      const saved = this.searchState.getActiveState();
      if (saved && saved.query.trim().length > 0) {
        this.clearSeeAllState();
        this.restoreFromSnapshot(saved, true);
        return;
      }

      this.clearSeeAllState();
      this.resetLocalState();
      this.typeFilter.set(this.searchState.getDiscoverTypeFilter());
      void this.ensureDiscoverLoaded(false);
      this.scheduleScrollRestore(this.searchState.getDiscoverScrollY());
      return;
    }

    // 4. Explicit empty params (e.g., ?type=movie with no query)
    this.clearSeeAllState();
    this.resetLocalState();
    this.typeFilter.set(parsed.type);
    this.searchState.setDiscoverTypeFilter(parsed.type);
    void this.ensureDiscoverLoaded(false);
  }

  private async ensureDiscoverLoaded(forceReload: boolean): Promise<void> {
    if (!forceReload) {
      const existing = this.discoverPreferences() ?? this.searchState.getDiscoverPreferences();
      if (existing) {
        this.discoverPreferences.set(existing);
        this.discoverPreferencesFailed.set(false);
        this.discoverPreferencesLoading.set(false);
        await this.hydrateDiscoverForCurrentRoute();
        return;
      }
      if (this.discoverPreferencesLoading()) {
        return;
      }
    }

    const seq = ++this.discoverPrefsSeq;
    this.discoverPreferencesLoading.set(true);
    this.discoverPreferencesFailed.set(false);

    try {
      const res = await this.api.get<CatalogPreferencesResponse>('/api/catalog/preferences');
      if (this.destroyed || seq !== this.discoverPrefsSeq) return;

      this.searchState.setDiscoverPreferences(res.preferences);
      this.discoverPreferences.set(res.preferences);
      this.discoverPreferencesFailed.set(false);
      this.discoverPreferencesLoading.set(false);

      await this.hydrateDiscoverForCurrentRoute();
    } catch {
      if (this.destroyed || seq !== this.discoverPrefsSeq) return;
      this.discoverPreferences.set(null);
      this.discoverPreferencesFailed.set(true);
      this.discoverPreferencesLoading.set(false);
      if (this.activeDiscoverShelfId()) {
        this.clearSeeAllState();
      }
    }
  }

  private async hydrateDiscoverForCurrentRoute(): Promise<void> {
    if (this.hasSearched() || this.loading() || this.appliedRouteKey !== '') return;

    const requestedShelfId = this.activeDiscoverShelfId();
    if (requestedShelfId) {
      const shelf = this.activeSeeAllShelf();
      if (!shelf) {
        // Stale or unknown shelf ID: fall back cleanly to Discover shelves
        this.clearSeeAllState();
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { discover: null },
          replaceUrl: true,
        });
        await this.loadEnabledDiscoverShelves();
        return;
      }
      await this.loadSeeAllShelf(shelf, false);
      return;
    }

    await this.loadEnabledDiscoverShelves();
  }

  private async loadEnabledDiscoverShelves(): Promise<void> {
    const enabled = this.enabledDiscoverShelves();
    if (enabled.length === 0) return;

    const seq = ++this.discoverShelvesSeq;
    const shelvesToFetch: UserCatalogShelf[] = [];

    for (const shelf of enabled) {
      const queryKey = buildDiscoverShelfQueryKey(shelf);
      const cached = this.searchState.getDiscoverBrowseCache(queryKey);
      if (cached) {
        this.updateShelfState(shelf.id, {
          status: 'loaded',
          items: cached.items,
          resolvedGenre: cached.resolvedGenre,
          errorMessage: null,
        });
        this.enqueueAvailabilityHydration(sliceShelfPreview(cached.items));
        continue;
      }

      const currentState = this.shelfStates().get(shelf.id);
      if (currentState?.status === 'loaded') {
        continue;
      }

      this.updateShelfState(shelf.id, {
        status: 'loading',
        items: [],
        resolvedGenre: null,
        errorMessage: null,
      });
      shelvesToFetch.push(shelf);
    }

    if (shelvesToFetch.length === 0) return;

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < shelvesToFetch.length && !this.destroyed && seq === this.discoverShelvesSeq) {
        const shelf = shelvesToFetch[cursor++]!;
        await this.fetchDiscoverShelf(shelf, seq, false);
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(MAX_CONCURRENT_SHELF_LOADS, shelvesToFetch.length) },
        () => worker(),
      ),
    );
  }

  private async fetchDiscoverShelf(
    shelf: UserCatalogShelf,
    seq: number,
    forceRefresh: boolean,
  ): Promise<void> {
    const queryKey = buildDiscoverShelfQueryKey(shelf);
    if (!forceRefresh) {
      const cached = this.searchState.getDiscoverBrowseCache(queryKey);
      if (cached) {
        this.updateShelfState(shelf.id, {
          status: 'loaded',
          items: cached.items,
          resolvedGenre: cached.resolvedGenre,
          errorMessage: null,
        });
        this.enqueueAvailabilityHydration(sliceShelfPreview(cached.items));
        return;
      }
    }

    this.updateShelfState(shelf.id, {
      status: 'loading',
      items: [],
      resolvedGenre: null,
      errorMessage: null,
    });

    try {
      const res = await this.api.get<DiscoverBrowseResponse>(
        '/api/catalog/discover/browse',
        buildDiscoverBrowseParams(shelf, 0),
      );
      if (this.destroyed || seq !== this.discoverShelvesSeq) return;

      const nextSkip = res.skip + res.items.length;
      const hasMore = res.hasMore && res.items.length > 0;
      this.searchState.setDiscoverBrowseCache(queryKey, {
        items: res.items,
        nextSkip,
        hasMore,
        resolvedGenre: res.genre,
        scrollY: 0,
        fetchedAt: Date.now(),
      });

      this.updateShelfState(shelf.id, {
        status: 'loaded',
        items: res.items,
        resolvedGenre: res.genre,
        errorMessage: null,
      });
      this.enqueueAvailabilityHydration(sliceShelfPreview(res.items));
    } catch (err) {
      if (this.destroyed || seq !== this.discoverShelvesSeq) return;
      this.updateShelfState(shelf.id, {
        status: 'error',
        items: [],
        resolvedGenre: null,
        errorMessage:
          err instanceof ApiError ? err.message : 'Unable to load this catalog right now.',
      });
    }
  }

  private async loadSeeAllShelf(
    shelf: UserCatalogShelf,
    forceRefresh: boolean,
  ): Promise<void> {
    const seq = ++this.seeAllSeq;
    const queryKey = buildDiscoverShelfQueryKey(shelf);
    this.seeAllError.set(null);
    this.seeAllLoadMoreError.set(null);
    this.seeAllLoadingMore.set(false);

    if (!forceRefresh) {
      const cached = this.searchState.getDiscoverBrowseCache(queryKey);
      if (cached) {
        this.seeAllItems.set(cached.items);
        this.seeAllNextSkip.set(cached.nextSkip);
        this.seeAllHasMore.set(cached.hasMore);
        this.seeAllResolvedGenre.set(cached.resolvedGenre);
        this.seeAllLoading.set(false);
        this.enqueueAvailabilityHydration(cached.items);
        this.scheduleScrollRestore(cached.scrollY);
        return;
      }
    }

    this.seeAllLoading.set(true);
    this.seeAllItems.set([]);
    this.seeAllNextSkip.set(0);
    this.seeAllHasMore.set(false);
    this.seeAllResolvedGenre.set(null);

    try {
      const res = await this.api.get<DiscoverBrowseResponse>(
        '/api/catalog/discover/browse',
        buildDiscoverBrowseParams(shelf, 0),
      );
      if (this.destroyed || seq !== this.seeAllSeq) return;

      const nextSkip = res.skip + res.items.length;
      const hasMore = res.hasMore && res.items.length > 0;
      this.seeAllItems.set(res.items);
      this.seeAllNextSkip.set(nextSkip);
      this.seeAllHasMore.set(hasMore);
      this.seeAllResolvedGenre.set(res.genre);

      this.searchState.setDiscoverBrowseCache(queryKey, {
        items: res.items,
        nextSkip,
        hasMore,
        resolvedGenre: res.genre,
        scrollY: 0,
        fetchedAt: Date.now(),
      });

      this.updateShelfState(shelf.id, {
        status: 'loaded',
        items: res.items,
        resolvedGenre: res.genre,
        errorMessage: null,
      });

      this.enqueueAvailabilityHydration(res.items);
      this.scheduleScrollRestore(0);
    } catch (err) {
      if (this.destroyed || seq !== this.seeAllSeq) return;
      this.seeAllError.set(
        err instanceof ApiError ? err.message : 'Unable to load catalog titles right now.',
      );
      this.seeAllItems.set([]);
      this.seeAllHasMore.set(false);
    } finally {
      if (!this.destroyed && seq === this.seeAllSeq) {
        this.seeAllLoading.set(false);
      }
    }
  }

  private updateShelfState(shelfId: string, nextState: ShelfRuntimeState): void {
    this.shelfStates.update((prev) => {
      const next = new Map(prev);
      next.set(shelfId, nextState);
      return next;
    });
  }

  private clearSeeAllState(): void {
    this.activeDiscoverShelfId.set(null);
    this.seeAllItems.set([]);
    this.seeAllLoading.set(false);
    this.seeAllLoadingMore.set(false);
    this.seeAllHasMore.set(false);
    this.seeAllNextSkip.set(0);
    this.seeAllResolvedGenre.set(null);
    this.seeAllError.set(null);
    this.seeAllLoadMoreError.set(null);
  }

  private syncUrlAndSearch(
    query: string,
    type: CatalogSearchType,
    person: string | null,
  ): void {
    this.seeAllSeq += 1;
    this.clearSeeAllState();

    const routeKey = this.buildRouteKey(query, type, person);
    if (routeKey === this.appliedRouteKey && (this.hasSearched() || this.loading())) {
      return;
    }
    this.appliedRouteKey = routeKey;

    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        ...buildSearchQueryParams({ query, type, person }),
        discover: null,
      },
      replaceUrl: true,
    });

    const cached = this.searchState.getCachedEntry(query, type);
    if (cached) {
      this.restoreFromSnapshot({ ...cached, person }, false);
      return;
    }

    void this.executeSearch(query, type, person);
  }

  private restoreFromSnapshot(snapshot: SearchSnapshot, syncUrl: boolean): void {
    this.searchSeq += 1;
    const routeKey = this.buildRouteKey(snapshot.query, snapshot.type, snapshot.person);
    this.appliedRouteKey = routeKey;

    const restoredVisible = clampVisibleCount(snapshot.visibleCount, snapshot.results.length);

    this.query.set(snapshot.query);
    this.lastQuery.set(snapshot.query);
    this.typeFilter.set(snapshot.type);
    this.activePerson.set(snapshot.person);
    this.results.set(snapshot.results);
    this.visibleCount.set(restoredVisible);
    this.hasSearched.set(snapshot.hasSearched);
    this.loading.set(false);
    this.errorMessage.set(null);
    this.availabilityMap.set(this.searchState.getAvailabilityMap());

    this.searchState.saveSearch({
      query: snapshot.query,
      type: snapshot.type,
      person: snapshot.person,
      results: snapshot.results,
      hasSearched: snapshot.hasSearched,
      visibleCount: restoredVisible,
      scrollY: snapshot.scrollY,
    });

    if (syncUrl) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          ...buildSearchQueryParams(snapshot),
          discover: null,
        },
        replaceUrl: true,
      });
    }

    this.scheduleScrollRestore(snapshot.scrollY);
    this.enqueueAvailabilityHydration(snapshot.results.slice(0, restoredVisible));
  }

  private resetLocalState(): void {
    this.query.set('');
    this.lastQuery.set('');
    this.typeFilter.set('all');
    this.activePerson.set(null);
    this.loading.set(false);
    this.hasSearched.set(false);
    this.errorMessage.set(null);
    this.results.set([]);
    this.visibleCount.set(SEARCH_BATCH_SIZE);
    this.appliedRouteKey = '';
  }

  private disconnectScrollObserver(): void {
    if (this.scrollObserver) {
      this.scrollObserver.disconnect();
      this.scrollObserver = null;
    }
  }

  private disconnectSeeAllObserver(): void {
    if (this.seeAllObserver) {
      this.seeAllObserver.disconnect();
      this.seeAllObserver = null;
    }
  }

  private buildRouteKey(
    query: string,
    type: CatalogSearchType,
    person: string | null,
  ): string {
    return `${type}::${query.trim().toLowerCase()}::${(person ?? '').trim().toLowerCase()}`;
  }

  private scheduleScrollRestore(targetY: number): void {
    this.cancelPendingScrollRestore();
    if (typeof globalThis.window?.scrollTo !== 'function') return;
    const y = Math.max(0, Math.round(targetY));
    this.isRestoringScroll = true;

    const applyScroll = (): void => {
      try {
        globalThis.window.scrollTo({
          top: y,
          left: 0,
          behavior: 'instant' as ScrollBehavior,
        });
      } catch {
        globalThis.window.scrollTo(0, y);
      }
      this.isRestoringScroll = false;
    };

    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.restoreRaf1 = globalThis.requestAnimationFrame(() => {
        this.restoreRaf1 = null;
        this.restoreRaf2 = globalThis.requestAnimationFrame(() => {
          this.restoreRaf2 = null;
          applyScroll();
        });
      });
    } else {
      applyScroll();
    }
  }

  private cancelPendingScrollRestore(): void {
    if (typeof globalThis.cancelAnimationFrame === 'function') {
      if (this.restoreRaf1 !== null) {
        globalThis.cancelAnimationFrame(this.restoreRaf1);
      }
      if (this.restoreRaf2 !== null) {
        globalThis.cancelAnimationFrame(this.restoreRaf2);
      }
    }
    this.restoreRaf1 = null;
    this.restoreRaf2 = null;
    this.isRestoringScroll = false;
  }

  private async executeSearch(
    query: string,
    type: CatalogSearchType,
    person: string | null,
  ): Promise<void> {
    this.cancelPendingScrollRestore();
    const seq = ++this.searchSeq;
    this.loading.set(true);
    this.errorMessage.set(null);

    try {
      const res = await this.api.get<CatalogSearchResponse>('/api/catalog/search', {
        q: query,
        type,
      });
      if (this.destroyed || seq !== this.searchSeq) return;
      const initialVisible = clampVisibleCount(SEARCH_BATCH_SIZE, res.results.length);
      this.results.set(res.results);
      this.visibleCount.set(initialVisible);
      this.lastQuery.set(query);
      this.hasSearched.set(true);
      this.searchState.saveSearch({
        query,
        type,
        person,
        results: res.results,
        hasSearched: true,
        visibleCount: initialVisible,
        scrollY: 0,
      });
      this.availabilityMap.set(this.searchState.getAvailabilityMap());
      this.enqueueAvailabilityHydration(res.results.slice(0, initialVisible));
    } catch (err) {
      if (this.destroyed || seq !== this.searchSeq) return;
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Unable to search catalog right now.',
      );
      this.results.set([]);
      this.visibleCount.set(0);
      this.lastQuery.set(query);
      this.hasSearched.set(true);
    } finally {
      if (!this.destroyed && seq === this.searchSeq) {
        this.loading.set(false);
      }
    }
  }

  private enqueueAvailabilityHydration(cards: readonly CatalogSearchCard[]): void {
    const uniqueIds = collectUniqueImdbIds(cards);
    for (const id of uniqueIds) {
      if (
        !this.searchState.getAvailability(id) &&
        !this.inFlightAvailabilityIds.has(id) &&
        !this.queuedAvailabilityIds.has(id)
      ) {
        this.queuedAvailabilityIds.add(id);
        this.availabilityQueue.push(id);
      }
    }

    this.availabilityMap.set(this.searchState.getAvailabilityMap());
    this.pumpAvailabilityQueue();
  }

  private pumpAvailabilityQueue(): void {
    while (
      !this.destroyed &&
      this.activeAvailabilityWorkers < MAX_CONCURRENT_AVAILABILITY_CHECKS &&
      this.availabilityQueue.length > 0
    ) {
      const imdbId = this.availabilityQueue.shift()!;
      this.queuedAvailabilityIds.delete(imdbId);
      if (this.searchState.getAvailability(imdbId) || this.inFlightAvailabilityIds.has(imdbId)) {
        continue;
      }
      this.inFlightAvailabilityIds.add(imdbId);
      this.activeAvailabilityWorkers += 1;

      void this.fetchSingleAvailability(imdbId);
    }
  }

  private async fetchSingleAvailability(imdbId: string): Promise<void> {
    try {
      const result = await this.api.get<LibraryAvailabilityResult>(
        `/api/library/availability/${encodeURIComponent(imdbId)}`,
      );
      if (this.destroyed) return;
      this.searchState.setAvailability(imdbId, result);
      this.availabilityMap.set(this.searchState.getAvailabilityMap());
    } catch {
      // Ignore individual availability check failures
    } finally {
      this.inFlightAvailabilityIds.delete(imdbId);
      this.activeAvailabilityWorkers = Math.max(0, this.activeAvailabilityWorkers - 1);
      if (!this.destroyed) {
        this.pumpAvailabilityQueue();
      }
    }
  }
}
