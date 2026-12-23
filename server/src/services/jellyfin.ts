import type { Database } from 'bun:sqlite';
import {
  getKnownSecrets,
  getRawSettings,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  type LibraryRootSetting,
} from '../routes/settings';
import { sanitizeErrorMessage } from '../security/redact';

export class JellyfinServiceError extends Error {
  public readonly code: string;
  public readonly status: 400 | 502;

  constructor(code: string, message: string, status: 400 | 502 = 502) {
    super(message);
    this.name = 'JellyfinServiceError';
    this.code = code;
    this.status = status;
  }
}

export interface JellyfinLibraryDTO {
  id: string;
  name: string;
  collectionType: string | null;
  locations: string[];
}

export interface MappedJellyfinPath {
  jellyfinPath: string;
  matchedRootId: string | null;
  mapped: boolean;
}

export interface TestJellyfinCandidate {
  jellyfinUrl?: string | null;
  jellyfinApiKey?: string | null;
}

export interface TestJellyfinResult {
  ok: boolean;
  serverName?: string;
  version?: string;
  error?: string;
}

export interface NotifyJellyfinResult {
  ok: boolean;
  skipped?: boolean;
  method?: 'media_updated' | 'full_refresh_fallback';
  mappedPath?: string;
}

export interface AvailableEpisode {
  season: number;
  episode: number;
}

export interface LibraryAvailabilityResult {
  imdbId: string;
  inLibrary: boolean;
  movieAvailable: boolean;
  episodes: AvailableEpisode[];
  source: 'jellyfin' | 'local' | 'hybrid';
}

export interface JellyfinAvailabilityEvaluation {
  result: LibraryAvailabilityResult;
  suppressLocalMovie: boolean;
  suppressAllLocalEpisodes: boolean;
  suppressedEpisodeKeys: ReadonlySet<string>;
}

export interface JellyfinFetchOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface JellyfinAvailabilityOptions extends JellyfinFetchOptions {
  cache?: JellyfinAvailabilityCache;
  ttlMs?: number;
}

export interface CachedAvailabilityValue {
  movieAvailable: boolean;
  episodes: AvailableEpisode[];
  suppressLocalMovie?: boolean;
  suppressAllLocalEpisodes?: boolean;
  suppressedEpisodeKeys?: string[];
  checkedUnscoped?: boolean;
}

interface CachedJellyfinAvailability {
  movieAvailable: boolean;
  episodes: AvailableEpisode[];
  suppressLocalMovie: boolean;
  suppressAllLocalEpisodes: boolean;
  suppressedEpisodeKeys: string[];
  checkedUnscoped: boolean;
  expiresAt: number;
}

interface CachedVirtualFolders {
  libraries: JellyfinLibraryDTO[];
  expiresAt: number;
}

export class JellyfinAvailabilityCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedJellyfinAvailability>();
  private readonly virtualFolders = new Map<string, CachedVirtualFolders>();

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? 60_000;
    this.maxEntries = options?.maxEntries ?? 500;
    this.now = options?.now ?? (() => Date.now());
  }

  get(key: string): CachedAvailabilityValue | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return {
      movieAvailable: entry.movieAvailable,
      episodes: entry.episodes.map((e) => ({ ...e })),
      suppressLocalMovie: entry.suppressLocalMovie,
      suppressAllLocalEpisodes: entry.suppressAllLocalEpisodes,
      suppressedEpisodeKeys: [...entry.suppressedEpisodeKeys],
      checkedUnscoped: entry.checkedUnscoped,
    };
  }

  set(
    key: string,
    value: CachedAvailabilityValue,
    ttlMs: number = this.ttlMs,
  ): void {
    const current = this.now();
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      this.prune(current);
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }
    this.entries.set(key, {
      movieAvailable: value.movieAvailable,
      episodes: value.episodes.map((e) => ({ ...e })),
      suppressLocalMovie: Boolean(value.suppressLocalMovie),
      suppressAllLocalEpisodes: Boolean(value.suppressAllLocalEpisodes),
      suppressedEpisodeKeys: value.suppressedEpisodeKeys ? [...value.suppressedEpisodeKeys] : [],
      checkedUnscoped: Boolean(value.checkedUnscoped),
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  getVirtualFolders(key: string): JellyfinLibraryDTO[] | null {
    const entry = this.virtualFolders.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.virtualFolders.delete(key);
      return null;
    }
    return entry.libraries.map((lib) => ({
      ...lib,
      locations: [...lib.locations],
    }));
  }

  setVirtualFolders(
    key: string,
    libraries: readonly JellyfinLibraryDTO[],
    ttlMs: number = this.ttlMs,
  ): void {
    const current = this.now();
    if (this.virtualFolders.size >= this.maxEntries && !this.virtualFolders.has(key)) {
      this.pruneVirtualFolders(current);
      if (this.virtualFolders.size >= this.maxEntries) {
        const oldestKey = this.virtualFolders.keys().next().value;
        if (oldestKey !== undefined) {
          this.virtualFolders.delete(oldestKey);
        }
      }
    }
    this.virtualFolders.set(key, {
      libraries: libraries.map((lib) => ({
        ...lib,
        locations: [...lib.locations],
      })),
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  clear(): void {
    this.entries.clear();
    this.virtualFolders.clear();
  }

  private prune(current: number): void {
    for (const [k, v] of this.entries.entries()) {
      if (v.expiresAt <= current) {
        this.entries.delete(k);
      }
    }
  }

  private pruneVirtualFolders(current: number): void {
    for (const [k, v] of this.virtualFolders.entries()) {
      if (v.expiresAt <= current) {
        this.virtualFolders.delete(k);
      }
    }
  }
}

const defaultAvailabilityCache = new JellyfinAvailabilityCache();

function normalizePosixPath(rawPath: string): string {
  const replaced = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (replaced.length > 1 && replaced.endsWith('/')) {
    return replaced.slice(0, -1);
  }
  return replaced;
}

function normalizeBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Jellyfin URL must use http:// or https://');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function buildJellyfinHeaders(apiKey: string, contentType?: string): Record<string, string> {
  const escapedToken = apiKey.replace(/["\r\n]/g, '');
  const headers: Record<string, string> = {
    Authorization: `MediaBrowser Client="bro-watch", Device="server", DeviceId="bro-watch", Version="1.0.0", Token="${escapedToken}"`,
    Accept: 'application/json',
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  return headers;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function mapContainerToJellyfinPath(
  containerPath: string,
  libraryRoots: readonly LibraryRootSetting[],
): MappedJellyfinPath {
  const normalizedTarget = normalizePosixPath(containerPath);
  let bestMatch: { root: LibraryRootSetting; normalizedRoot: string } | null = null;

  for (const root of libraryRoots) {
    if (!root.containerPath || !root.jellyfinPath) continue;
    const normalizedRoot = normalizePosixPath(root.containerPath);
    const isExact = normalizedTarget === normalizedRoot;
    const isChild =
      normalizedRoot === '/'
        ? normalizedTarget.startsWith('/')
        : normalizedTarget.startsWith(`${normalizedRoot}/`);

    if (isExact || isChild) {
      if (!bestMatch || normalizedRoot.length > bestMatch.normalizedRoot.length) {
        bestMatch = { root, normalizedRoot };
      }
    }
  }

  if (!bestMatch || !bestMatch.root.jellyfinPath) {
    return {
      jellyfinPath: normalizedTarget,
      matchedRootId: null,
      mapped: false,
    };
  }

  const normalizedJfRoot = normalizePosixPath(bestMatch.root.jellyfinPath);
  const suffix =
    bestMatch.normalizedRoot === '/'
      ? normalizedTarget
      : normalizedTarget.slice(bestMatch.normalizedRoot.length);

  const joined =
    suffix.length === 0
      ? normalizedJfRoot
      : normalizedJfRoot === '/'
        ? suffix
        : `${normalizedJfRoot}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;

  return {
    jellyfinPath: normalizePosixPath(joined),
    matchedRootId: bestMatch.root.id,
    mapped: true,
  };
}

export async function testJellyfinConnection(
  db: Database,
  candidate?: TestJellyfinCandidate,
  options: JellyfinFetchOptions = {},
): Promise<TestJellyfinResult> {
  const raw = getRawSettings(db);
  const urlCandidate =
    candidate?.jellyfinUrl && candidate.jellyfinUrl.trim().length > 0
      ? candidate.jellyfinUrl.trim()
      : raw.jellyfinUrl;
  const apiKeyCandidate =
    candidate?.jellyfinApiKey && candidate.jellyfinApiKey.trim().length > 0
      ? candidate.jellyfinApiKey.trim()
      : raw.jellyfinApiKey;

  const secrets = [...getKnownSecrets(db)];
  if (apiKeyCandidate) secrets.push(apiKeyCandidate);

  if (!urlCandidate) {
    return { ok: false, error: 'Jellyfin URL is not configured' };
  }
  if (!apiKeyCandidate) {
    return { ok: false, error: 'Jellyfin API key is not configured' };
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(urlCandidate);
  } catch (err) {
    return { ok: false, error: sanitizeErrorMessage(err, secrets) };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/System/Info`,
      {
        method: 'GET',
        headers: buildJellyfinHeaders(apiKeyCandidate),
      },
      timeoutMs,
    );

    if (!res.ok) {
      return {
        ok: false,
        error: `Jellyfin returned HTTP ${res.status}`,
      };
    }

    const data = (await res.json()) as { ServerName?: string; Version?: string };
    return {
      ok: true,
      serverName: typeof data.ServerName === 'string' ? data.ServerName : undefined,
      version: typeof data.Version === 'string' ? data.Version : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: sanitizeErrorMessage(err, secrets) || 'Failed to connect to Jellyfin',
    };
  }
}

export async function notifyJellyfinLibrary(
  db: Database,
  containerPath: string,
  options: JellyfinFetchOptions = {},
): Promise<NotifyJellyfinResult> {
  const raw = getRawSettings(db);
  if (!raw.jellyfinEnabled || !raw.jellyfinUrl || !raw.jellyfinApiKey) {
    return { ok: true, skipped: true };
  }

  const secrets = getKnownSecrets(db);
  const baseUrl = normalizeBaseUrl(raw.jellyfinUrl);
  const mapped = mapContainerToJellyfinPath(containerPath, raw.libraryRoots);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  let targetedError: string | null = null;
  try {
    const targetedRes = await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/Library/Media/Updated`,
      {
        method: 'POST',
        headers: buildJellyfinHeaders(raw.jellyfinApiKey, 'application/json'),
        body: JSON.stringify({
          Updates: [
            {
              Path: mapped.jellyfinPath,
              UpdateType: 'Created',
            },
          ],
        }),
      },
      timeoutMs,
    );

    if (targetedRes.ok) {
      return {
        ok: true,
        method: 'media_updated',
        mappedPath: mapped.jellyfinPath,
      };
    }
    targetedError = `Jellyfin /Library/Media/Updated returned HTTP ${targetedRes.status}`;
  } catch (err) {
    targetedError = sanitizeErrorMessage(err, secrets);
  }

  // Fallback to full library refresh on HTTP or transport failure
  try {
    const fallbackRes = await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/Library/Refresh`,
      {
        method: 'POST',
        headers: buildJellyfinHeaders(raw.jellyfinApiKey),
      },
      timeoutMs,
    );

    if (fallbackRes.ok) {
      return {
        ok: true,
        method: 'full_refresh_fallback',
        mappedPath: mapped.jellyfinPath,
      };
    }
    throw new Error(
      `Jellyfin /Library/Refresh fallback returned HTTP ${fallbackRes.status} (after: ${targetedError})`,
    );
  } catch (err) {
    const safe = sanitizeErrorMessage(err, secrets);
    throw new Error(`Jellyfin library refresh failed: ${safe}`);
  }
}

interface JellyfinVirtualFolderPayload {
  ItemId?: unknown;
  Id?: unknown;
  Name?: unknown;
  CollectionType?: unknown;
  Locations?: unknown;
}

function normalizeVirtualFolders(payload: unknown): JellyfinLibraryDTO[] {
  if (!Array.isArray(payload)) {
    throw new JellyfinServiceError(
      'JELLYFIN_INVALID_RESPONSE',
      'Jellyfin returned an unexpected virtual folders payload',
      502,
    );
  }

  const seen = new Set<string>();
  const libraries: JellyfinLibraryDTO[] = [];

  for (const rawItem of payload) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as JellyfinVirtualFolderPayload;

    const rawId =
      typeof item.ItemId === 'string' && item.ItemId.trim().length > 0
        ? item.ItemId.trim()
        : typeof item.Id === 'string' && item.Id.trim().length > 0
          ? item.Id.trim()
          : '';
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    const name =
      typeof item.Name === 'string' && item.Name.trim().length > 0 ? item.Name.trim() : rawId;
    const collectionType =
      typeof item.CollectionType === 'string' && item.CollectionType.trim().length > 0
        ? item.CollectionType.trim()
        : null;
    const locations = Array.isArray(item.Locations)
      ? item.Locations.filter((loc): loc is string => typeof loc === 'string' && loc.trim().length > 0).map(
          (loc) => loc.trim(),
        )
      : [];

    libraries.push({
      id: rawId,
      name,
      collectionType,
      locations,
    });
  }

  return libraries;
}

async function fetchJellyfinVirtualFolders(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  secrets: readonly string[],
): Promise<JellyfinLibraryDTO[]> {
  try {
    const res = await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/Library/VirtualFolders`,
      {
        method: 'GET',
        headers: buildJellyfinHeaders(apiKey),
      },
      timeoutMs,
    );

    if (!res.ok) {
      throw new JellyfinServiceError(
        'JELLYFIN_UPSTREAM_ERROR',
        `Jellyfin returned HTTP ${res.status}`,
        502,
      );
    }

    const data: unknown = await res.json();
    return normalizeVirtualFolders(data);
  } catch (err) {
    if (err instanceof JellyfinServiceError) {
      throw err;
    }
    throw new JellyfinServiceError(
      'JELLYFIN_UNREACHABLE',
      sanitizeErrorMessage(err, secrets) || 'Failed to load Jellyfin libraries',
      502,
    );
  }
}

export async function listJellyfinLibraries(
  db: Database,
  candidate?: TestJellyfinCandidate,
  options: JellyfinFetchOptions = {},
): Promise<JellyfinLibraryDTO[]> {
  const raw = getRawSettings(db);
  const urlCandidate =
    candidate?.jellyfinUrl && candidate.jellyfinUrl.trim().length > 0
      ? candidate.jellyfinUrl.trim()
      : raw.jellyfinUrl;
  const apiKeyCandidate =
    candidate?.jellyfinApiKey && candidate.jellyfinApiKey.trim().length > 0
      ? candidate.jellyfinApiKey.trim()
      : raw.jellyfinApiKey;

  const secrets = [...getKnownSecrets(db)];
  if (apiKeyCandidate) secrets.push(apiKeyCandidate);

  if (!urlCandidate) {
    throw new JellyfinServiceError('JELLYFIN_NOT_CONFIGURED', 'Jellyfin URL is not configured', 400);
  }
  if (!apiKeyCandidate) {
    throw new JellyfinServiceError(
      'JELLYFIN_NOT_CONFIGURED',
      'Jellyfin API key is not configured',
      400,
    );
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(urlCandidate);
  } catch (err) {
    throw new JellyfinServiceError('INVALID_JELLYFIN_URL', sanitizeErrorMessage(err, secrets), 400);
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  return fetchJellyfinVirtualFolders(baseUrl, apiKeyCandidate, fetchFn, timeoutMs, secrets);
}

interface JellyfinItemPayload {
  Id?: string;
  Type?: string;
  Tags?: unknown;
  Path?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  IndexNumberEnd?: number;
}

function hasExcludedTag(item: JellyfinItemPayload, excludedTagSet: ReadonlySet<string>): boolean {
  if (excludedTagSet.size === 0) return false;
  if (!Array.isArray(item.Tags) || item.Tags.length === 0) return false;
  for (const tag of item.Tags) {
    if (typeof tag === 'string' && excludedTagSet.has(tag.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function queryLocalAvailability(
  db: Database,
  imdbId: string,
): { movieAvailable: boolean; episodes: AvailableEpisode[] } {
  const rows = db
    .query<{ season_key: number; episode_key: number }, [string]>(
      `SELECT ri.season_key, ri.episode_key
       FROM request_items ri
       INNER JOIN requests r ON r.id = ri.request_id
       WHERE LOWER(r.imdb_id) = LOWER(?) AND ri.status = 'available'`,
    )
    .all(imdbId);

  let movieAvailable = false;
  const episodes: AvailableEpisode[] = [];

  for (const row of rows) {
    if (row.season_key === -1 && row.episode_key === -1) {
      movieAvailable = true;
    } else if (row.season_key >= 0 && row.episode_key >= 0) {
      episodes.push({ season: row.season_key, episode: row.episode_key });
    }
  }

  return { movieAvailable, episodes };
}

function mergeEpisodes(
  a: readonly AvailableEpisode[],
  b: readonly AvailableEpisode[],
): AvailableEpisode[] {
  const seen = new Set<string>();
  const merged: AvailableEpisode[] = [];

  for (const item of [...a, ...b]) {
    const key = `${item.season}:${item.episode}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push({ season: item.season, episode: item.episode });
    }
  }

  merged.sort((x, y) => (x.season !== y.season ? x.season - y.season : x.episode - y.episode));
  return merged;
}

async function queryJellyfinItems(
  baseUrl: string,
  normalizedImdbId: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  timeoutMs: number,
  parentId?: string,
): Promise<JellyfinItemPayload[]> {
  const parentParam = parentId ? `ParentId=${encodeURIComponent(parentId)}&` : '';
  const searchUrl = `${baseUrl}/Items?${parentParam}AnyProviderIdEquals=${encodeURIComponent(`imdb.${normalizedImdbId}`)}&Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds,Tags,Path`;
  const searchRes = await fetchWithTimeout(fetchFn, searchUrl, { method: 'GET', headers }, timeoutMs);
  if (!searchRes.ok) {
    throw new Error(`Jellyfin availability query HTTP ${searchRes.status}`);
  }
  const searchData = (await searchRes.json()) as { Items?: JellyfinItemPayload[] };
  return Array.isArray(searchData.Items) ? searchData.Items : [];
}

async function querySeriesEpisodes(
  baseUrl: string,
  seriesId: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<JellyfinItemPayload[]> {
  const epUrl = `${baseUrl}/Items?ParentId=${encodeURIComponent(seriesId)}&Recursive=true&IncludeItemTypes=Episode&Fields=Tags`;
  const epRes = await fetchWithTimeout(fetchFn, epUrl, { method: 'GET', headers }, timeoutMs);
  if (!epRes.ok) {
    throw new Error(`Jellyfin episode query HTTP ${epRes.status}`);
  }
  const epData = (await epRes.json()) as { Items?: JellyfinItemPayload[] };
  return Array.isArray(epData.Items) ? epData.Items : [];
}

export async function evaluateJellyfinAvailability(
  db: Database,
  imdbId: string,
  options: JellyfinAvailabilityOptions = {},
): Promise<JellyfinAvailabilityEvaluation> {
  const normalizedImdbId = imdbId.trim().toLowerCase();
  const local = queryLocalAvailability(db, normalizedImdbId);
  const raw = getRawSettings(db);

  const localFallback = (): JellyfinAvailabilityEvaluation => {
    const episodes = mergeEpisodes(local.episodes, []);
    return {
      result: {
        imdbId: normalizedImdbId,
        inLibrary: local.movieAvailable || episodes.length > 0,
        movieAvailable: local.movieAvailable,
        episodes,
        source: 'local',
      },
      suppressLocalMovie: false,
      suppressAllLocalEpisodes: false,
      suppressedEpisodeKeys: new Set<string>(),
    };
  };

  if (!raw.jellyfinEnabled || !raw.jellyfinUrl || !raw.jellyfinApiKey) {
    return localFallback();
  }

  const cache = options.cache ?? defaultAvailabilityCache;
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(raw.jellyfinUrl);
  } catch {
    return localFallback();
  }

  const excludedLibraryIds = normalizeExcludedLibraryIds(raw.jellyfinExcludedLibraryIds);
  const excludedTags = normalizeExcludedTags(raw.jellyfinExcludedTags);
  const excludedLibraryIdSet = new Set(excludedLibraryIds);
  const excludedTagSet = new Set(excludedTags);

  const excludedLibKey = [...excludedLibraryIds].sort().join(',');
  const excludedTagKey = [...excludedTags].sort().join(',');
  const cacheKey = `${baseUrl}::${normalizedImdbId}::libs=${excludedLibKey}::tags=${excludedTagKey}`;

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const headers = buildJellyfinHeaders(raw.jellyfinApiKey);
  const secrets = getKnownSecrets(db);

  let jfResult = cache.get(cacheKey);
  let jellyfinAvailable = jfResult !== null;

  if (!jfResult) {
    try {
      let rawMovieCount = 0;
      let rawSeriesCount = 0;
      let visibleMovie = false;
      const visibleSeriesIds: string[] = [];
      const seenSeriesIds = new Set<string>();
      const jfEpisodes: AvailableEpisode[] = [];
      const visibleEpisodeKeys = new Set<string>();
      const excludedEpisodeKeys = new Set<string>();
      let checkedUnscoped = false;

      const collectItems = (items: readonly JellyfinItemPayload[]) => {
        for (const item of items) {
          if (item.Type === 'Movie') {
            rawMovieCount += 1;
            if (!hasExcludedTag(item, excludedTagSet)) {
              visibleMovie = true;
            }
          } else if (item.Type === 'Series' && typeof item.Id === 'string' && item.Id.length > 0) {
            rawSeriesCount += 1;
            if (!hasExcludedTag(item, excludedTagSet) && !seenSeriesIds.has(item.Id)) {
              seenSeriesIds.add(item.Id);
              visibleSeriesIds.push(item.Id);
            }
          }
        }
      };

      if (excludedLibraryIdSet.size === 0) {
        const items = await queryJellyfinItems(
          baseUrl,
          normalizedImdbId,
          headers,
          fetchFn,
          timeoutMs,
        );
        collectItems(items);
        checkedUnscoped = true;
      } else {
        const vfCacheKey = `${baseUrl}::virtualFolders`;
        let virtualFolders = cache.getVirtualFolders(vfCacheKey);
        if (!virtualFolders) {
          virtualFolders = await fetchJellyfinVirtualFolders(
            baseUrl,
            raw.jellyfinApiKey,
            fetchFn,
            timeoutMs,
            secrets,
          );
          cache.setVirtualFolders(vfCacheKey, virtualFolders, options.ttlMs);
        }

        const includedLibraries = virtualFolders.filter((lib) => !excludedLibraryIdSet.has(lib.id));
        for (const lib of includedLibraries) {
          const items = await queryJellyfinItems(
            baseUrl,
            normalizedImdbId,
            headers,
            fetchFn,
            timeoutMs,
            lib.id,
          );
          collectItems(items);
        }
      }

      for (const seriesId of visibleSeriesIds) {
        const epItems = await querySeriesEpisodes(baseUrl, seriesId, headers, fetchFn, timeoutMs);
        for (const ep of epItems) {
          if (typeof ep.ParentIndexNumber === 'number' && typeof ep.IndexNumber === 'number') {
            const season = Math.max(0, Math.floor(ep.ParentIndexNumber));
            const startEp = Math.max(0, Math.floor(ep.IndexNumber));
            const endEp =
              typeof ep.IndexNumberEnd === 'number' && ep.IndexNumberEnd >= startEp
                ? Math.min(startEp + 20, Math.floor(ep.IndexNumberEnd))
                : startEp;
            const epExcluded = hasExcludedTag(ep, excludedTagSet);
            for (let e = startEp; e <= endEp; e++) {
              const key = `${season}:${e}`;
              if (epExcluded) {
                excludedEpisodeKeys.add(key);
              } else {
                visibleEpisodeKeys.add(key);
                jfEpisodes.push({ season, episode: e });
              }
            }
          }
        }
      }

      let suppressLocalMovie = rawMovieCount > 0 && !visibleMovie;
      let suppressAllLocalEpisodes = rawSeriesCount > 0 && visibleSeriesIds.length === 0;
      const suppressedEpisodeKeys = Array.from(excludedEpisodeKeys).filter(
        (key) => !visibleEpisodeKeys.has(key),
      );

      // When library exclusions are active and local DB has available items not visible in included
      // libraries, verify whether Jellyfin holds matching hidden items so we never leak them back.
      const needsMovieHiddenCheck = local.movieAvailable && !visibleMovie && !suppressLocalMovie;
      const needsSeriesHiddenCheck =
        local.episodes.length > 0 && visibleSeriesIds.length === 0 && !suppressAllLocalEpisodes;

      if (!checkedUnscoped && (needsMovieHiddenCheck || needsSeriesHiddenCheck)) {
        const unscopedItems = await queryJellyfinItems(
          baseUrl,
          normalizedImdbId,
          headers,
          fetchFn,
          timeoutMs,
        );
        for (const item of unscopedItems) {
          if (item.Type === 'Movie' && !visibleMovie) {
            suppressLocalMovie = true;
          } else if (item.Type === 'Series' && visibleSeriesIds.length === 0) {
            suppressAllLocalEpisodes = true;
          }
        }
        checkedUnscoped = true;
      }

      jfResult = {
        movieAvailable: visibleMovie,
        episodes: mergeEpisodes(jfEpisodes, []),
        suppressLocalMovie,
        suppressAllLocalEpisodes,
        suppressedEpisodeKeys,
        checkedUnscoped,
      };
      cache.set(cacheKey, jfResult, options.ttlMs);
      jellyfinAvailable = true;
    } catch (err) {
      const safe = sanitizeErrorMessage(err, secrets);
      console.warn(`[jellyfin] Availability lookup failed open to local state: ${safe}`);
      jellyfinAvailable = false;
    }
  } else if (excludedLibraryIdSet.size > 0 && !jfResult.checkedUnscoped) {
    // Handle cached included-library miss when local available items appeared after initial lookup
    const needsMovieHiddenCheck =
      local.movieAvailable && !jfResult.movieAvailable && !jfResult.suppressLocalMovie;
    const needsSeriesHiddenCheck =
      local.episodes.length > 0 &&
      jfResult.episodes.length === 0 &&
      !jfResult.suppressAllLocalEpisodes;

    if (needsMovieHiddenCheck || needsSeriesHiddenCheck) {
      try {
        const unscopedItems = await queryJellyfinItems(
          baseUrl,
          normalizedImdbId,
          headers,
          fetchFn,
          timeoutMs,
        );
        let suppressLocalMovie = Boolean(jfResult.suppressLocalMovie);
        let suppressAllLocalEpisodes = Boolean(jfResult.suppressAllLocalEpisodes);
        for (const item of unscopedItems) {
          if (item.Type === 'Movie' && !jfResult.movieAvailable) {
            suppressLocalMovie = true;
          } else if (item.Type === 'Series' && jfResult.episodes.length === 0) {
            suppressAllLocalEpisodes = true;
          }
        }
        jfResult = {
          ...jfResult,
          suppressLocalMovie,
          suppressAllLocalEpisodes,
          checkedUnscoped: true,
        };
        cache.set(cacheKey, jfResult, options.ttlMs);
      } catch (err) {
        const safe = sanitizeErrorMessage(err, secrets);
        console.warn(`[jellyfin] Hidden-item verification failed open to local state: ${safe}`);
        jellyfinAvailable = false;
      }
    }
  }

  if (!jellyfinAvailable || !jfResult) {
    return localFallback();
  }

  const suppressLocalMovie = Boolean(jfResult.suppressLocalMovie);
  const suppressAllLocalEpisodes = Boolean(jfResult.suppressAllLocalEpisodes);
  const suppressedEpisodeSet = new Set<string>(jfResult.suppressedEpisodeKeys ?? []);

  const effectiveLocalMovie = suppressLocalMovie ? false : local.movieAvailable;
  const effectiveLocalEpisodes = suppressAllLocalEpisodes
    ? []
    : local.episodes.filter((ep) => !suppressedEpisodeSet.has(`${ep.season}:${ep.episode}`));

  const mergedEpisodes = mergeEpisodes(jfResult.episodes, effectiveLocalEpisodes);
  const movieAvailable = jfResult.movieAvailable || effectiveLocalMovie;
  const hasLocalContribution = effectiveLocalMovie || effectiveLocalEpisodes.length > 0;
  const source: 'jellyfin' | 'hybrid' = hasLocalContribution ? 'hybrid' : 'jellyfin';

  return {
    result: {
      imdbId: normalizedImdbId,
      inLibrary: movieAvailable || mergedEpisodes.length > 0,
      movieAvailable,
      episodes: mergedEpisodes,
      source,
    },
    suppressLocalMovie,
    suppressAllLocalEpisodes,
    suppressedEpisodeKeys: suppressedEpisodeSet,
  };
}

export async function checkJellyfinAvailability(
  db: Database,
  imdbId: string,
  options: JellyfinAvailabilityOptions = {},
): Promise<LibraryAvailabilityResult> {
  const evaluation = await evaluateJellyfinAvailability(db, imdbId, options);
  return evaluation.result;
}
