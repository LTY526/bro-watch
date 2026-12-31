import { describe, expect, it } from 'bun:test';
import type { CatalogSearchCard, LibraryAvailabilityResult } from './models';
import {
  SEARCH_BATCH_SIZE,
  SearchStateService,
  buildPersonSearchQueryParams,
  buildSearchCacheKey,
  buildSearchQueryParams,
  clampVisibleCount,
  isFromSearchNavigationState,
  parseSearchRouteParams,
} from './search-state.service';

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

function makeAvailability(imdbId: string, inLibrary = true): LibraryAvailabilityResult {
  return {
    imdbId,
    inLibrary,
    movieAvailable: inLibrary,
    episodes: [],
    source: 'jellyfin',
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

describe('SearchStateService & route helpers', () => {
  it('saves and restores query, type, results, availability, and scrollY across Search -> Title -> Back', () => {
    const service = new SearchStateService();
    const duneResults = [
      makeCard({ imdbId: 'tt1160419', title: 'Dune', year: '2021' }),
      makeCard({ imdbId: 'tt15239678', title: 'Dune: Part Two', year: '2024' }),
    ];

    service.saveSearch({
      query: 'Dune',
      type: 'movie',
      person: null,
      results: duneResults,
      hasSearched: true,
      scrollY: 0,
    });
    service.setAvailability('tt15239678', makeAvailability('tt15239678', true));
    service.updateScrollY(640, { query: 'Dune', type: 'movie' });

    const active = service.getActiveState();
    expect(active === null).toBe(false);
    expect(active?.query).toBe('Dune');
    expect(active?.type).toBe('movie');
    expect(active?.person).toBeNull();
    expect(active?.results.map((r) => r.imdbId)).toEqual(['tt1160419', 'tt15239678']);
    expect(active?.scrollY).toBe(640);
    expect(active?.availabilityByImdb['tt15239678']?.inLibrary).toBe(true);
    expect(service.getLastRouteQueryParams()).toEqual({ q: 'Dune', type: 'movie' });

    // Case-insensitive cache lookup returns exact results & scrollY
    const restored = service.getCachedEntry('dune', 'movie');
    expect(restored?.scrollY).toBe(640);
    expect(restored?.results.length).toBe(2);
    expect(restored?.hasSearched).toBe(true);
  });

  it('supports multi-hop navigation: Search -> Title -> Click Person -> Second Title -> Back -> Back', () => {
    const service = new SearchStateService();
    const duneResults = [makeCard({ imdbId: 'tt15239678', title: 'Dune: Part Two' })];
    const denisResults = [
      makeCard({ imdbId: 'tt2543164', title: 'Arrival', year: '2016' }),
      makeCard({ imdbId: 'tt1856101', title: 'Blade Runner 2049', year: '2017' }),
    ];

    // Step 1: Initial search ("Dune", movie) scrolled to 520px -> user clicks Dune
    service.saveSearch({
      query: 'Dune',
      type: 'movie',
      person: null,
      results: duneResults,
      hasSearched: true,
      scrollY: 520,
    });

    // Step 2: On Dune Title Detail, user clicks "Denis Villeneuve"
    service.preparePersonSearch('Denis Villeneuve');
    service.saveSearch({
      query: 'Denis Villeneuve',
      type: 'all',
      person: 'Denis Villeneuve',
      results: denisResults,
      hasSearched: true,
      scrollY: 0,
    });

    // Step 3: User scrolls Denis Villeneuve's filmography to 310px -> clicks Arrival
    service.updateScrollY(310, { query: 'Denis Villeneuve', type: 'all' });

    // Step 4: Back from Arrival -> restores Denis Villeneuve at scrollY 310
    const firstBack = service.getCachedEntry('Denis Villeneuve', 'all');
    expect(firstBack === null).toBe(false);
    expect(firstBack?.person).toBe('Denis Villeneuve');
    expect(firstBack?.scrollY).toBe(310);
    expect(firstBack?.results.map((r) => r.imdbId)).toEqual(['tt2543164', 'tt1856101']);

    // Step 5: Back again to Dune -> Back to original Dune search -> restores Dune at scrollY 520
    const secondBack = service.getCachedEntry('Dune', 'movie');
    expect(secondBack === null).toBe(false);
    expect(secondBack?.person).toBeNull();
    expect(secondBack?.scrollY).toBe(520);
    expect(secondBack?.results.map((r) => r.imdbId)).toEqual(['tt15239678']);

    // Re-clicking Denis Villeneuve later from another title resets scrollY to 0 without dropping cached results
    service.preparePersonSearch('Denis Villeneuve');
    const freshPersonClick = service.getCachedEntry('Denis Villeneuve', 'all');
    expect(freshPersonClick?.scrollY).toBe(0);
    expect(freshPersonClick?.results.length).toBe(2);
  });

  it('evicts least-recently-used entries when cache limit is exceeded', () => {
    const service = new SearchStateService();
    service.setMaxCacheEntries(2);

    service.saveSearch({
      query: 'First',
      type: 'all',
      person: null,
      results: [makeCard({ imdbId: 'tt0000001', title: 'First' })],
      hasSearched: true,
    });
    service.saveSearch({
      query: 'Second',
      type: 'all',
      person: null,
      results: [makeCard({ imdbId: 'tt0000002', title: 'Second' })],
      hasSearched: true,
    });

    // Touch "First" so "Second" becomes the LRU entry
    expect(service.getCachedEntry('First', 'all') === null).toBe(false);

    service.saveSearch({
      query: 'Third',
      type: 'all',
      person: null,
      results: [makeCard({ imdbId: 'tt0000003', title: 'Third' })],
      hasSearched: true,
    });

    expect(service.getCachedEntry('Second', 'all')).toBeNull();
    expect(service.getCachedEntry('First', 'all') === null).toBe(false);
    expect(service.getCachedEntry('Third', 'all') === null).toBe(false);
  });

  it('resets state cleanly on clearActiveState() and full clear()', () => {
    const service = new SearchStateService();
    service.saveSearch({
      query: 'Severance',
      type: 'series',
      person: null,
      results: [makeCard({ imdbId: 'tt11280740', mediaType: 'series', title: 'Severance' })],
      hasSearched: true,
      scrollY: 400,
    });
    service.setAvailability('tt11280740', makeAvailability('tt11280740', true));

    // clearActiveState removes active restoration for bare /search while keeping LRU history intact
    service.clearActiveState();
    expect(service.getActiveState()).toBeNull();
    expect(service.getLastRouteQueryParams()).toBeNull();
    expect(service.getCachedEntry('Severance', 'series') === null).toBe(false);

    // Full clear wipes active state, LRU cache, and availability cache completely
    service.clear();
    expect(service.getActiveState()).toBeNull();
    expect(service.getCachedEntry('Severance', 'series')).toBeNull();
    expect(service.getAvailability('tt11280740')).toBe(undefined);
    expect(service.getAvailabilityRecord()).toEqual({});
  });

  it('builds person chip navigation query params and parses search route params cleanly', () => {
    expect(buildPersonSearchQueryParams('  Denis Villeneuve  ')).toEqual({
      q: 'Denis Villeneuve',
      type: 'all',
      person: 'Denis Villeneuve',
    });

    expect(buildSearchCacheKey('movie', '  Dune ')).toBe('movie::dune');

    expect(
      buildSearchQueryParams({
        query: 'Denis Villeneuve',
        type: 'movie',
        person: 'Denis Villeneuve',
      }),
    ).toEqual({
      q: 'Denis Villeneuve',
      type: 'movie',
      person: 'Denis Villeneuve',
    });

    expect(buildSearchQueryParams({ query: '   ', type: 'movie', person: 'Someone' })).toEqual({
      q: null,
      type: null,
      person: null,
    });

    // Parses full person query params
    expect(
      parseSearchRouteParams(
        makeParamMap({ q: 'Denis Villeneuve', type: 'series', person: 'Denis Villeneuve' }),
      ),
    ).toEqual({
      query: 'Denis Villeneuve',
      type: 'series',
      person: 'Denis Villeneuve',
      hasExplicitParams: true,
    });

    // Falls back to person when q is omitted, normalizes invalid type to 'all'
    expect(parseSearchRouteParams(makeParamMap({ person: 'Zendaya', type: 'invalid' }))).toEqual({
      query: 'Zendaya',
      type: 'all',
      person: 'Zendaya',
      hasExplicitParams: true,
    });

    // Bare /search route has hasExplicitParams = false
    expect(parseSearchRouteParams(makeParamMap({}))).toEqual({
      query: '',
      type: 'all',
      person: null,
      hasExplicitParams: false,
    });

    // Navigation state guard for Back to Search
    expect(isFromSearchNavigationState({ fromSearch: true })).toBe(true);
    expect(isFromSearchNavigationState({ fromSearch: false })).toBe(false);
    expect(isFromSearchNavigationState(null)).toBe(false);
    expect(isFromSearchNavigationState(undefined)).toBe(false);
  });

  it('persists and restores infinite-scroll visibleCount alongside scrollY across Back navigation', () => {
    const service = new SearchStateService();
    const manyResults = Array.from({ length: 65 }, (_, idx) =>
      makeCard({
        imdbId: `tt1000${String(idx + 1).padStart(3, '0')}`,
        title: `Title ${idx + 1}`,
      }),
    );

    // Initial search defaults visibleCount to SEARCH_BATCH_SIZE (20)
    service.saveSearch({
      query: 'Star',
      type: 'all',
      person: null,
      results: manyResults,
      hasSearched: true,
      scrollY: 0,
    });
    expect(service.getActiveState()?.visibleCount).toBe(SEARCH_BATCH_SIZE);

    // User scrolls down through batch 2 and batch 3 -> 60 revealed cards at scrollY 2480
    service.updateVisibleCount(40, { query: 'Star', type: 'all' });
    service.updateVisibleCount(60, { query: 'Star', type: 'all' });
    service.updateScrollY(2480, { query: 'Star', type: 'all' });

    // Clicking a card and hitting Back restores exact visibleCount (60) and scrollY (2480)
    const restored = service.getCachedEntry('star', 'all');
    expect(restored?.visibleCount).toBe(60);
    expect(restored?.scrollY).toBe(2480);
    expect(service.getActiveState()?.visibleCount).toBe(60);

    // Clamps visibleCount beyond total results to results.length
    service.updateVisibleCount(200, { query: 'Star', type: 'all' });
    expect(service.getActiveState()?.visibleCount).toBe(65);

    // preparePersonSearch resets both scrollY and visibleCount to batch 1 (20)
    service.saveSearch({
      query: 'Christopher Nolan',
      type: 'all',
      person: 'Christopher Nolan',
      results: manyResults,
      hasSearched: true,
      visibleCount: 40,
      scrollY: 1200,
    });
    service.preparePersonSearch('Christopher Nolan');
    const personReset = service.getCachedEntry('Christopher Nolan', 'all');
    expect(personReset?.scrollY).toBe(0);
    expect(personReset?.visibleCount).toBe(SEARCH_BATCH_SIZE);

    // Direct clampVisibleCount edge cases
    expect(clampVisibleCount(undefined, 0)).toBe(0);
    expect(clampVisibleCount(undefined, 12)).toBe(12);
    expect(clampVisibleCount(undefined, 50)).toBe(SEARCH_BATCH_SIZE);
    expect(clampVisibleCount(40, 50)).toBe(40);
    expect(clampVisibleCount(80, 50)).toBe(50);
  });

  it('caches discover preferences, browse pages, scrollY, and clears them on logout clear()', () => {
    const service = new SearchStateService();
    service.setDiscoverPreferences({
      shelves: [
        {
          id: 'default-movie-top',
          mediaType: 'movie',
          catalogId: 'top',
          genre: null,
          label: null,
          enabled: true,
        },
      ],
      isDefault: true,
      updatedAt: null,
    });

    const prefs = service.getDiscoverPreferences();
    expect(prefs?.shelves.length).toBe(1);
    expect(prefs?.shelves[0]?.id).toBe('default-movie-top');

    const now = 1_700_000_000_000;
    service.setDiscoverBrowseCache('movie::top::', {
      items: [makeCard({ imdbId: 'tt0000101', title: 'Popular One' })],
      nextSkip: 49,
      hasMore: true,
      resolvedGenre: null,
      scrollY: 0,
      fetchedAt: now,
    });
    service.updateDiscoverBrowseScrollY('movie::top::', 740);
    service.setDiscoverScrollY(420);
    service.setDiscoverTypeFilter('movie');

    const cached = service.getDiscoverBrowseCache('movie::top::', now + 5_000);
    expect(cached?.items.length).toBe(1);
    expect(cached?.nextSkip).toBe(49);
    expect(cached?.hasMore).toBe(true);
    expect(cached?.scrollY).toBe(740);
    expect(service.getDiscoverScrollY()).toBe(420);
    expect(service.getDiscoverTypeFilter()).toBe('movie');

    // Expired entry returns null
    expect(service.getDiscoverBrowseCache('movie::top::', now + 15 * 60 * 1000)).toBeNull();

    // Full clear (logout) wipes discover cache and state cleanly
    service.setDiscoverBrowseCache('movie::top::', {
      items: [makeCard({ imdbId: 'tt0000102', title: 'Popular Two' })],
      nextSkip: 49,
      hasMore: true,
      resolvedGenre: null,
      scrollY: 120,
      fetchedAt: now,
    });
    service.clear();
    expect(service.getDiscoverPreferences()).toBeNull();
    expect(service.getDiscoverBrowseCache('movie::top::', now + 1_000)).toBeNull();
    expect(service.getDiscoverScrollY()).toBe(0);
    expect(service.getDiscoverTypeFilter()).toBe('all');
  });
});
