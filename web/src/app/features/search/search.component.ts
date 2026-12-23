import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { NgIcon, provideIcons } from '@ng-icons/core';
import { lucideAlertCircle, lucideFilm, lucideSearch, lucideTv, lucideX } from '@ng-icons/lucide';
import { HlmAlert, HlmAlertDescription, HlmAlertTitle } from '@spartan-ng/helm/alert';
import { HlmBadge } from '@spartan-ng/helm/badge';
import { HlmButton } from '@spartan-ng/helm/button';
import { HlmInput } from '@spartan-ng/helm/input';
import { ApiError, ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { DownloadsStoreService } from '../../core/downloads-store.service';
import type {
  CatalogSearchCard,
  CatalogSearchResponse,
  CatalogSearchType,
  LibraryAvailabilityResult,
} from '../../core/models';

const FALLBACK_GRADIENTS = [
  'linear-gradient(135deg, #0e4d64 0%, #0b1120 100%)',
  'linear-gradient(135deg, #1e3a5f 0%, #0f172a 100%)',
  'linear-gradient(135deg, #164e63 0%, #111827 100%)',
  'linear-gradient(135deg, #1f2937 0%, #0b1120 100%)',
];

@Component({
  selector: 'app-search',
  standalone: true,
  imports: [
    RouterLink,
    HlmAlert,
    HlmAlertTitle,
    HlmAlertDescription,
    HlmBadge,
    HlmButton,
    HlmInput,
    NgIcon,
  ],
  viewProviders: [
    provideIcons({
      lucideSearch,
      lucideFilm,
      lucideTv,
      lucideAlertCircle,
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
            placeholder="Search movies or series (e.g. Dune, Severance, Breaking Bad)..."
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

      @if (errorMessage()) {
        <div hlmAlert variant="destructive">
          <ng-icon name="lucideAlertCircle" size="16" />
          <h4 hlmAlertTitle>Search unavailable</h4>
          <div hlmAlertDescription>{{ errorMessage() }}</div>
        </div>
      }

      <!-- Loading Skeletons -->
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
      } @else if (!hasSearched()) {
        <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-14 text-center">
          <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <ng-icon name="lucideSearch" size="22" />
          </div>
          <h2 class="mt-3 text-base font-semibold text-foreground">Find something to watch</h2>
          <p class="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
            Type at least 2 characters to search movies and TV series. Titles already in your Jellyfin library are automatically marked.
          </p>
        </div>
      } @else if (results().length === 0) {
        <div class="rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
          <h2 class="text-sm font-semibold text-foreground">No titles found for "{{ lastQuery() }}"</h2>
          <p class="mt-1 text-xs text-muted-foreground">
            Try a different title, remove extra punctuation, or switch the Movies / TV Series filter.
          </p>
        </div>
      } @else {
        <div class="flex items-center justify-between text-xs text-muted-foreground">
          <span>Showing {{ results().length }} result{{ results().length === 1 ? '' : 's' }} for "{{ lastQuery() }}"</span>
        </div>

        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
          @for (card of results(); track card.mediaType + ':' + card.imdbId) {
            @let avail = availabilityMap().get(card.imdbId);
            @let requested = requestedImdbIds().has(card.imdbId);
            <a
              [routerLink]="['/title', card.mediaType, card.imdbId]"
              class="group flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xs transition hover:-translate-y-0.5 hover:border-ring/60 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
          }
        </div>
      }
    </div>
  `,
})
export class SearchComponent implements OnDestroy {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(ApiService);
  private readonly store = inject(DownloadsStoreService);

  protected readonly query = signal<string>('');
  protected readonly lastQuery = signal<string>('');
  protected readonly typeFilter = signal<CatalogSearchType>('all');
  protected readonly loading = signal<boolean>(false);
  protected readonly hasSearched = signal<boolean>(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly results = signal<CatalogSearchCard[]>([]);
  protected readonly brokenPosters = signal<Set<string>>(new Set());
  protected readonly availabilityMap = signal<Map<string, LibraryAvailabilityResult>>(new Map());

  protected readonly skeletonSlots = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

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
  private readonly availabilityCache = new Map<string, LibraryAvailabilityResult>();

  ngOnDestroy(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  protected onQueryInput(value: string): void {
    this.query.set(value);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const trimmed = value.trim();
    if (trimmed.length === 0) {
      this.searchSeq += 1;
      this.loading.set(false);
      this.hasSearched.set(false);
      this.errorMessage.set(null);
      this.results.set([]);
      return;
    }

    if (trimmed.length < 2) {
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.executeSearch(trimmed, this.typeFilter());
    }, 280);
  }

  protected setTypeFilter(type: CatalogSearchType): void {
    if (this.typeFilter() === type) return;
    this.typeFilter.set(type);
    const trimmed = this.query().trim();
    if (trimmed.length >= 2) {
      void this.executeSearch(trimmed, type);
    }
  }

  protected runSearchNow(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const trimmed = this.query().trim();
    if (trimmed.length >= 1) {
      void this.executeSearch(trimmed, this.typeFilter());
    }
  }

  protected clearQuery(): void {
    this.onQueryInput('');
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

  private async executeSearch(query: string, type: CatalogSearchType): Promise<void> {
    const seq = ++this.searchSeq;
    this.loading.set(true);
    this.errorMessage.set(null);

    try {
      const res = await this.api.get<CatalogSearchResponse>('/api/catalog/search', {
        q: query,
        type,
      });
      if (seq !== this.searchSeq) return;
      this.results.set(res.results);
      this.lastQuery.set(query);
      this.hasSearched.set(true);
      void this.hydrateAvailability(res.results, seq);
    } catch (err) {
      if (seq !== this.searchSeq) return;
      this.errorMessage.set(
        err instanceof ApiError ? err.message : 'Unable to search catalog right now.',
      );
      this.hasSearched.set(true);
    } finally {
      if (seq === this.searchSeq) {
        this.loading.set(false);
      }
    }
  }

  private async hydrateAvailability(cards: readonly CatalogSearchCard[], seq: number): Promise<void> {
    const uniqueIds = [...new Set(cards.slice(0, 16).map((c) => c.imdbId))];
    const missingIds: string[] = [];

    for (const id of uniqueIds) {
      if (!this.availabilityCache.has(id)) {
        missingIds.push(id);
      }
    }

    if (this.availabilityCache.size > 0) {
      this.availabilityMap.set(new Map(this.availabilityCache));
    }

    if (missingIds.length === 0) return;

    const concurrency = 4;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < missingIds.length && seq === this.searchSeq) {
        const imdbId = missingIds[cursor++];
        try {
          const result = await this.api.get<LibraryAvailabilityResult>(
            `/api/library/availability/${encodeURIComponent(imdbId)}`,
          );
          if (seq !== this.searchSeq) return;
          this.availabilityCache.set(imdbId, result);
          this.availabilityMap.set(new Map(this.availabilityCache));
        } catch {
          // Ignore individual availability check failures
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, missingIds.length) }, () => worker()),
    );
  }
}
