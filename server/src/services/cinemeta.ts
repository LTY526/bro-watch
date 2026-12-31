import { sanitizeErrorMessage } from '../security/redact';

export const DEFAULT_CINEMETA_BASE_URL = 'https://v3-cinemeta.strem.io';
export const DEFAULT_CINEMETA_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_CINEMETA_MANIFEST_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_CINEMETA_BROWSE_CACHE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_CINEMETA_MAX_CACHE_ENTRIES = 256;
export const DEFAULT_CINEMETA_TIMEOUT_MS = 10_000;
export const DEFAULT_CINEMETA_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_DISCOVER_SKIP = 5000;
export const MAX_DISCOVER_GENRE_LENGTH = 100;
const MAX_CINEMETA_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export const IMDB_ID_PATTERN = /^tt\d+$/;

export type CatalogMediaType = 'movie' | 'series';
export type CatalogSearchType = 'all' | CatalogMediaType;
export type DiscoverCatalogId = 'top' | 'imdbRating' | 'year';

export const DISCOVER_CATALOG_IDS: readonly DiscoverCatalogId[] = ['top', 'imdbRating', 'year'];

export type CatalogErrorCode =
  | 'INVALID_QUERY'
  | 'INVALID_MEDIA_TYPE'
  | 'INVALID_CATALOG_ID'
  | 'INVALID_GENRE'
  | 'INVALID_SKIP'
  | 'UNSUPPORTED_ID'
  | 'NOT_FOUND'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_ERROR';

export class CatalogError extends Error {
  readonly status: 400 | 404 | 502;
  readonly code: CatalogErrorCode;

  constructor(status: 400 | 404 | 502, code: CatalogErrorCode, message: string) {
    super(message);
    this.name = 'CatalogError';
    this.status = status;
    this.code = code;
  }
}

export interface CatalogSearchCard {
  imdbId: string;
  mediaType: CatalogMediaType;
  title: string;
  year: string | null;
  posterUrl: string | null;
  overview?: string;
}

export interface DiscoverCatalogDefinition {
  mediaType: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  name: string;
  requiresGenre: boolean;
  genres: string[];
  supportsSkip: boolean;
}

export interface DiscoverManifestResult {
  catalogs: DiscoverCatalogDefinition[];
}

export interface DiscoverBrowseOptions {
  type: string;
  catalogId: string;
  genre?: string | null;
  skip?: number;
}

export interface DiscoverBrowseResult {
  type: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  genre: string | null;
  skip: number;
  items: CatalogSearchCard[];
  hasMore: boolean;
}

export interface CatalogEpisodeDTO {
  stremioId: string;
  season: number;
  episode: number;
  title: string;
  overview: string | null;
  thumbnailUrl: string | null;
  released: string | null;
  isUnreleased: boolean;
}

export interface CatalogSeasonDTO {
  season: number;
  label: string;
  isSpecials: boolean;
  episodeCount: number;
  episodes: CatalogEpisodeDTO[];
}

export interface CatalogMetaDTO {
  imdbId: string;
  mediaType: CatalogMediaType;
  title: string;
  year: string | null;
  posterUrl: string | null;
  backgroundUrl: string | null;
  overview: string | null;
  genres: string[];
  imdbRating: string | null;
  runtime: string | null;
  status: string | null;
  country: string | null;
  awards: string | null;
  cast: string[];
  directors: string[];
  writers: string[];
  seasons?: CatalogSeasonDTO[];
  warnings?: string[];
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CinemetaServiceOptions {
  baseUrl?: string;
  fetchFn?: FetchLike;
  cacheTtlMs?: number;
  manifestCacheTtlMs?: number;
  browseCacheTtlMs?: number;
  maxCacheEntries?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  now?: () => number;
}

interface RawCinemetaManifestExtra {
  name?: unknown;
  options?: unknown;
  isRequired?: unknown;
}

interface RawCinemetaManifestCatalog {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  genres?: unknown;
  extra?: unknown;
  extraSupported?: unknown;
  extraRequired?: unknown;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface RawCinemetaLink {
  name?: unknown;
  category?: unknown;
  url?: unknown;
}

interface RawCinemetaMetaItem {
  id?: unknown;
  imdb_id?: unknown;
  type?: unknown;
  name?: unknown;
  title?: unknown;
  releaseInfo?: unknown;
  year?: unknown;
  poster?: unknown;
  background?: unknown;
  description?: unknown;
  genres?: unknown;
  imdbRating?: unknown;
  runtime?: unknown;
  status?: unknown;
  country?: unknown;
  awards?: unknown;
  cast?: unknown;
  director?: unknown;
  directors?: unknown;
  writer?: unknown;
  writers?: unknown;
  links?: unknown;
  videos?: unknown;
}

interface RawCinemetaVideo {
  id?: unknown;
  season?: unknown;
  episode?: unknown;
  number?: unknown;
  title?: unknown;
  name?: unknown;
  overview?: unknown;
  description?: unknown;
  thumbnail?: unknown;
  released?: unknown;
  firstAired?: unknown;
}

export function isValidImdbId(id: string): boolean {
  return IMDB_ID_PATTERN.test(id);
}

export function isValidCatalogMediaType(value: string): value is CatalogMediaType {
  return value === 'movie' || value === 'series';
}

export function isValidCatalogSearchType(value: string): value is CatalogSearchType {
  return value === 'all' || value === 'movie' || value === 'series';
}

export function isValidDiscoverCatalogId(value: string): value is DiscoverCatalogId {
  return value === 'top' || value === 'imdbRating' || value === 'year';
}

function defaultDiscoverCatalogName(catalogId: DiscoverCatalogId): string {
  switch (catalogId) {
    case 'top':
      return 'Popular';
    case 'imdbRating':
      return 'Featured';
    case 'year':
      return 'New';
  }
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeDisplayText(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function extractYear(releaseInfo: unknown, yearField: unknown): string | null {
  for (const candidate of [releaseInfo, yearField]) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      candidate >= 1880 &&
      candidate <= 2100
    ) {
      return String(candidate);
    }
    if (typeof candidate === 'string') {
      const match = candidate.match(/\b((?:19|20)\d{2})\b/);
      if (match?.[1]) {
        return match[1];
      }
    }
  }
  return null;
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function extractImdbId(item: RawCinemetaMetaItem): string | null {
  const candidates = [item.id, item.imdb_id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (IMDB_ID_PATTERN.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

const CAST_LINK_CATEGORIES = new Set(['cast', 'actor', 'actors']);
const DIRECTOR_LINK_CATEGORIES = new Set(['director', 'directors']);
const WRITER_LINK_CATEGORIES = new Set(['writer', 'writers']);

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDisplayText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function normalizeRating(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10) {
    return String(value);
  }
  return normalizeDisplayText(value);
}

function normalizeCountry(value: unknown): string | null {
  if (typeof value === 'string') {
    return normalizeDisplayText(value);
  }
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const item of value) {
      const normalized = normalizeDisplayText(item);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(normalized);
    }
    return parts.length > 0 ? parts.join(', ') : null;
  }
  return null;
}

function extractCreditsList(
  directSources: readonly unknown[],
  rawLinks: unknown,
  linkCategories: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushName = (rawName: unknown): void => {
    const normalized = normalizeDisplayText(rawName);
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(normalized);
  };

  for (const source of directSources) {
    if (typeof source === 'string') {
      for (const part of source.split(',')) {
        pushName(part);
      }
    } else if (Array.isArray(source)) {
      for (const item of source) {
        if (typeof item === 'string') {
          pushName(item);
        }
      }
    }
  }

  if (Array.isArray(rawLinks)) {
    for (const entry of rawLinks) {
      if (!entry || typeof entry !== 'object') continue;
      const link = entry as RawCinemetaLink;
      const category = normalizeDisplayText(link.category)?.toLowerCase();
      if (!category || !linkCategories.has(category)) continue;
      pushName(link.name);
    }
  }

  return result;
}

function normalizeReleasedDate(
  rawReleased: unknown,
  rawFirstAired: unknown,
): {
  released: string | null;
  releasedMs: number | null;
} {
  for (const candidate of [rawReleased, rawFirstAired]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return {
        released: new Date(parsedMs).toISOString(),
        releasedMs: parsedMs,
      };
    }
  }
  return { released: null, releasedMs: null };
}

async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation error
      }
      throw new CatalogError(
        502,
        'UPSTREAM_ERROR',
        'Catalog upstream response exceeded size limit',
      );
    }
  }

  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new CatalogError(
        502,
        'UPSTREAM_ERROR',
        'Catalog upstream response exceeded size limit',
      );
    }
    return new TextDecoder().decode(buf);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation error
        }
        throw new CatalogError(
          502,
          'UPSTREAM_ERROR',
          'Catalog upstream response exceeded size limit',
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export class CinemetaService {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly cacheTtlMs: number;
  private readonly manifestCacheTtlMs: number;
  private readonly browseCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  private manifestCache: CacheEntry<DiscoverManifestResult> | null = null;

  constructor(options: CinemetaServiceOptions = {}) {
    const rawBase = (options.baseUrl ?? DEFAULT_CINEMETA_BASE_URL).trim();
    const parsedBase = new URL(rawBase);
    if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
      throw new Error('Cinemeta baseUrl must use http:// or https://');
    }
    this.baseUrl = `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CINEMETA_CACHE_TTL_MS;
    this.manifestCacheTtlMs = options.manifestCacheTtlMs ?? DEFAULT_CINEMETA_MANIFEST_CACHE_TTL_MS;
    this.browseCacheTtlMs = options.browseCacheTtlMs ?? DEFAULT_CINEMETA_BROWSE_CACHE_TTL_MS;
    this.maxCacheEntries = Math.max(
      1,
      options.maxCacheEntries ?? DEFAULT_CINEMETA_MAX_CACHE_ENTRIES,
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CINEMETA_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_CINEMETA_MAX_RESPONSE_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  clearCache(): void {
    this.cache.clear();
    this.manifestCache = null;
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value as T;
  }

  private setCached<T>(key: string, value: T, ttlMs: number = this.cacheTtlMs): void {
    if (ttlMs <= 0) return;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    while (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, {
      value,
      expiresAt: this.now() + ttlMs,
    });
  }

  private async fetchJson(
    url: string,
    options?: { treat404AsNotFound?: boolean },
  ): Promise<unknown> {
    const treat404AsNotFound = options?.treat404AsNotFound ?? true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      let currentUrl = url;
      let response: Response | null = null;

      for (let hop = 0; hop <= MAX_CINEMETA_REDIRECTS; hop += 1) {
        const res = await this.fetchFn(currentUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'follow',
          signal: controller.signal,
        });

        if (REDIRECT_STATUS_CODES.has(res.status)) {
          const location = res.headers.get('location')?.trim();
          try {
            await res.body?.cancel();
          } catch {
            // Ignore cancellation error
          }
          if (!location) {
            throw new CatalogError(
              502,
              'UPSTREAM_ERROR',
              'Catalog upstream returned a redirect without a Location header',
            );
          }
          if (hop === MAX_CINEMETA_REDIRECTS) {
            throw new CatalogError(
              502,
              'UPSTREAM_ERROR',
              'Catalog upstream exceeded maximum redirects',
            );
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new CatalogError(
              502,
              'UPSTREAM_ERROR',
              'Catalog upstream returned an invalid redirect target',
            );
          }
          if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
            throw new CatalogError(
              502,
              'UPSTREAM_ERROR',
              'Catalog upstream returned an invalid redirect target',
            );
          }
          currentUrl = nextUrl.toString();
          continue;
        }

        response = res;
        break;
      }

      if (!response) {
        throw new CatalogError(
          502,
          'UPSTREAM_ERROR',
          'Catalog upstream exceeded maximum redirects',
        );
      }

      if (treat404AsNotFound && response.status === 404) {
        throw new CatalogError(404, 'NOT_FOUND', 'Catalog title not found');
      }
      if (!response.ok) {
        throw new CatalogError(
          502,
          'UPSTREAM_ERROR',
          `Catalog upstream returned HTTP ${response.status}`,
        );
      }

      const text = await readResponseTextWithLimit(response, this.maxResponseBytes);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new CatalogError(502, 'UPSTREAM_ERROR', 'Catalog upstream returned invalid JSON');
      }
    } catch (err) {
      if (err instanceof CatalogError) {
        throw err;
      }
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        throw new CatalogError(502, 'UPSTREAM_TIMEOUT', 'Catalog upstream request timed out');
      }
      throw new CatalogError(
        502,
        'UPSTREAM_ERROR',
        `Catalog upstream request failed: ${sanitizeErrorMessage(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private normalizeMetaItemsToCards(
    mediaType: CatalogMediaType,
    rawMetas: unknown,
  ): CatalogSearchCard[] {
    const metas = Array.isArray(rawMetas) ? (rawMetas as RawCinemetaMetaItem[]) : [];
    const seen = new Set<string>();
    const cards: CatalogSearchCard[] = [];

    for (const item of metas) {
      if (!item || typeof item !== 'object') continue;
      const imdbId = extractImdbId(item);
      if (!imdbId || seen.has(imdbId)) continue;

      const title = normalizeOptionalString(item.name) ?? normalizeOptionalString(item.title);
      if (!title) continue;

      seen.add(imdbId);
      const overview = normalizeOptionalString(item.description);
      const card: CatalogSearchCard = {
        imdbId,
        mediaType,
        title,
        year: extractYear(item.releaseInfo, item.year),
        posterUrl: sanitizeHttpUrl(item.poster),
        ...(overview ? { overview } : {}),
      };
      cards.push(card);
    }
    return cards;
  }

  private async fetchCatalogSlice(
    mediaType: CatalogMediaType,
    query: string,
  ): Promise<CatalogSearchCard[]> {
    const encoded = encodeURIComponent(query);
    const url = `${this.baseUrl}/catalog/${mediaType}/top/search=${encoded}.json`;
    const payload = (await this.fetchJson(url)) as { metas?: unknown };
    return this.normalizeMetaItemsToCards(mediaType, payload?.metas);
  }

  async getDiscoverManifest(): Promise<DiscoverManifestResult> {
    if (this.manifestCache && this.now() < this.manifestCache.expiresAt) {
      return {
        catalogs: this.manifestCache.value.catalogs.map((catalog) => ({
          ...catalog,
          genres: [...catalog.genres],
        })),
      };
    }

    const url = `${this.baseUrl}/manifest.json`;
    const payload = (await this.fetchJson(url, { treat404AsNotFound: false })) as {
      catalogs?: unknown;
    };

    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.catalogs)) {
      throw new CatalogError(502, 'UPSTREAM_ERROR', 'Catalog upstream manifest is invalid');
    }

    const seen = new Set<string>();
    const catalogs: DiscoverCatalogDefinition[] = [];

    for (const entry of payload.catalogs) {
      if (!entry || typeof entry !== 'object') continue;
      const raw = entry as RawCinemetaManifestCatalog;
      const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
      const rawId = typeof raw.id === 'string' ? raw.id.trim() : '';

      if (!isValidCatalogMediaType(rawType) || !isValidDiscoverCatalogId(rawId)) {
        continue;
      }

      const key = `${rawType}:${rawId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const extras = Array.isArray(raw.extra)
        ? (raw.extra.filter((item): item is RawCinemetaManifestExtra =>
            Boolean(item && typeof item === 'object'),
          ) as RawCinemetaManifestExtra[])
        : [];
      const genreExtra = extras.find((item) => item.name === 'genre');
      const skipExtra = extras.find((item) => item.name === 'skip');

      const extraSupported = Array.isArray(raw.extraSupported)
        ? raw.extraSupported.filter((item): item is string => typeof item === 'string')
        : [];
      const extraRequired = Array.isArray(raw.extraRequired)
        ? raw.extraRequired.filter((item): item is string => typeof item === 'string')
        : [];

      const genresFromExtra = normalizeStringList(genreExtra?.options);
      const genres = genresFromExtra.length > 0 ? genresFromExtra : normalizeStringList(raw.genres);

      const requiresGenre =
        rawId === 'year' || genreExtra?.isRequired === true || extraRequired.includes('genre');

      const supportsSkip = skipExtra !== undefined || extraSupported.includes('skip');

      catalogs.push({
        mediaType: rawType,
        catalogId: rawId,
        name: normalizeDisplayText(raw.name) ?? defaultDiscoverCatalogName(rawId),
        requiresGenre,
        genres,
        supportsSkip,
      });
    }

    const result: DiscoverManifestResult = { catalogs };
    if (this.manifestCacheTtlMs > 0) {
      this.manifestCache = {
        value: result,
        expiresAt: this.now() + this.manifestCacheTtlMs,
      };
    }

    return {
      catalogs: result.catalogs.map((catalog) => ({
        ...catalog,
        genres: [...catalog.genres],
      })),
    };
  }

  private async resolveCurrentYear(mediaType: CatalogMediaType): Promise<string> {
    try {
      const manifest = await this.getDiscoverManifest();
      const yearCatalog = manifest.catalogs.find(
        (catalog) => catalog.mediaType === mediaType && catalog.catalogId === 'year',
      );
      let newestYear: number | null = null;
      if (yearCatalog) {
        for (const candidate of yearCatalog.genres) {
          if (/^\d{4}$/.test(candidate)) {
            const parsed = Number(candidate);
            if (parsed >= 1880 && parsed <= 2100 && (newestYear === null || parsed > newestYear)) {
              newestYear = parsed;
            }
          }
        }
      }
      if (newestYear !== null) {
        return String(newestYear);
      }
    } catch {
      // Fall back to current calendar year if live manifest lookup is unavailable
    }

    return String(new Date(this.now()).getUTCFullYear());
  }

  async browseCatalog(options: DiscoverBrowseOptions): Promise<DiscoverBrowseResult> {
    const type = options.type.trim().toLowerCase();
    if (!isValidCatalogMediaType(type)) {
      throw new CatalogError(400, 'INVALID_MEDIA_TYPE', 'Media type must be movie or series');
    }

    const catalogId = options.catalogId.trim();
    if (!isValidDiscoverCatalogId(catalogId)) {
      throw new CatalogError(
        400,
        'INVALID_CATALOG_ID',
        'Catalog ID must be one of: top, imdbRating, year',
      );
    }

    const skip = options.skip ?? 0;
    if (
      typeof skip !== 'number' ||
      !Number.isInteger(skip) ||
      skip < 0 ||
      skip > MAX_DISCOVER_SKIP
    ) {
      throw new CatalogError(
        400,
        'INVALID_SKIP',
        `Skip must be an integer between 0 and ${MAX_DISCOVER_SKIP}`,
      );
    }

    let normalizedGenre: string | null = null;
    if (options.genre !== undefined && options.genre !== null) {
      if (typeof options.genre !== 'string') {
        throw new CatalogError(400, 'INVALID_GENRE', 'Genre must be a string');
      }
      if (/[\x00-\x1f\x7f]/.test(options.genre)) {
        throw new CatalogError(400, 'INVALID_GENRE', 'Genre contains invalid characters');
      }
      const trimmedGenre = options.genre.trim();
      if (trimmedGenre.length > MAX_DISCOVER_GENRE_LENGTH) {
        throw new CatalogError(400, 'INVALID_GENRE', 'Genre is too long');
      }
      normalizedGenre = trimmedGenre.length > 0 ? trimmedGenre : null;
    }

    let resolvedGenre: string | null = normalizedGenre;
    if (catalogId === 'year') {
      if (!normalizedGenre) {
        throw new CatalogError(
          400,
          'INVALID_GENRE',
          'Genre (4-digit year or "current") is required for year catalogs',
        );
      }
      if (normalizedGenre.toLowerCase() === 'current') {
        resolvedGenre = await this.resolveCurrentYear(type);
      } else if (/^\d{4}$/.test(normalizedGenre)) {
        const numericYear = Number(normalizedGenre);
        if (numericYear < 1880 || numericYear > 2100) {
          throw new CatalogError(
            400,
            'INVALID_GENRE',
            'Year catalog genre must be a valid 4-digit year or "current"',
          );
        }
        resolvedGenre = normalizedGenre;
      } else {
        throw new CatalogError(
          400,
          'INVALID_GENRE',
          'Year catalog genre must be a valid 4-digit year or "current"',
        );
      }
    }

    const genreKeyPart =
      resolvedGenre === null ? 'none' : `genre:${encodeURIComponent(resolvedGenre)}`;
    const cacheKey = `browse:${type}:${catalogId}:${genreKeyPart}:${skip}`;
    const cached = this.getCached<DiscoverBrowseResult>(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const extraParts: string[] = [];
    if (resolvedGenre !== null) {
      extraParts.push(`genre=${encodeURIComponent(resolvedGenre)}`);
    }
    if (skip > 0) {
      extraParts.push(`skip=${skip}`);
    }

    const url =
      extraParts.length > 0
        ? `${this.baseUrl}/catalog/${type}/${catalogId}/${extraParts.join('&')}.json`
        : `${this.baseUrl}/catalog/${type}/${catalogId}.json`;

    const payload = (await this.fetchJson(url, { treat404AsNotFound: false })) as {
      metas?: unknown;
    };

    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.metas)) {
      throw new CatalogError(
        502,
        'UPSTREAM_ERROR',
        'Catalog upstream returned invalid catalog payload',
      );
    }

    const items = this.normalizeMetaItemsToCards(type, payload.metas);
    const hasMore = items.length > 0 && skip + items.length <= MAX_DISCOVER_SKIP;

    const result: DiscoverBrowseResult = {
      type,
      catalogId,
      genre: resolvedGenre,
      skip,
      items,
      hasMore,
    };

    this.setCached(cacheKey, result, this.browseCacheTtlMs);
    return result;
  }

  async searchCatalog(
    rawQuery: string,
    type: CatalogSearchType = 'all',
  ): Promise<CatalogSearchCard[]> {
    const query = rawQuery.trim();
    if (!query) {
      throw new CatalogError(400, 'INVALID_QUERY', 'Search query is required');
    }
    if (!isValidCatalogSearchType(type)) {
      throw new CatalogError(400, 'INVALID_MEDIA_TYPE', 'Type must be one of: all, movie, series');
    }

    const cacheKey = `search:${type}:${query.toLowerCase()}`;
    const cached = this.getCached<CatalogSearchCard[]>(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    let rawCards: CatalogSearchCard[];
    if (type === 'all') {
      const [movieResult, seriesResult] = await Promise.allSettled([
        this.fetchCatalogSlice('movie', query),
        this.fetchCatalogSlice('series', query),
      ]);

      if (movieResult.status === 'rejected' && seriesResult.status === 'rejected') {
        throw movieResult.reason;
      }

      rawCards = [
        ...(movieResult.status === 'fulfilled' ? movieResult.value : []),
        ...(seriesResult.status === 'fulfilled' ? seriesResult.value : []),
      ];
    } else {
      rawCards = await this.fetchCatalogSlice(type, query);
    }

    const seen = new Set<string>();
    const deduped: CatalogSearchCard[] = [];
    for (const card of rawCards) {
      if (seen.has(card.imdbId)) continue;
      seen.add(card.imdbId);
      deduped.push(card);
    }

    this.setCached(cacheKey, deduped);
    return deduped;
  }

  async getTitleMeta(type: string, rawId: string): Promise<CatalogMetaDTO> {
    if (!isValidCatalogMediaType(type)) {
      throw new CatalogError(400, 'INVALID_MEDIA_TYPE', 'Media type must be movie or series');
    }
    const id = rawId.trim();
    if (!isValidImdbId(id)) {
      throw new CatalogError(
        400,
        'UNSUPPORTED_ID',
        'Only IMDb identifiers matching ^tt\\d+$ are supported',
      );
    }

    const cacheKey = `meta:${type}:${id}`;
    const cached = this.getCached<CatalogMetaDTO>(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const url = `${this.baseUrl}/meta/${type}/${id}.json`;
    const payload = (await this.fetchJson(url)) as { meta?: unknown };
    if (
      !payload ||
      typeof payload !== 'object' ||
      !payload.meta ||
      typeof payload.meta !== 'object'
    ) {
      throw new CatalogError(404, 'NOT_FOUND', 'Catalog title not found');
    }

    const raw = payload.meta as RawCinemetaMetaItem;
    const title = normalizeOptionalString(raw.name) ?? normalizeOptionalString(raw.title) ?? id;
    const genres = Array.isArray(raw.genres)
      ? raw.genres
          .filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
          .map((g) => g.trim())
      : [];

    const meta: CatalogMetaDTO = {
      imdbId: id,
      mediaType: type,
      title,
      year: extractYear(raw.releaseInfo, raw.year),
      posterUrl: sanitizeHttpUrl(raw.poster),
      backgroundUrl: sanitizeHttpUrl(raw.background),
      overview: normalizeOptionalString(raw.description),
      genres,
      imdbRating: normalizeRating(raw.imdbRating),
      runtime: normalizeDisplayText(raw.runtime),
      status: normalizeOptionalString(raw.status),
      country: normalizeCountry(raw.country),
      awards: normalizeDisplayText(raw.awards),
      cast: extractCreditsList([raw.cast], raw.links, CAST_LINK_CATEGORIES),
      directors: extractCreditsList(
        [raw.director, raw.directors],
        raw.links,
        DIRECTOR_LINK_CATEGORIES,
      ),
      writers: extractCreditsList([raw.writer, raw.writers], raw.links, WRITER_LINK_CATEGORIES),
    };

    if (type === 'series') {
      const { seasons, warnings } = this.normalizeSeriesVideos(id, raw.videos);
      meta.seasons = seasons;
      if (warnings.length > 0) {
        meta.warnings = warnings;
      }
    }

    this.setCached(cacheKey, meta);
    return meta;
  }

  private normalizeSeriesVideos(
    imdbId: string,
    rawVideos: unknown,
  ): { seasons: CatalogSeasonDTO[]; warnings: string[] } {
    if (!Array.isArray(rawVideos) || rawVideos.length === 0) {
      return { seasons: [], warnings: ['NO_EPISODES_AVAILABLE'] };
    }

    const currentMs = this.now();
    const episodeMap = new Map<string, { dto: CatalogEpisodeDTO; richness: number }>();

    for (const entry of rawVideos) {
      if (!entry || typeof entry !== 'object') continue;
      const video = entry as RawCinemetaVideo;

      const season = parseNonNegativeInt(video.season);
      const episode = parseNonNegativeInt(video.episode ?? video.number);
      if (season === null || episode === null) continue;

      const explicitTitle =
        normalizeOptionalString(video.title) ?? normalizeOptionalString(video.name);
      const overview =
        normalizeOptionalString(video.overview) ?? normalizeOptionalString(video.description);
      const thumbnailUrl = sanitizeHttpUrl(video.thumbnail);
      const { released, releasedMs } = normalizeReleasedDate(video.released, video.firstAired);
      const isUnreleased = releasedMs !== null && releasedMs > currentMs;

      const dto: CatalogEpisodeDTO = {
        stremioId: `${imdbId}:${season}:${episode}`,
        season,
        episode,
        title: explicitTitle ?? `Episode ${episode}`,
        overview,
        thumbnailUrl,
        released,
        isUnreleased,
      };

      const richness =
        (explicitTitle ? 4 : 0) + (overview ? 2 : 0) + (thumbnailUrl ? 2 : 0) + (released ? 2 : 0);

      const key = `${season}:${episode}`;
      const existing = episodeMap.get(key);
      if (!existing || richness > existing.richness) {
        episodeMap.set(key, { dto, richness });
      }
    }

    if (episodeMap.size === 0) {
      return { seasons: [], warnings: ['NO_EPISODES_AVAILABLE'] };
    }

    const seasonBuckets = new Map<number, CatalogEpisodeDTO[]>();
    for (const { dto } of episodeMap.values()) {
      const list = seasonBuckets.get(dto.season);
      if (list) {
        list.push(dto);
      } else {
        seasonBuckets.set(dto.season, [dto]);
      }
    }

    const seasons: CatalogSeasonDTO[] = Array.from(seasonBuckets.entries())
      .sort(([seasonA], [seasonB]) => seasonA - seasonB)
      .map(([season, episodes]) => {
        episodes.sort((a, b) => a.episode - b.episode);
        return {
          season,
          label: season === 0 ? 'Specials' : `Season ${season}`,
          isSpecials: season === 0,
          episodeCount: episodes.length,
          episodes,
        };
      });

    return { seasons, warnings: [] };
  }
}
