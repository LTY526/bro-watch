import type {
  CatalogSearchCard,
  CatalogSearchType,
  UserCatalogShelf,
} from '../../core/models';
import type { ParamMapLike } from '../../core/search-state.service';

export const DISCOVER_SHELF_PREVIEW_LIMIT = 15;

export type DiscoverShelfLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export type DiscoverViewState =
  | 'loading'
  | 'fallback-empty'
  | 'no-enabled-shelves'
  | 'no-matching-filter'
  | 'shelves';

export interface DiscoverViewStateInput {
  preferencesLoading: boolean;
  preferencesFailed: boolean;
  enabledShelves: readonly UserCatalogShelf[];
  filteredShelves: readonly UserCatalogShelf[];
  shelfStatuses: ReadonlyMap<string, DiscoverShelfLoadStatus>;
}

const FOUR_DIGIT_YEAR_PATTERN = /^\d{4}$/;

export function resolveShelfTitle(
  shelf: Pick<UserCatalogShelf, 'mediaType' | 'catalogId' | 'genre' | 'label'>,
  resolvedYear?: string | null,
): string {
  const customLabel = shelf.label?.trim();
  if (customLabel) {
    return customLabel;
  }

  const mediaNoun = shelf.mediaType === 'movie' ? 'Movies' : 'TV Series';
  const genre = shelf.genre?.trim() || null;

  if (shelf.catalogId === 'year') {
    if (!genre || genre.toLowerCase() === 'current') {
      const normalizedResolvedYear = resolvedYear?.trim() || null;
      if (normalizedResolvedYear && FOUR_DIGIT_YEAR_PATTERN.test(normalizedResolvedYear)) {
        return `New ${mediaNoun} (${normalizedResolvedYear})`;
      }
      return `New ${mediaNoun}`;
    }
    return `${mediaNoun} (${genre})`;
  }

  if (shelf.catalogId === 'imdbRating') {
    return genre ? `Top Rated ${genre} ${mediaNoun}` : `Top Rated ${mediaNoun}`;
  }

  return genre ? `${genre} ${mediaNoun}` : `Popular ${mediaNoun}`;
}

export function getEnabledShelves(
  shelves: readonly UserCatalogShelf[],
): UserCatalogShelf[] {
  return shelves.filter((shelf) => shelf.enabled);
}

export function filterShelvesByMediaType(
  shelves: readonly UserCatalogShelf[],
  typeFilter: CatalogSearchType,
): UserCatalogShelf[] {
  if (typeFilter === 'all') {
    return [...shelves];
  }
  return shelves.filter((shelf) => shelf.mediaType === typeFilter);
}

export function buildDiscoverShelfQueryKey(
  shelf: Pick<UserCatalogShelf, 'mediaType' | 'catalogId' | 'genre'>,
): string {
  const normalizedGenre = shelf.genre?.trim().toLowerCase() ?? '';
  return `${shelf.mediaType}::${shelf.catalogId}::${normalizedGenre}`;
}

export function buildDiscoverBrowseParams(
  shelf: Pick<UserCatalogShelf, 'mediaType' | 'catalogId' | 'genre'>,
  skip = 0,
): Record<string, string | number> {
  const params: Record<string, string | number> = {
    type: shelf.mediaType,
    catalogId: shelf.catalogId,
  };
  const trimmedGenre = shelf.genre?.trim();
  if (trimmedGenre) {
    params['genre'] = trimmedGenre;
  }
  if (Number.isInteger(skip) && skip > 0) {
    params['skip'] = skip;
  }
  return params;
}

export function sliceShelfPreview(
  items: readonly CatalogSearchCard[],
  limit = DISCOVER_SHELF_PREVIEW_LIMIT,
): CatalogSearchCard[] {
  const safeLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : DISCOVER_SHELF_PREVIEW_LIMIT));
  return items.slice(0, safeLimit);
}

export function mergeDiscoverPageItems(
  existing: readonly CatalogSearchCard[],
  incoming: readonly CatalogSearchCard[],
): { items: CatalogSearchCard[]; addedCount: number } {
  const seen = new Set<string>();
  const merged: CatalogSearchCard[] = [];

  for (const item of existing) {
    if (seen.has(item.imdbId)) continue;
    seen.add(item.imdbId);
    merged.push(item);
  }

  let addedCount = 0;
  for (const item of incoming) {
    if (seen.has(item.imdbId)) continue;
    seen.add(item.imdbId);
    merged.push(item);
    addedCount += 1;
  }

  return { items: merged, addedCount };
}

export function resolveDiscoverViewState(
  input: DiscoverViewStateInput,
): DiscoverViewState {
  if (input.preferencesLoading) {
    return 'loading';
  }
  if (input.preferencesFailed) {
    return 'fallback-empty';
  }
  if (input.enabledShelves.length === 0) {
    return 'no-enabled-shelves';
  }

  const allEnabledFailed = input.enabledShelves.every(
    (shelf) => input.shelfStatuses.get(shelf.id) === 'error',
  );
  if (allEnabledFailed) {
    return 'fallback-empty';
  }

  if (input.filteredShelves.length === 0) {
    return 'no-matching-filter';
  }

  return 'shelves';
}

export function parseDiscoverRouteShelfId(params: ParamMapLike): string | null {
  const raw = (params.get('discover') ?? '').trim();
  return raw.length > 0 ? raw : null;
}

export function collectUniqueImdbIds(cards: readonly CatalogSearchCard[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const card of cards) {
    if (!card.imdbId || seen.has(card.imdbId)) continue;
    seen.add(card.imdbId);
    ids.push(card.imdbId);
  }
  return ids;
}
