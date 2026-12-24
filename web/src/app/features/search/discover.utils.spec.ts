import { describe, expect, it } from 'bun:test';
import type { CatalogSearchCard, UserCatalogShelf } from '../../core/models';
import {
  DISCOVER_SHELF_PREVIEW_LIMIT,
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

function makeShelf(overrides: Partial<UserCatalogShelf> = {}): UserCatalogShelf {
  return {
    id: 'default-movie-top',
    mediaType: 'movie',
    catalogId: 'top',
    genre: null,
    label: null,
    enabled: true,
    ...overrides,
  };
}

function makeCard(overrides: Partial<CatalogSearchCard> = {}): CatalogSearchCard {
  return {
    imdbId: 'tt15239678',
    mediaType: 'movie',
    title: 'Dune: Part Two',
    year: '2024',
    posterUrl: 'https://images.example.com/dune2.jpg',
    ...overrides,
  };
}

function makeParamMap(record: Record<string, string | null | undefined>) {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(record)) {
    if (value !== null && value !== undefined) {
      entries.set(key, value);
    }
  }
  return {
    get: (name: string) => entries.get(name) ?? null,
    has: (name: string) => entries.has(name),
  };
}

describe('discover.utils', () => {
  describe('resolveShelfTitle', () => {
    it('resolves default top and imdbRating titles for movies and series', () => {
      expect(resolveShelfTitle(makeShelf({ mediaType: 'movie', catalogId: 'top' }))).toBe(
        'Popular Movies',
      );
      expect(resolveShelfTitle(makeShelf({ mediaType: 'series', catalogId: 'top' }))).toBe(
        'Popular TV Series',
      );
      expect(resolveShelfTitle(makeShelf({ mediaType: 'movie', catalogId: 'imdbRating' }))).toBe(
        'Top Rated Movies',
      );
      expect(resolveShelfTitle(makeShelf({ mediaType: 'series', catalogId: 'imdbRating' }))).toBe(
        'Top Rated TV Series',
      );
    });

    it('resolves genre-scoped titles for top and imdbRating catalogs', () => {
      expect(
        resolveShelfTitle(makeShelf({ mediaType: 'movie', catalogId: 'top', genre: 'Sci-Fi' })),
      ).toBe('Sci-Fi Movies');
      expect(
        resolveShelfTitle(makeShelf({ mediaType: 'series', catalogId: 'top', genre: 'Comedy' })),
      ).toBe('Comedy TV Series');
      expect(
        resolveShelfTitle(
          makeShelf({ mediaType: 'movie', catalogId: 'imdbRating', genre: 'Sci-Fi' }),
        ),
      ).toBe('Top Rated Sci-Fi Movies');
      expect(
        resolveShelfTitle(
          makeShelf({ mediaType: 'series', catalogId: 'imdbRating', genre: 'Drama' }),
        ),
      ).toBe('Top Rated Drama TV Series');
    });

    it('resolves dynamic "current" year sentinel and pinned explicit years (D05)', () => {
      expect(
        resolveShelfTitle(makeShelf({ mediaType: 'movie', catalogId: 'year', genre: 'current' })),
      ).toBe('New Movies');
      expect(
        resolveShelfTitle(
          makeShelf({ mediaType: 'series', catalogId: 'year', genre: 'current' }),
        ),
      ).toBe('New TV Series');
      expect(
        resolveShelfTitle(
          makeShelf({ mediaType: 'movie', catalogId: 'year', genre: 'current' }),
          '2026',
        ),
      ).toBe('New Movies (2026)');
      expect(
        resolveShelfTitle(
          makeShelf({ mediaType: 'series', catalogId: 'year', genre: 'CURRENT' }),
          '2026',
        ),
      ).toBe('New TV Series (2026)');
      expect(
        resolveShelfTitle(makeShelf({ mediaType: 'movie', catalogId: 'year', genre: '2025' })),
      ).toBe('Movies (2025)');
      expect(
        resolveShelfTitle(makeShelf({ mediaType: 'series', catalogId: 'year', genre: '1999' })),
      ).toBe('TV Series (1999)');
    });

    it('prefers trimmed custom label override when provided', () => {
      expect(
        resolveShelfTitle(
          makeShelf({
            mediaType: 'movie',
            catalogId: 'year',
            genre: 'current',
            label: '  Weekend Picks  ',
          }),
          '2026',
        ),
      ).toBe('Weekend Picks');
      expect(
        resolveShelfTitle(
          makeShelf({
            mediaType: 'movie',
            catalogId: 'top',
            label: '   ',
          }),
        ),
      ).toBe('Popular Movies');
    });
  });

  describe('shelf filtering and query builders', () => {
    const shelves: UserCatalogShelf[] = [
      makeShelf({ id: 'm-top', mediaType: 'movie', catalogId: 'top', enabled: true }),
      makeShelf({ id: 's-top', mediaType: 'series', catalogId: 'top', enabled: true }),
      makeShelf({ id: 'm-year', mediaType: 'movie', catalogId: 'year', genre: 'current', enabled: false }),
      makeShelf({ id: 's-rate', mediaType: 'series', catalogId: 'imdbRating', enabled: true }),
    ];

    it('returns enabled shelves in saved order', () => {
      expect(getEnabledShelves(shelves).map((s) => s.id)).toEqual(['m-top', 's-top', 's-rate']);
    });

    it('filters shelves immediately by All / Movies / TV Series preserving order', () => {
      const enabled = getEnabledShelves(shelves);
      expect(filterShelvesByMediaType(enabled, 'all').map((s) => s.id)).toEqual([
        'm-top',
        's-top',
        's-rate',
      ]);
      expect(filterShelvesByMediaType(enabled, 'movie').map((s) => s.id)).toEqual(['m-top']);
      expect(filterShelvesByMediaType(enabled, 'series').map((s) => s.id)).toEqual([
        's-top',
        's-rate',
      ]);
    });

    it('builds stable browse cache keys and exact API query params', () => {
      expect(
        buildDiscoverShelfQueryKey({ mediaType: 'movie', catalogId: 'top', genre: null }),
      ).toBe('movie::top::');
      expect(
        buildDiscoverShelfQueryKey({ mediaType: 'movie', catalogId: 'top', genre: ' Sci-Fi ' }),
      ).toBe('movie::top::sci-fi');
      expect(
        buildDiscoverShelfQueryKey({ mediaType: 'series', catalogId: 'year', genre: 'CURRENT' }),
      ).toBe('series::year::current');

      expect(
        buildDiscoverBrowseParams({ mediaType: 'movie', catalogId: 'top', genre: null }),
      ).toEqual({
        type: 'movie',
        catalogId: 'top',
      });

      expect(
        buildDiscoverBrowseParams({ mediaType: 'movie', catalogId: 'top', genre: 'Sci-Fi' }, 0),
      ).toEqual({
        type: 'movie',
        catalogId: 'top',
        genre: 'Sci-Fi',
      });

      expect(
        buildDiscoverBrowseParams({ mediaType: 'series', catalogId: 'year', genre: 'current' }, 50),
      ).toEqual({
        type: 'series',
        catalogId: 'year',
        genre: 'current',
        skip: 50,
      });
    });
  });

  describe('preview slicing, page merging, and availability ID deduplication', () => {
    it('caps carousel preview items to DISCOVER_SHELF_PREVIEW_LIMIT by default', () => {
      const cards = Array.from({ length: 30 }, (_, idx) =>
        makeCard({ imdbId: `tt0000${String(idx + 1).padStart(3, '0')}`, title: `Title ${idx + 1}` }),
      );
      const preview = sliceShelfPreview(cards);
      expect(preview.length).toBe(DISCOVER_SHELF_PREVIEW_LIMIT);
      expect(preview[0]?.imdbId).toBe('tt0000001');
      expect(preview[preview.length - 1]?.imdbId).toBe(
        `tt0000${String(DISCOVER_SHELF_PREVIEW_LIMIT).padStart(3, '0')}`,
      );
      expect(sliceShelfPreview(cards, 5).length).toBe(5);
    });

    it('merges subsequent browse pages while deduplicating overlapping imdbIds', () => {
      const page1 = [
        makeCard({ imdbId: 'tt1000001', title: 'One' }),
        makeCard({ imdbId: 'tt1000002', title: 'Two' }),
      ];
      const page2 = [
        makeCard({ imdbId: 'tt1000002', title: 'Two (overlap)' }),
        makeCard({ imdbId: 'tt1000003', title: 'Three' }),
      ];

      const merged = mergeDiscoverPageItems(page1, page2);
      expect(merged.addedCount).toBe(1);
      expect(merged.items.map((c) => c.imdbId)).toEqual(['tt1000001', 'tt1000002', 'tt1000003']);
      expect(merged.items[1]?.title).toBe('Two');

      const noNew = mergeDiscoverPageItems(merged.items, [
        makeCard({ imdbId: 'tt1000001', title: 'Duplicate' }),
      ]);
      expect(noNew.addedCount).toBe(0);
      expect(noNew.items.length).toBe(3);
    });

    it('deduplicates IMDb IDs across cards in encounter order', () => {
      const cards = [
        makeCard({ imdbId: 'tt0000001' }),
        makeCard({ imdbId: 'tt0000002' }),
        makeCard({ imdbId: 'tt0000001' }),
        makeCard({ imdbId: 'tt0000003' }),
      ];
      expect(collectUniqueImdbIds(cards)).toEqual(['tt0000001', 'tt0000002', 'tt0000003']);
    });
  });

  describe('resolveDiscoverViewState (D06 graceful degradation & empty states)', () => {
    const movieShelf = makeShelf({ id: 'm-top', mediaType: 'movie', enabled: true });
    const seriesShelf = makeShelf({ id: 's-top', mediaType: 'series', enabled: true });

    it('returns loading while preferences are being fetched', () => {
      expect(
        resolveDiscoverViewState({
          preferencesLoading: true,
          preferencesFailed: false,
          enabledShelves: [],
          filteredShelves: [],
          shelfStatuses: new Map(),
        }),
      ).toBe('loading');
    });

    it('falls back to existing empty search placeholder when preferences request fails (D06)', () => {
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: true,
          enabledShelves: [],
          filteredShelves: [],
          shelfStatuses: new Map(),
        }),
      ).toBe('fallback-empty');
    });

    it('falls back to existing empty search placeholder when all enabled shelves fail (D06)', () => {
      const statuses = new Map<string, DiscoverShelfLoadStatus>([
        ['m-top', 'error'],
        ['s-top', 'error'],
      ]);
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: false,
          enabledShelves: [movieShelf, seriesShelf],
          filteredShelves: [movieShelf, seriesShelf],
          shelfStatuses: statuses,
        }),
      ).toBe('fallback-empty');
    });

    it('keeps shelves visible when only a subset of shelves fails or some are still loading', () => {
      const partialFail = new Map<string, DiscoverShelfLoadStatus>([
        ['m-top', 'loaded'],
        ['s-top', 'error'],
      ]);
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: false,
          enabledShelves: [movieShelf, seriesShelf],
          filteredShelves: [movieShelf, seriesShelf],
          shelfStatuses: partialFail,
        }),
      ).toBe('shelves');

      const stillLoading = new Map<string, DiscoverShelfLoadStatus>([
        ['m-top', 'error'],
        ['s-top', 'loading'],
      ]);
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: false,
          enabledShelves: [movieShelf, seriesShelf],
          filteredShelves: [movieShelf, seriesShelf],
          shelfStatuses: stillLoading,
        }),
      ).toBe('shelves');
    });

    it('returns no-enabled-shelves when user disabled all shelves', () => {
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: false,
          enabledShelves: [],
          filteredShelves: [],
          shelfStatuses: new Map(),
        }),
      ).toBe('no-enabled-shelves');
    });

    it('returns no-matching-filter when enabled shelves exist but none match active media filter', () => {
      const statuses = new Map<string, DiscoverShelfLoadStatus>([['m-top', 'loaded']]);
      expect(
        resolveDiscoverViewState({
          preferencesLoading: false,
          preferencesFailed: false,
          enabledShelves: [movieShelf],
          filteredShelves: [],
          shelfStatuses: statuses,
        }),
      ).toBe('no-matching-filter');
    });
  });

  describe('parseDiscoverRouteShelfId', () => {
    it('extracts trimmed shelf id from discover query param or returns null', () => {
      expect(parseDiscoverRouteShelfId(makeParamMap({ discover: 'default-movie-top' }))).toBe(
        'default-movie-top',
      );
      expect(parseDiscoverRouteShelfId(makeParamMap({ discover: '  custom-1  ' }))).toBe(
        'custom-1',
      );
      expect(parseDiscoverRouteShelfId(makeParamMap({ discover: '   ' }))).toBeNull();
      expect(parseDiscoverRouteShelfId(makeParamMap({}))).toBeNull();
    });
  });
});
