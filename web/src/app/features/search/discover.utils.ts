import type {
  CatalogMediaType,
  CatalogSearchCard,
  CatalogSearchType,
  DiscoverCatalogDefinition,
  DiscoverCatalogId,
  UpdateCatalogPreferencesPayload,
  UserCatalogShelf,
} from '../../core/models';
import type { ParamMapLike } from '../../core/search-state.service';

export const DISCOVER_SHELF_PREVIEW_LIMIT = 15;
export const MIN_USER_CATALOG_SHELVES = 1;
export const MAX_USER_CATALOG_SHELVES = 12;
export const MAX_SHELF_ID_LENGTH = 64;
export const MAX_SHELF_LABEL_LENGTH = 80;
export const MAX_DISCOVER_GENRE_LENGTH = 100;
export const MIN_CATALOG_YEAR = 1880;
export const MAX_CATALOG_YEAR = 2100;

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
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export interface AddCustomShelfInput {
  mediaType: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  genre?: string | null;
  label?: string | null;
  enabled?: boolean;
}

export type AddCustomShelfErrorCode =
  | 'MAX_SHELVES_REACHED'
  | 'DUPLICATE_SHELF'
  | 'INVALID_GENRE'
  | 'INVALID_LABEL';

export type AddCustomShelfResult =
  | { ok: true; shelves: UserCatalogShelf[]; added: UserCatalogShelf }
  | { ok: false; code: AddCustomShelfErrorCode; error: string; shelves: UserCatalogShelf[] };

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

export function isDefaultShelfId(id: string): boolean {
  return id.trim().startsWith('default-');
}

export function cloneCatalogShelves(shelves: readonly UserCatalogShelf[]): UserCatalogShelf[] {
  return shelves.map((shelf) => ({
    id: shelf.id,
    mediaType: shelf.mediaType,
    catalogId: shelf.catalogId,
    genre: shelf.genre,
    label: shelf.label,
    enabled: shelf.enabled,
  }));
}

export function areShelvesEqual(
  a: readonly UserCatalogShelf[],
  b: readonly UserCatalogShelf[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.mediaType !== right.mediaType ||
      left.catalogId !== right.catalogId ||
      (left.genre ?? null) !== (right.genre ?? null) ||
      (left.label ?? null) !== (right.label ?? null) ||
      left.enabled !== right.enabled
    ) {
      return false;
    }
  }
  return true;
}

export function reorderShelf(
  shelves: readonly UserCatalogShelf[],
  fromIndex: number,
  toIndex: number,
): UserCatalogShelf[] {
  const next = cloneCatalogShelves(shelves);
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= next.length ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next;
  }

  const [moved] = next.splice(fromIndex, 1);
  if (moved) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

export function toggleShelfEnabled(
  shelves: readonly UserCatalogShelf[],
  id: string,
  enabled?: boolean,
): UserCatalogShelf[] {
  return shelves.map((shelf) => {
    if (shelf.id !== id) {
      return { ...shelf };
    }
    return {
      ...shelf,
      enabled: enabled !== undefined ? Boolean(enabled) : !shelf.enabled,
    };
  });
}

export function hasDuplicateShelf(
  shelves: readonly UserCatalogShelf[],
  candidate: Pick<UserCatalogShelf, 'mediaType' | 'catalogId' | 'genre'>,
): boolean {
  const candidateKey = buildDiscoverShelfQueryKey(candidate);
  return shelves.some((shelf) => buildDiscoverShelfQueryKey(shelf) === candidateKey);
}

export function isValidCatalogYear(value: string): boolean {
  if (!FOUR_DIGIT_YEAR_PATTERN.test(value)) return false;
  const numericYear = Number(value);
  return numericYear >= MIN_CATALOG_YEAR && numericYear <= MAX_CATALOG_YEAR;
}

export function generateCustomShelfId(
  existingShelves: readonly UserCatalogShelf[],
  input: Pick<UserCatalogShelf, 'mediaType' | 'catalogId' | 'genre'>,
): string {
  const existingIds = new Set(existingShelves.map((shelf) => shelf.id.trim()));
  const rawGenre = input.genre?.trim() ?? '';
  const genreSlug = rawGenre
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const rawBase = genreSlug
    ? `custom-${input.mediaType}-${input.catalogId}-${genreSlug}`
    : `custom-${input.mediaType}-${input.catalogId}`;

  const base = rawBase.slice(0, MAX_SHELF_ID_LENGTH).replace(/-+$/g, '') || 'custom-shelf';
  if (!existingIds.has(base)) {
    return base;
  }

  let suffix = 2;
  while (suffix < 10_000) {
    const suffixText = `-${suffix}`;
    const trimmedBase =
      base.slice(0, MAX_SHELF_ID_LENGTH - suffixText.length).replace(/-+$/g, '') || 'custom';
    const candidate = `${trimmedBase}${suffixText}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
    suffix += 1;
  }

  return `custom-${Date.now().toString(36)}`;
}

export function addCustomShelf(
  shelves: readonly UserCatalogShelf[],
  input: AddCustomShelfInput,
  maxShelves = MAX_USER_CATALOG_SHELVES,
): AddCustomShelfResult {
  const safeMax = Math.max(MIN_USER_CATALOG_SHELVES, Math.floor(maxShelves));
  if (shelves.length >= safeMax) {
    return {
      ok: false,
      code: 'MAX_SHELVES_REACHED',
      error: `You can configure at most ${safeMax} shelves.`,
      shelves: cloneCatalogShelves(shelves),
    };
  }

  const rawGenre = input.genre ?? null;
  if (rawGenre !== null && CONTROL_CHAR_PATTERN.test(rawGenre)) {
    return {
      ok: false,
      code: 'INVALID_GENRE',
      error: 'Genre contains invalid control characters.',
      shelves: cloneCatalogShelves(shelves),
    };
  }

  const trimmedGenre = rawGenre?.trim() ?? '';
  let normalizedGenre: string | null = trimmedGenre.length > 0 ? trimmedGenre : null;

  if (normalizedGenre !== null && normalizedGenre.length > MAX_DISCOVER_GENRE_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_GENRE',
      error: `Genre must be at most ${MAX_DISCOVER_GENRE_LENGTH} characters.`,
      shelves: cloneCatalogShelves(shelves),
    };
  }

  if (input.catalogId === 'year') {
    if (normalizedGenre === null) {
      return {
        ok: false,
        code: 'INVALID_GENRE',
        error: `Year catalog requires a 4-digit year (${MIN_CATALOG_YEAR}-${MAX_CATALOG_YEAR}) or "current".`,
        shelves: cloneCatalogShelves(shelves),
      };
    }

    if (normalizedGenre.toLowerCase() === 'current') {
      normalizedGenre = 'current';
    } else if (!isValidCatalogYear(normalizedGenre)) {
      return {
        ok: false,
        code: 'INVALID_GENRE',
        error: `Year catalog requires a 4-digit year (${MIN_CATALOG_YEAR}-${MAX_CATALOG_YEAR}) or "current".`,
        shelves: cloneCatalogShelves(shelves),
      };
    }
  }

  const rawLabel = input.label ?? null;
  if (rawLabel !== null && CONTROL_CHAR_PATTERN.test(rawLabel)) {
    return {
      ok: false,
      code: 'INVALID_LABEL',
      error: 'Custom label contains invalid control characters.',
      shelves: cloneCatalogShelves(shelves),
    };
  }

  const trimmedLabel = rawLabel?.trim() ?? '';
  const normalizedLabel = trimmedLabel.length > 0 ? trimmedLabel : null;
  if (normalizedLabel !== null && normalizedLabel.length > MAX_SHELF_LABEL_LENGTH) {
    return {
      ok: false,
      code: 'INVALID_LABEL',
      error: `Custom label must be at most ${MAX_SHELF_LABEL_LENGTH} characters.`,
      shelves: cloneCatalogShelves(shelves),
    };
  }

  if (
    hasDuplicateShelf(shelves, {
      mediaType: input.mediaType,
      catalogId: input.catalogId,
      genre: normalizedGenre,
    })
  ) {
    return {
      ok: false,
      code: 'DUPLICATE_SHELF',
      error: 'This catalog shelf is already in your list.',
      shelves: cloneCatalogShelves(shelves),
    };
  }

  const added: UserCatalogShelf = {
    id: generateCustomShelfId(shelves, {
      mediaType: input.mediaType,
      catalogId: input.catalogId,
      genre: normalizedGenre,
    }),
    mediaType: input.mediaType,
    catalogId: input.catalogId,
    genre: normalizedGenre,
    label: normalizedLabel,
    enabled: input.enabled ?? true,
  };

  return {
    ok: true,
    shelves: [...cloneCatalogShelves(shelves), added],
    added,
  };
}

export function removeShelf(
  shelves: readonly UserCatalogShelf[],
  id: string,
  minShelves = MIN_USER_CATALOG_SHELVES,
): UserCatalogShelf[] {
  const safeMin = Math.max(0, Math.floor(minShelves));
  const exists = shelves.some((shelf) => shelf.id === id);
  if (!exists || shelves.length <= safeMin) {
    return cloneCatalogShelves(shelves);
  }
  return cloneCatalogShelves(shelves.filter((shelf) => shelf.id !== id));
}

export interface ManifestGenreOption {
  value: string;
  label: string;
}

export function formatDiscoverCatalogLabel(catalogId: DiscoverCatalogId): string {
  switch (catalogId) {
    case 'top':
      return 'Popular';
    case 'imdbRating':
      return 'Featured / Top Rated';
    case 'year':
      return 'New / By Year';
  }
}

export function buildManifestGenreOptions(
  catalog: Pick<DiscoverCatalogDefinition, 'catalogId' | 'requiresGenre' | 'genres'>,
): ManifestGenreOption[] {
  const seen = new Set<string>();
  const options: ManifestGenreOption[] = [];

  if (catalog.catalogId === 'year' || catalog.requiresGenre) {
    options.push({ value: 'current', label: 'Current Year (Dynamic)' });
    seen.add('current');

    for (const raw of catalog.genres) {
      const trimmed = raw.trim();
      if (!trimmed || !isValidCatalogYear(trimmed)) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      options.push({ value: trimmed, label: trimmed });
    }
    return options;
  }

  options.push({ value: '', label: 'All Genres' });
  seen.add('');

  for (const raw of catalog.genres) {
    if (CONTROL_CHAR_PATTERN.test(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_DISCOVER_GENRE_LENGTH) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ value: trimmed, label: trimmed });
  }

  return options;
}

export function buildCatalogPreferencesPayload(
  shelves: readonly UserCatalogShelf[],
): UpdateCatalogPreferencesPayload {
  return {
    shelves: shelves.map((shelf) => {
      const trimmedGenre = shelf.genre?.trim() ?? '';
      const normalizedGenre =
        trimmedGenre.length === 0
          ? null
          : shelf.catalogId === 'year' && trimmedGenre.toLowerCase() === 'current'
            ? 'current'
            : trimmedGenre;
      const trimmedLabel = shelf.label?.trim() ?? '';

      return {
        id: shelf.id.trim(),
        mediaType: shelf.mediaType,
        catalogId: shelf.catalogId,
        genre: normalizedGenre,
        label: trimmedLabel.length > 0 ? trimmedLabel : null,
        enabled: Boolean(shelf.enabled),
      };
    }),
  };
}
