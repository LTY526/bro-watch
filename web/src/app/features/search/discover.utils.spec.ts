import { describe, expect, it } from 'bun:test';
import type { CatalogSearchCard, UserCatalogShelf } from '../../core/models';
import {
  DISCOVER_SHELF_PREVIEW_LIMIT,
  MAX_SHELF_ID_LENGTH,
  MAX_SHELF_LABEL_LENGTH,
  MAX_USER_CATALOG_SHELVES,
  MIN_USER_CATALOG_SHELVES,
  addCustomShelf,
  areShelvesEqual,
  buildCatalogPreferencesPayload,
  buildDiscoverBrowseParams,
  buildDiscoverShelfQueryKey,
  buildManifestGenreOptions,
  cloneCatalogShelves,
  collectUniqueImdbIds,
  filterShelvesByMediaType,
  formatDiscoverCatalogLabel,
  generateCustomShelfId,
  getEnabledShelves,
  hasDuplicateShelf,
  isDefaultShelfId,
  mergeDiscoverPageItems,
  parseDiscoverRouteShelfId,
  removeShelf,
  reorderShelf,
  resolveDiscoverViewState,
  resolveShelfTitle,
  sliceShelfPreview,
  toggleShelfEnabled,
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
        resolveShelfTitle(makeShelf({ mediaType: 'series', catalogId: 'year', genre: 'current' })),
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
      makeShelf({
        id: 'm-year',
        mediaType: 'movie',
        catalogId: 'year',
        genre: 'current',
        enabled: false,
      }),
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
        makeCard({
          imdbId: `tt0000${String(idx + 1).padStart(3, '0')}`,
          title: `Title ${idx + 1}`,
        }),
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

  describe('shelf editing helpers (T04)', () => {
    const baseShelves: UserCatalogShelf[] = [
      makeShelf({ id: 'default-movie-top', mediaType: 'movie', catalogId: 'top', enabled: true }),
      makeShelf({ id: 'default-series-top', mediaType: 'series', catalogId: 'top', enabled: true }),
      makeShelf({
        id: 'default-movie-year',
        mediaType: 'movie',
        catalogId: 'year',
        genre: 'current',
        enabled: false,
      }),
    ];

    it('exports shelf cap constants matching backend validation (1..12)', () => {
      expect(MIN_USER_CATALOG_SHELVES).toBe(1);
      expect(MAX_USER_CATALOG_SHELVES).toBe(12);
      expect(MAX_SHELF_ID_LENGTH).toBe(64);
      expect(MAX_SHELF_LABEL_LENGTH).toBe(80);
    });

    it('identifies built-in default shelf IDs vs custom shelf IDs', () => {
      expect(isDefaultShelfId('default-movie-top')).toBe(true);
      expect(isDefaultShelfId('default-series-year')).toBe(true);
      expect(isDefaultShelfId('custom-movie-top-sci-fi')).toBe(false);
    });

    it('reorders shelves immutably and ignores out-of-bounds or no-op moves', () => {
      const movedDown = reorderShelf(baseShelves, 0, 2);
      expect(movedDown.map((s) => s.id)).toEqual([
        'default-series-top',
        'default-movie-year',
        'default-movie-top',
      ]);
      // Original array must remain untouched
      expect(baseShelves.map((s) => s.id)).toEqual([
        'default-movie-top',
        'default-series-top',
        'default-movie-year',
      ]);

      const movedUp = reorderShelf(baseShelves, 2, 0);
      expect(movedUp.map((s) => s.id)).toEqual([
        'default-movie-year',
        'default-movie-top',
        'default-series-top',
      ]);

      expect(reorderShelf(baseShelves, -1, 1).map((s) => s.id)).toEqual(
        baseShelves.map((s) => s.id),
      );
      expect(reorderShelf(baseShelves, 0, 99).map((s) => s.id)).toEqual(
        baseShelves.map((s) => s.id),
      );
      expect(reorderShelf(baseShelves, 1, 1).map((s) => s.id)).toEqual(
        baseShelves.map((s) => s.id),
      );
      expect(reorderShelf(baseShelves, 0.5, 1).map((s) => s.id)).toEqual(
        baseShelves.map((s) => s.id),
      );
    });

    it('toggles shelf enabled state immutably with explicit or flipped value', () => {
      const disabled = toggleShelfEnabled(baseShelves, 'default-movie-top', false);
      expect(disabled[0]?.enabled).toBe(false);
      expect(baseShelves[0]?.enabled).toBe(true);

      const enabled = toggleShelfEnabled(baseShelves, 'default-movie-year', true);
      expect(enabled[2]?.enabled).toBe(true);
      expect(baseShelves[2]?.enabled).toBe(false);

      const flipped = toggleShelfEnabled(baseShelves, 'default-series-top');
      expect(flipped[1]?.enabled).toBe(false);

      const unknown = toggleShelfEnabled(baseShelves, 'non-existent', true);
      expect(unknown.map((s) => s.enabled)).toEqual([true, true, false]);
    });

    it('detects exact duplicates across (mediaType, catalogId, genre) case-insensitively', () => {
      const shelves = [
        ...baseShelves,
        makeShelf({
          id: 'custom-movie-top-sci-fi',
          mediaType: 'movie',
          catalogId: 'top',
          genre: 'Sci-Fi',
        }),
      ];

      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'top', genre: null }),
      ).toBe(true);
      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'top', genre: '   ' }),
      ).toBe(true);
      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'top', genre: 'sci-fi' }),
      ).toBe(true);
      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'top', genre: '  SCI-FI ' }),
      ).toBe(true);
      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'year', genre: 'CURRENT' }),
      ).toBe(true);

      expect(
        hasDuplicateShelf(shelves, { mediaType: 'series', catalogId: 'top', genre: 'Sci-Fi' }),
      ).toBe(false);
      expect(
        hasDuplicateShelf(shelves, {
          mediaType: 'movie',
          catalogId: 'imdbRating',
          genre: 'Sci-Fi',
        }),
      ).toBe(false);
      expect(
        hasDuplicateShelf(shelves, { mediaType: 'movie', catalogId: 'year', genre: '2025' }),
      ).toBe(false);
    });

    it('adds custom genre and year shelves with trimmed labels, normalized current sentinel, and unique valid IDs', () => {
      const res1 = addCustomShelf(baseShelves, {
        mediaType: 'movie',
        catalogId: 'top',
        genre: '  Sci-Fi  ',
        label: '  Space Classics  ',
      });
      expect(res1.ok).toBe(true);
      if (!res1.ok) return;
      expect(res1.shelves.length).toBe(4);
      expect(baseShelves.length).toBe(3);
      expect(res1.added.mediaType).toBe('movie');
      expect(res1.added.catalogId).toBe('top');
      expect(res1.added.genre).toBe('Sci-Fi');
      expect(res1.added.label).toBe('Space Classics');
      expect(res1.added.enabled).toBe(true);
      expect(/^[a-zA-Z0-9._-]+$/.test(res1.added.id)).toBe(true);
      expect(res1.added.id.length <= MAX_SHELF_ID_LENGTH).toBe(true);

      const res2 = addCustomShelf(res1.shelves, {
        mediaType: 'series',
        catalogId: 'year',
        genre: 'CURRENT',
        label: '   ',
      });
      expect(res2.ok).toBe(true);
      if (!res2.ok) return;
      expect(res2.added.genre).toBe('current');
      expect(res2.added.label).toBeNull();

      const res3 = addCustomShelf(res2.shelves, {
        mediaType: 'movie',
        catalogId: 'year',
        genre: '1999',
        label: null,
      });
      expect(res3.ok).toBe(true);
      if (!res3.ok) return;
      expect(res3.added.genre).toBe('1999');
    });

    it('rejects duplicate shelves, max shelf cap overflow, invalid year genres, and invalid labels', () => {
      const dup = addCustomShelf(baseShelves, {
        mediaType: 'movie',
        catalogId: 'year',
        genre: 'Current',
      });
      expect(dup.ok).toBe(false);
      if (!dup.ok) {
        expect(dup.code).toBe('DUPLICATE_SHELF');
      }

      const missingYear = addCustomShelf(baseShelves, {
        mediaType: 'series',
        catalogId: 'year',
        genre: null,
      });
      expect(missingYear.ok).toBe(false);
      if (!missingYear.ok) {
        expect(missingYear.code).toBe('INVALID_GENRE');
      }

      const badYear = addCustomShelf(baseShelves, {
        mediaType: 'series',
        catalogId: 'year',
        genre: '1700',
      });
      expect(badYear.ok).toBe(false);
      if (!badYear.ok) {
        expect(badYear.code).toBe('INVALID_GENRE');
      }

      const ctrlGenre = addCustomShelf(baseShelves, {
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Action\nBad',
      });
      expect(ctrlGenre.ok).toBe(false);
      if (!ctrlGenre.ok) {
        expect(ctrlGenre.code).toBe('INVALID_GENRE');
      }

      const longLabel = addCustomShelf(baseShelves, {
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Horror',
        label: 'x'.repeat(MAX_SHELF_LABEL_LENGTH + 1),
      });
      expect(longLabel.ok).toBe(false);
      if (!longLabel.ok) {
        expect(longLabel.code).toBe('INVALID_LABEL');
      }

      const ctrlLabel = addCustomShelf(baseShelves, {
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Horror',
        label: 'Bad\tLabel',
      });
      expect(ctrlLabel.ok).toBe(false);
      if (!ctrlLabel.ok) {
        expect(ctrlLabel.code).toBe('INVALID_LABEL');
      }

      const fullList: UserCatalogShelf[] = Array.from(
        { length: MAX_USER_CATALOG_SHELVES },
        (_, i) =>
          makeShelf({
            id: `custom-shelf-${i + 1}`,
            mediaType: 'movie',
            catalogId: 'top',
            genre: `Genre-${i + 1}`,
          }),
      );
      const overflow = addCustomShelf(fullList, {
        mediaType: 'series',
        catalogId: 'top',
        genre: 'Anime',
      });
      expect(overflow.ok).toBe(false);
      if (!overflow.ok) {
        expect(overflow.code).toBe('MAX_SHELVES_REACHED');
      }
    });

    it('generates collision-free valid shelf IDs even when base slug already exists or genre is long', () => {
      const existing: UserCatalogShelf[] = [
        makeShelf({ id: 'custom-movie-top-sci-fi', genre: 'Other' }),
        makeShelf({ id: 'custom-movie-top-sci-fi-2', genre: 'Other2' }),
      ];
      const id = generateCustomShelfId(existing, {
        mediaType: 'movie',
        catalogId: 'top',
        genre: 'Sci-Fi',
      });
      expect(id).toBe('custom-movie-top-sci-fi-3');
      expect(/^[a-zA-Z0-9._-]+$/.test(id)).toBe(true);

      const longGenreId = generateCustomShelfId(existing, {
        mediaType: 'series',
        catalogId: 'imdbRating',
        genre: 'Very Long Genre Name '.repeat(6),
      });
      expect(longGenreId.length <= MAX_SHELF_ID_LENGTH).toBe(true);
      expect(/^[a-zA-Z0-9._-]+$/.test(longGenreId)).toBe(true);
    });

    it('removes shelves immutably while enforcing minimum shelf count (1)', () => {
      const afterRemove = removeShelf(baseShelves, 'default-series-top');
      expect(afterRemove.map((s) => s.id)).toEqual(['default-movie-top', 'default-movie-year']);
      expect(baseShelves.length).toBe(3);

      const single = [baseShelves[0]!];
      const blocked = removeShelf(single, 'default-movie-top');
      expect(blocked.map((s) => s.id)).toEqual(['default-movie-top']);
    });

    it('clones, compares, and builds strict backend-compatible preference payloads without extra keys (D03)', () => {
      const cloned = cloneCatalogShelves(baseShelves);
      expect(areShelvesEqual(baseShelves, cloned)).toBe(true);
      cloned[0]!.enabled = false;
      expect(baseShelves[0]!.enabled).toBe(true);
      expect(areShelvesEqual(baseShelves, cloned)).toBe(false);

      const payload = buildCatalogPreferencesPayload([
        makeShelf({
          id: '  custom-1  ',
          mediaType: 'movie',
          catalogId: 'year',
          genre: ' CURRENT ',
          label: '  Fresh Releases  ',
          enabled: true,
        }),
      ]);
      expect(Object.keys(payload)).toEqual(['shelves']);
      expect(payload.shelves).toEqual([
        {
          id: 'custom-1',
          mediaType: 'movie',
          catalogId: 'year',
          genre: 'current',
          label: 'Fresh Releases',
          enabled: true,
        },
      ]);
      expect('hideInJellyfin' in payload).toBe(false);
    });

    it('builds manifest genre and year options dynamically including "current" year sentinel (D05)', () => {
      expect(formatDiscoverCatalogLabel('top')).toBe('Popular');
      expect(formatDiscoverCatalogLabel('imdbRating')).toBe('Featured / Top Rated');
      expect(formatDiscoverCatalogLabel('year')).toBe('New / By Year');

      const genreOptions = buildManifestGenreOptions({
        catalogId: 'top',
        requiresGenre: false,
        genres: ['Action', 'Sci-Fi', 'sci-fi', '  ', 'Bad\nGenre'],
      });
      expect(genreOptions).toEqual([
        { value: '', label: 'All Genres' },
        { value: 'Action', label: 'Action' },
        { value: 'Sci-Fi', label: 'Sci-Fi' },
      ]);

      const yearOptions = buildManifestGenreOptions({
        catalogId: 'year',
        requiresGenre: true,
        genres: ['2026', '2025', '2025', 'invalid', '1700', '2200'],
      });
      expect(yearOptions).toEqual([
        { value: 'current', label: 'Current Year (Dynamic)' },
        { value: '2026', label: '2026' },
        { value: '2025', label: '2025' },
      ]);
    });
  });
});
