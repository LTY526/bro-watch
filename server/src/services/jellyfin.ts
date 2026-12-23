import type { Database } from 'bun:sqlite';
import { getKnownSecrets, getRawSettings, type LibraryRootSetting } from '../routes/settings';
import { sanitizeErrorMessage } from '../security/redact';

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

export interface JellyfinFetchOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface JellyfinAvailabilityOptions extends JellyfinFetchOptions {
  cache?: JellyfinAvailabilityCache;
  ttlMs?: number;
}

interface CachedJellyfinAvailability {
  movieAvailable: boolean;
  episodes: AvailableEpisode[];
  expiresAt: number;
}

export class JellyfinAvailabilityCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedJellyfinAvailability>();

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? 60_000;
    this.maxEntries = options?.maxEntries ?? 500;
    this.now = options?.now ?? (() => Date.now());
  }

  get(key: string): { movieAvailable: boolean; episodes: AvailableEpisode[] } | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return {
      movieAvailable: entry.movieAvailable,
      episodes: entry.episodes.map((e) => ({ ...e })),
    };
  }

  set(
    key: string,
    value: { movieAvailable: boolean; episodes: AvailableEpisode[] },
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
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(current: number): void {
    for (const [k, v] of this.entries.entries()) {
      if (v.expiresAt <= current) {
        this.entries.delete(k);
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

interface JellyfinItemPayload {
  Id?: string;
  Type?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  IndexNumberEnd?: number;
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

export async function checkJellyfinAvailability(
  db: Database,
  imdbId: string,
  options: JellyfinAvailabilityOptions = {},
): Promise<LibraryAvailabilityResult> {
  const normalizedImdbId = imdbId.trim().toLowerCase();
  const local = queryLocalAvailability(db, normalizedImdbId);
  const raw = getRawSettings(db);

  if (!raw.jellyfinEnabled || !raw.jellyfinUrl || !raw.jellyfinApiKey) {
    const episodes = mergeEpisodes(local.episodes, []);
    return {
      imdbId: normalizedImdbId,
      inLibrary: local.movieAvailable || episodes.length > 0,
      movieAvailable: local.movieAvailable,
      episodes,
      source: 'local',
    };
  }

  const cache = options.cache ?? defaultAvailabilityCache;
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(raw.jellyfinUrl);
  } catch {
    const episodes = mergeEpisodes(local.episodes, []);
    return {
      imdbId: normalizedImdbId,
      inLibrary: local.movieAvailable || episodes.length > 0,
      movieAvailable: local.movieAvailable,
      episodes,
      source: 'local',
    };
  }

  const cacheKey = `${baseUrl}::${normalizedImdbId}`;
  let jfResult = cache.get(cacheKey);
  let jellyfinAvailable = jfResult !== null;

  if (!jfResult) {
    const fetchFn = options.fetchFn ?? fetch;
    const timeoutMs = options.timeoutMs ?? 8_000;
    const headers = buildJellyfinHeaders(raw.jellyfinApiKey);

    try {
      const searchUrl = `${baseUrl}/Items?AnyProviderIdEquals=${encodeURIComponent(`imdb.${normalizedImdbId}`)}&Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds`;
      const searchRes = await fetchWithTimeout(fetchFn, searchUrl, { method: 'GET', headers }, timeoutMs);
      if (!searchRes.ok) {
        throw new Error(`Jellyfin availability query HTTP ${searchRes.status}`);
      }

      const searchData = (await searchRes.json()) as { Items?: JellyfinItemPayload[] };
      const items = Array.isArray(searchData.Items) ? searchData.Items : [];

      let movieAvailable = false;
      const jfEpisodes: AvailableEpisode[] = [];
      const seriesIds: string[] = [];

      for (const item of items) {
        if (item.Type === 'Movie') {
          movieAvailable = true;
        } else if (item.Type === 'Series' && typeof item.Id === 'string' && item.Id.length > 0) {
          seriesIds.push(item.Id);
        }
      }

      for (const seriesId of seriesIds) {
        const epUrl = `${baseUrl}/Items?ParentId=${encodeURIComponent(seriesId)}&Recursive=true&IncludeItemTypes=Episode`;
        const epRes = await fetchWithTimeout(fetchFn, epUrl, { method: 'GET', headers }, timeoutMs);
        if (!epRes.ok) {
          throw new Error(`Jellyfin episode query HTTP ${epRes.status}`);
        }
        const epData = (await epRes.json()) as { Items?: JellyfinItemPayload[] };
        const epItems = Array.isArray(epData.Items) ? epData.Items : [];
        for (const ep of epItems) {
          if (typeof ep.ParentIndexNumber === 'number' && typeof ep.IndexNumber === 'number') {
            const season = Math.max(0, Math.floor(ep.ParentIndexNumber));
            const startEp = Math.max(0, Math.floor(ep.IndexNumber));
            const endEp =
              typeof ep.IndexNumberEnd === 'number' && ep.IndexNumberEnd >= startEp
                ? Math.min(startEp + 20, Math.floor(ep.IndexNumberEnd))
                : startEp;
            for (let e = startEp; e <= endEp; e++) {
              jfEpisodes.push({ season, episode: e });
            }
          }
        }
      }

      jfResult = {
        movieAvailable,
        episodes: mergeEpisodes(jfEpisodes, []),
      };
      cache.set(cacheKey, jfResult, options.ttlMs);
      jellyfinAvailable = true;
    } catch (err) {
      const safe = sanitizeErrorMessage(err, getKnownSecrets(db));
      console.warn(`[jellyfin] Availability lookup failed open to local state: ${safe}`);
      jellyfinAvailable = false;
    }
  }

  if (!jellyfinAvailable || !jfResult) {
    const episodes = mergeEpisodes(local.episodes, []);
    return {
      imdbId: normalizedImdbId,
      inLibrary: local.movieAvailable || episodes.length > 0,
      movieAvailable: local.movieAvailable,
      episodes,
      source: 'local',
    };
  }

  const mergedEpisodes = mergeEpisodes(jfResult.episodes, local.episodes);
  const movieAvailable = jfResult.movieAvailable || local.movieAvailable;
  const hasLocalContribution = local.movieAvailable || local.episodes.length > 0;
  const source: 'jellyfin' | 'hybrid' = hasLocalContribution ? 'hybrid' : 'jellyfin';

  return {
    imdbId: normalizedImdbId,
    inLibrary: movieAvailable || mergedEpisodes.length > 0,
    movieAvailable,
    episodes: mergedEpisodes,
    source,
  };
}
