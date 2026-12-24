import { Injectable } from '@angular/core';
import type {
  CatalogSearchCard,
  CatalogSearchType,
  LibraryAvailabilityResult,
  UserCatalogPreferences,
} from './models';

export const DEFAULT_MAX_SEARCH_CACHE_ENTRIES = 20;
export const SEARCH_BATCH_SIZE = 20;
export const DEFAULT_DISCOVER_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_AVAILABILITY_CACHE_ENTRIES = 250;
const MAX_DISCOVER_BROWSE_CACHE_ENTRIES = 24;

export interface DiscoverBrowseCacheEntry {
  items: CatalogSearchCard[];
  nextSkip: number;
  hasMore: boolean;
  resolvedGenre: string | null;
  scrollY: number;
  fetchedAt: number;
}

export interface SearchSnapshot {
  query: string;
  type: CatalogSearchType;
  person: string | null;
  results: CatalogSearchCard[];
  availabilityByImdb: Record<string, LibraryAvailabilityResult>;
  hasSearched: boolean;
  visibleCount: number;
  scrollY: number;
}

export interface SaveSearchInput {
  query: string;
  type: CatalogSearchType;
  person: string | null;
  results: readonly CatalogSearchCard[];
  hasSearched: boolean;
  visibleCount?: number;
  scrollY?: number;
}

export interface SearchRouteParams {
  query: string;
  type: CatalogSearchType;
  person: string | null;
  hasExplicitParams: boolean;
}

export interface ParamMapLike {
  get(name: string): string | null;
  has(name: string): boolean;
}

interface CachedSearchEntry {
  query: string;
  type: CatalogSearchType;
  person: string | null;
  results: CatalogSearchCard[];
  hasSearched: boolean;
  visibleCount: number;
  scrollY: number;
}

export function normalizeCatalogSearchType(raw: string | null | undefined): CatalogSearchType {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'movie' || normalized === 'series' || normalized === 'all') {
    return normalized;
  }
  return 'all';
}

export function buildSearchCacheKey(type: CatalogSearchType, query: string): string {
  return `${type}::${query.trim().toLowerCase()}`;
}

export function parseSearchRouteParams(params: ParamMapLike): SearchRouteParams {
  const hasExplicitParams = params.has('q') || params.has('type') || params.has('person');
  const rawPerson = (params.get('person') ?? '').trim();
  const person = rawPerson.length > 0 ? rawPerson : null;
  const rawQuery = (params.get('q') ?? '').trim();
  const query = rawQuery.length > 0 ? rawQuery : (person ?? '');
  const type = normalizeCatalogSearchType(params.get('type'));

  return {
    query,
    type,
    person,
    hasExplicitParams,
  };
}

export function buildSearchQueryParams(state: {
  query: string;
  type: CatalogSearchType;
  person?: string | null;
}): { q: string | null; type: CatalogSearchType | null; person: string | null } {
  const trimmedQuery = state.query.trim();
  if (!trimmedQuery) {
    return { q: null, type: null, person: null };
  }
  const trimmedPerson = (state.person ?? '').trim();
  return {
    q: trimmedQuery,
    type: state.type,
    person: trimmedPerson.length > 0 ? trimmedPerson : null,
  };
}

export function buildPersonSearchQueryParams(personName: string): {
  q: string;
  type: CatalogSearchType;
  person: string;
} {
  const trimmed = personName.trim();
  return {
    q: trimmed,
    type: 'all',
    person: trimmed,
  };
}

export function isFromSearchNavigationState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  return (state as { fromSearch?: unknown }).fromSearch === true;
}

function clampScrollY(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

export function clampVisibleCount(
  visibleCount: number | undefined,
  totalResults: number,
  batchSize = SEARCH_BATCH_SIZE,
): number {
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(totalResults) ? totalResults : 0));
  if (safeTotal === 0) return 0;
  const safeBatch = Math.max(1, Math.floor(Number.isFinite(batchSize) ? batchSize : SEARCH_BATCH_SIZE));
  if (visibleCount === undefined || !Number.isFinite(visibleCount) || visibleCount <= 0) {
    return Math.min(safeTotal, safeBatch);
  }
  return Math.min(safeTotal, Math.max(1, Math.floor(visibleCount)));
}

@Injectable({ providedIn: 'root' })
export class SearchStateService {
  private readonly cache = new Map<string, CachedSearchEntry>();
  private readonly availability = new Map<string, LibraryAvailabilityResult>();
  private readonly discoverBrowseCache = new Map<string, DiscoverBrowseCacheEntry>();
  private discoverPreferences: UserCatalogPreferences | null = null;
  private discoverScrollY = 0;
  private discoverTypeFilter: CatalogSearchType = 'all';
  private activeEntry: CachedSearchEntry | null = null;
  private maxCacheEntries = DEFAULT_MAX_SEARCH_CACHE_ENTRIES;

  setMaxCacheEntries(limit: number): void {
    this.maxCacheEntries = Math.max(1, Math.floor(limit));
    this.evictIfNeeded();
  }

  saveSearch(input: SaveSearchInput): void {
    const query = input.query.trim();
    const person = input.person?.trim() || null;
    const key = buildSearchCacheKey(input.type, query);
    const existing = query ? this.cache.get(key) : undefined;
    const scrollY =
      input.scrollY !== undefined
        ? clampScrollY(input.scrollY)
        : existing
          ? existing.scrollY
          : 0;
    const visibleCount = clampVisibleCount(
      input.visibleCount !== undefined ? input.visibleCount : existing?.visibleCount,
      input.results.length,
    );

    const entry: CachedSearchEntry = {
      query,
      type: input.type,
      person,
      results: [...input.results],
      hasSearched: input.hasSearched,
      visibleCount,
      scrollY,
    };

    if (query.length > 0 && input.hasSearched) {
      if (this.cache.has(key)) {
        this.cache.delete(key);
      }
      this.cache.set(key, entry);
      this.evictIfNeeded();
    }

    this.activeEntry = query.length > 0 ? entry : null;
  }

  getActiveState(): SearchSnapshot | null {
    if (!this.activeEntry) return null;
    return this.toSnapshot(this.activeEntry);
  }

  getCachedEntry(query: string, type: CatalogSearchType): SearchSnapshot | null {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const key = buildSearchCacheKey(type, trimmed);
    const entry = this.cache.get(key);
    if (!entry) return null;

    // Refresh LRU recency
    this.cache.delete(key);
    this.cache.set(key, entry);
    return this.toSnapshot(entry);
  }

  updateScrollY(scrollY: number, target?: { query: string; type: CatalogSearchType }): void {
    const clamped = clampScrollY(scrollY);
    if (target) {
      const key = buildSearchCacheKey(target.type, target.query);
      const cached = this.cache.get(key);
      if (cached) {
        cached.scrollY = clamped;
      }
      if (
        this.activeEntry &&
        buildSearchCacheKey(this.activeEntry.type, this.activeEntry.query) === key
      ) {
        this.activeEntry.scrollY = clamped;
      }
      return;
    }

    if (this.activeEntry) {
      this.activeEntry.scrollY = clamped;
      const key = buildSearchCacheKey(this.activeEntry.type, this.activeEntry.query);
      const cached = this.cache.get(key);
      if (cached) {
        cached.scrollY = clamped;
      }
    }
  }

  updateVisibleCount(
    visibleCount: number,
    target?: { query: string; type: CatalogSearchType },
  ): void {
    if (target) {
      const key = buildSearchCacheKey(target.type, target.query);
      const cached = this.cache.get(key);
      if (cached) {
        cached.visibleCount = clampVisibleCount(visibleCount, cached.results.length);
      }
      if (
        this.activeEntry &&
        buildSearchCacheKey(this.activeEntry.type, this.activeEntry.query) === key
      ) {
        this.activeEntry.visibleCount = clampVisibleCount(
          visibleCount,
          this.activeEntry.results.length,
        );
      }
      return;
    }

    if (this.activeEntry) {
      const clamped = clampVisibleCount(visibleCount, this.activeEntry.results.length);
      this.activeEntry.visibleCount = clamped;
      const key = buildSearchCacheKey(this.activeEntry.type, this.activeEntry.query);
      const cached = this.cache.get(key);
      if (cached) {
        cached.visibleCount = clampVisibleCount(visibleCount, cached.results.length);
      }
    }
  }

  preparePersonSearch(personName: string): void {
    const trimmed = personName.trim();
    if (!trimmed) return;
    const key = buildSearchCacheKey('all', trimmed);
    const cached = this.cache.get(key);
    if (cached) {
      cached.scrollY = 0;
      cached.visibleCount = clampVisibleCount(SEARCH_BATCH_SIZE, cached.results.length);
      cached.person = trimmed;
    }
  }

  setAvailability(imdbId: string, result: LibraryAvailabilityResult): void {
    if (!imdbId) return;
    if (this.availability.has(imdbId)) {
      this.availability.delete(imdbId);
    }
    this.availability.set(imdbId, result);
    while (this.availability.size > MAX_AVAILABILITY_CACHE_ENTRIES) {
      const oldest = this.availability.keys().next().value;
      if (oldest === undefined) break;
      this.availability.delete(oldest);
    }
  }

  getAvailability(imdbId: string): LibraryAvailabilityResult | undefined {
    return this.availability.get(imdbId);
  }

  getAvailabilityMap(): Map<string, LibraryAvailabilityResult> {
    return new Map(this.availability);
  }

  getAvailabilityRecord(): Record<string, LibraryAvailabilityResult> {
    const record: Record<string, LibraryAvailabilityResult> = {};
    for (const [key, value] of this.availability.entries()) {
      record[key] = value;
    }
    return record;
  }

  getLastRouteQueryParams(): { q: string; type: CatalogSearchType; person?: string } | null {
    if (!this.activeEntry || this.activeEntry.query.trim().length === 0) {
      return null;
    }
    const params: { q: string; type: CatalogSearchType; person?: string } = {
      q: this.activeEntry.query,
      type: this.activeEntry.type,
    };
    if (this.activeEntry.person) {
      params.person = this.activeEntry.person;
    }
    return params;
  }

  getDiscoverPreferences(): UserCatalogPreferences | null {
    if (!this.discoverPreferences) return null;
    return {
      ...this.discoverPreferences,
      shelves: this.discoverPreferences.shelves.map((shelf) => ({ ...shelf })),
    };
  }

  setDiscoverPreferences(preferences: UserCatalogPreferences | null): void {
    if (!preferences) {
      this.discoverPreferences = null;
      return;
    }
    this.discoverPreferences = {
      ...preferences,
      shelves: preferences.shelves.map((shelf) => ({ ...shelf })),
    };
  }

  getDiscoverBrowseCache(
    queryKey: string,
    now = Date.now(),
    ttlMs = DEFAULT_DISCOVER_CACHE_TTL_MS,
  ): DiscoverBrowseCacheEntry | null {
    const entry = this.discoverBrowseCache.get(queryKey);
    if (!entry) return null;
    if (ttlMs > 0 && now - entry.fetchedAt >= ttlMs) {
      this.discoverBrowseCache.delete(queryKey);
      return null;
    }
    // Refresh LRU recency
    this.discoverBrowseCache.delete(queryKey);
    this.discoverBrowseCache.set(queryKey, entry);
    return {
      ...entry,
      items: [...entry.items],
    };
  }

  setDiscoverBrowseCache(queryKey: string, entry: DiscoverBrowseCacheEntry): void {
    if (!queryKey) return;
    if (this.discoverBrowseCache.has(queryKey)) {
      this.discoverBrowseCache.delete(queryKey);
    }
    this.discoverBrowseCache.set(queryKey, {
      ...entry,
      items: [...entry.items],
      scrollY: clampScrollY(entry.scrollY),
    });
    while (this.discoverBrowseCache.size > MAX_DISCOVER_BROWSE_CACHE_ENTRIES) {
      const oldest = this.discoverBrowseCache.keys().next().value;
      if (oldest === undefined) break;
      this.discoverBrowseCache.delete(oldest);
    }
  }

  updateDiscoverBrowseScrollY(queryKey: string, scrollY: number): void {
    const entry = this.discoverBrowseCache.get(queryKey);
    if (!entry) return;
    entry.scrollY = clampScrollY(scrollY);
  }

  getDiscoverScrollY(): number {
    return this.discoverScrollY;
  }

  setDiscoverScrollY(scrollY: number): void {
    this.discoverScrollY = clampScrollY(scrollY);
  }

  getDiscoverTypeFilter(): CatalogSearchType {
    return this.discoverTypeFilter;
  }

  setDiscoverTypeFilter(type: CatalogSearchType): void {
    this.discoverTypeFilter = type;
  }

  clearDiscoverCache(): void {
    this.discoverPreferences = null;
    this.discoverBrowseCache.clear();
  }

  clearActiveState(): void {
    this.activeEntry = null;
  }

  clear(): void {
    this.activeEntry = null;
    this.cache.clear();
    this.availability.clear();
    this.discoverPreferences = null;
    this.discoverBrowseCache.clear();
    this.discoverScrollY = 0;
    this.discoverTypeFilter = 'all';
  }

  private evictIfNeeded(): void {
    while (this.cache.size > this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private toSnapshot(entry: CachedSearchEntry): SearchSnapshot {
    return {
      query: entry.query,
      type: entry.type,
      person: entry.person,
      results: [...entry.results],
      availabilityByImdb: this.getAvailabilityRecord(),
      hasSearched: entry.hasSearched,
      visibleCount: clampVisibleCount(entry.visibleCount, entry.results.length),
      scrollY: entry.scrollY,
    };
  }
}
