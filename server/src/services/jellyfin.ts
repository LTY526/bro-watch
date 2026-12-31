import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import type { MediaType } from '../db';
import {
  getKnownSecrets,
  getRawSettings,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  type LibraryRootSetting,
} from '../routes/settings';
import { sanitizeErrorMessage } from '../security/redact';
import { FilesystemError, resolveSafeMediaPath } from './filesystem';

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

export interface MappedContainerPath {
  containerPath: string;
  matchedRootId: string | null;
  mapped: boolean;
}

export interface ResolvedJellyfinMediaItem {
  jellyfinItemId: string;
  mediaType: MediaType;
  season: number | null;
  episode: number | null;
  multiEpisodeRange?: { start: number; end: number };
  jellyfinPath: string;
  containerPath: string | null;
  pathResolved: boolean;
  reason?: string;
}

export interface ResolveJellyfinMediaPathsResult {
  items: ResolvedJellyfinMediaItem[];
  warning?: string;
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
  indexTtlMs?: number;
  episodeTtlMs?: number;
}

export interface JellyfinIndexEntry {
  movieAvailable: boolean;
  seriesIds: string[];
  suppressLocalMovie: boolean;
  suppressAllLocalEpisodes: boolean;
}

export interface JellyfinLibraryIndex {
  byImdbId: Map<string, JellyfinIndexEntry>;
}

export interface JellyfinUnscopedPresence {
  movieImdbIds: Set<string>;
  seriesImdbIds: Set<string>;
}

export interface CachedSeriesEpisodesValue {
  episodes: AvailableEpisode[];
  suppressedEpisodeKeys: string[];
}

interface CachedLibraryIndexEntry {
  index: JellyfinLibraryIndex;
  expiresAt: number;
}

interface CachedUnscopedPresenceEntry {
  presence: JellyfinUnscopedPresence;
  expiresAt: number;
}

interface CachedSeriesEpisodesEntry {
  episodes: AvailableEpisode[];
  suppressedEpisodeKeys: string[];
  expiresAt: number;
}

interface CachedVirtualFolders {
  libraries: JellyfinLibraryDTO[];
  expiresAt: number;
}

export class JellyfinAvailabilityCache {
  private readonly indexTtlMs: number;
  private readonly episodeTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private generation = 0;

  private readonly libraryIndexes = new Map<string, CachedLibraryIndexEntry>();
  private readonly unscopedPresences = new Map<string, CachedUnscopedPresenceEntry>();
  private readonly seriesEpisodes = new Map<string, CachedSeriesEpisodesEntry>();
  private readonly virtualFolders = new Map<string, CachedVirtualFolders>();

  private readonly inFlightIndexes = new Map<string, Promise<JellyfinLibraryIndex>>();
  private readonly inFlightUnscoped = new Map<string, Promise<JellyfinUnscopedPresence>>();
  private readonly inFlightEpisodes = new Map<string, Promise<CachedSeriesEpisodesValue>>();

  constructor(options?: {
    ttlMs?: number;
    indexTtlMs?: number;
    episodeTtlMs?: number;
    maxEntries?: number;
    now?: () => number;
  }) {
    this.indexTtlMs = options?.indexTtlMs ?? options?.ttlMs ?? 120_000;
    this.episodeTtlMs = options?.episodeTtlMs ?? options?.ttlMs ?? 60_000;
    this.maxEntries = options?.maxEntries ?? 500;
    this.now = options?.now ?? (() => Date.now());
  }

  getGeneration(): number {
    return this.generation;
  }

  getLibraryIndex(key: string): JellyfinLibraryIndex | null {
    const entry = this.libraryIndexes.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.libraryIndexes.delete(key);
      return null;
    }
    return entry.index;
  }

  setLibraryIndex(
    key: string,
    index: JellyfinLibraryIndex,
    ttlMs: number = this.indexTtlMs,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    const current = this.now();
    this.enforceBounds(this.libraryIndexes, key, current);
    this.libraryIndexes.set(key, {
      index,
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  async getOrLoadLibraryIndex(
    key: string,
    loader: () => Promise<JellyfinLibraryIndex>,
    ttlMs: number = this.indexTtlMs,
  ): Promise<JellyfinLibraryIndex> {
    const cached = this.getLibraryIndex(key);
    if (cached) return cached;

    const existing = this.inFlightIndexes.get(key);
    if (existing) return existing;

    const gen = this.generation;
    const promise = loader()
      .then((index) => {
        this.setLibraryIndex(key, index, ttlMs, gen);
        return index;
      })
      .finally(() => {
        if (this.inFlightIndexes.get(key) === promise) {
          this.inFlightIndexes.delete(key);
        }
      });

    this.inFlightIndexes.set(key, promise);
    return promise;
  }

  getUnscopedPresence(key: string): JellyfinUnscopedPresence | null {
    const entry = this.unscopedPresences.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.unscopedPresences.delete(key);
      return null;
    }
    return entry.presence;
  }

  setUnscopedPresence(
    key: string,
    presence: JellyfinUnscopedPresence,
    ttlMs: number = this.indexTtlMs,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    const current = this.now();
    this.enforceBounds(this.unscopedPresences, key, current);
    this.unscopedPresences.set(key, {
      presence,
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  async getOrLoadUnscopedPresence(
    key: string,
    loader: () => Promise<JellyfinUnscopedPresence>,
    ttlMs: number = this.indexTtlMs,
  ): Promise<JellyfinUnscopedPresence> {
    const cached = this.getUnscopedPresence(key);
    if (cached) return cached;

    const existing = this.inFlightUnscoped.get(key);
    if (existing) return existing;

    const gen = this.generation;
    const promise = loader()
      .then((presence) => {
        this.setUnscopedPresence(key, presence, ttlMs, gen);
        return presence;
      })
      .finally(() => {
        if (this.inFlightUnscoped.get(key) === promise) {
          this.inFlightUnscoped.delete(key);
        }
      });

    this.inFlightUnscoped.set(key, promise);
    return promise;
  }

  getSeriesEpisodes(key: string): CachedSeriesEpisodesValue | null {
    const entry = this.seriesEpisodes.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.seriesEpisodes.delete(key);
      return null;
    }
    return {
      episodes: entry.episodes.map((e) => ({ ...e })),
      suppressedEpisodeKeys: [...entry.suppressedEpisodeKeys],
    };
  }

  setSeriesEpisodes(
    key: string,
    value: CachedSeriesEpisodesValue,
    ttlMs: number = this.episodeTtlMs,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    const current = this.now();
    this.enforceBounds(this.seriesEpisodes, key, current);
    this.seriesEpisodes.set(key, {
      episodes: value.episodes.map((e) => ({ ...e })),
      suppressedEpisodeKeys: [...value.suppressedEpisodeKeys],
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  async getOrLoadSeriesEpisodes(
    key: string,
    loader: () => Promise<CachedSeriesEpisodesValue>,
    ttlMs: number = this.episodeTtlMs,
  ): Promise<CachedSeriesEpisodesValue> {
    const cached = this.getSeriesEpisodes(key);
    if (cached) return cached;

    const existing = this.inFlightEpisodes.get(key);
    if (existing) return existing;

    const gen = this.generation;
    const promise = loader()
      .then((value) => {
        this.setSeriesEpisodes(key, value, ttlMs, gen);
        return {
          episodes: value.episodes.map((e) => ({ ...e })),
          suppressedEpisodeKeys: [...value.suppressedEpisodeKeys],
        };
      })
      .finally(() => {
        if (this.inFlightEpisodes.get(key) === promise) {
          this.inFlightEpisodes.delete(key);
        }
      });

    this.inFlightEpisodes.set(key, promise);
    return promise;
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
    ttlMs: number = this.indexTtlMs,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return;
    }
    const current = this.now();
    this.enforceBounds(this.virtualFolders, key, current);
    this.virtualFolders.set(key, {
      libraries: libraries.map((lib) => ({
        ...lib,
        locations: [...lib.locations],
      })),
      expiresAt: current + Math.max(0, ttlMs),
    });
  }

  clear(): void {
    this.generation += 1;
    this.libraryIndexes.clear();
    this.unscopedPresences.clear();
    this.seriesEpisodes.clear();
    this.virtualFolders.clear();
    this.inFlightIndexes.clear();
    this.inFlightUnscoped.clear();
    this.inFlightEpisodes.clear();
  }

  private enforceBounds<T extends { expiresAt: number }>(
    map: Map<string, T>,
    key: string,
    current: number,
  ): void {
    if (map.size >= this.maxEntries && !map.has(key)) {
      for (const [k, v] of map.entries()) {
        if (v.expiresAt <= current) {
          map.delete(k);
        }
      }
      if (map.size >= this.maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
          map.delete(oldestKey);
        }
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

export function mapJellyfinToContainerPath(
  jellyfinPath: string,
  libraryRoots: readonly LibraryRootSetting[],
): MappedContainerPath {
  const normalizedTarget = normalizePosixPath(jellyfinPath);
  let bestMatch: { root: LibraryRootSetting; normalizedJfRoot: string } | null = null;

  for (const root of libraryRoots) {
    if (!root.containerPath || !root.jellyfinPath) continue;
    const normalizedJfRoot = normalizePosixPath(root.jellyfinPath);
    const isExact = normalizedTarget === normalizedJfRoot;
    const isChild =
      normalizedJfRoot === '/'
        ? normalizedTarget.startsWith('/')
        : normalizedTarget.startsWith(`${normalizedJfRoot}/`);

    if (isExact || isChild) {
      if (!bestMatch || normalizedJfRoot.length > bestMatch.normalizedJfRoot.length) {
        bestMatch = { root, normalizedJfRoot };
      }
    }
  }

  if (!bestMatch) {
    return {
      containerPath: normalizedTarget,
      matchedRootId: null,
      mapped: false,
    };
  }

  const normalizedContainerRoot = normalizePosixPath(bestMatch.root.containerPath);
  const suffix =
    bestMatch.normalizedJfRoot === '/'
      ? normalizedTarget
      : normalizedTarget.slice(bestMatch.normalizedJfRoot.length);

  const joined =
    suffix.length === 0
      ? normalizedContainerRoot
      : normalizedContainerRoot === '/'
        ? suffix
        : `${normalizedContainerRoot}${suffix.startsWith('/') ? suffix : `/${suffix}`}`;

  return {
    containerPath: normalizePosixPath(joined),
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
      ? item.Locations.filter(
          (loc): loc is string => typeof loc === 'string' && loc.trim().length > 0,
        ).map((loc) => loc.trim())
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
    throw new JellyfinServiceError(
      'JELLYFIN_NOT_CONFIGURED',
      'Jellyfin URL is not configured',
      400,
    );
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

export async function triggerJellyfinLibraryRefresh(
  db: Database,
  candidate?: TestJellyfinCandidate,
  options: JellyfinAvailabilityOptions = {},
): Promise<{ ok: true }> {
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
    throw new JellyfinServiceError(
      'JELLYFIN_NOT_CONFIGURED',
      'Jellyfin URL is not configured',
      400,
    );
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
  const timeoutMs = options.timeoutMs ?? 15_000;

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      `${baseUrl}/Library/Refresh`,
      {
        method: 'POST',
        headers: buildJellyfinHeaders(apiKeyCandidate),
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

    (options.cache ?? defaultAvailabilityCache).clear();
    return { ok: true };
  } catch (err) {
    if (err instanceof JellyfinServiceError) {
      throw err;
    }
    throw new JellyfinServiceError(
      'JELLYFIN_UNREACHABLE',
      sanitizeErrorMessage(err, secrets) || 'Failed to trigger Jellyfin library refresh',
      502,
    );
  }
}

interface JellyfinItemPayload {
  Id?: string;
  Type?: string;
  ProviderIds?: Record<string, unknown> | null;
  Tags?: unknown;
  Path?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  IndexNumberEnd?: number;
}

const JELLYFIN_ITEMS_PAGE_LIMIT = 1000;
const JELLYFIN_MAX_PAGES = 50;

export function extractImdbIdFromProviderIds(
  providerIds: Record<string, unknown> | null | undefined,
): string | null {
  if (!providerIds || typeof providerIds !== 'object') {
    return null;
  }
  for (const [key, rawValue] of Object.entries(providerIds)) {
    if (key.trim().toLowerCase() !== 'imdb') continue;
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue;
    const cleaned = String(rawValue).trim().toLowerCase();
    if (!cleaned) continue;
    if (/^tt\d+$/.test(cleaned)) {
      return cleaned;
    }
    if (/^\d+$/.test(cleaned)) {
      return `tt${cleaned}`;
    }
    const prefixed = cleaned.match(/^imdb[:.]?(tt\d+)$/);
    if (prefixed?.[1]) {
      return prefixed[1];
    }
  }
  return null;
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

async function fetchPaginatedJellyfinItems(
  baseUrl: string,
  baseParams: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  timeoutMs: number,
  errorLabel: string,
): Promise<JellyfinItemPayload[]> {
  const allItems: JellyfinItemPayload[] = [];
  let startIndex = 0;

  for (let page = 0; page < JELLYFIN_MAX_PAGES; page++) {
    const url = `${baseUrl}/Items?${baseParams}&StartIndex=${startIndex}&Limit=${JELLYFIN_ITEMS_PAGE_LIMIT}`;
    const res = await fetchWithTimeout(fetchFn, url, { method: 'GET', headers }, timeoutMs);
    if (!res.ok) {
      throw new Error(`${errorLabel} HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      Items?: JellyfinItemPayload[];
      TotalRecordCount?: number;
    };
    const batch = Array.isArray(data.Items) ? data.Items : [];
    allItems.push(...batch);

    const total = typeof data.TotalRecordCount === 'number' ? data.TotalRecordCount : null;
    if (total === null || batch.length === 0 || allItems.length >= total) {
      break;
    }
    startIndex += batch.length;
  }

  return allItems;
}

async function fetchLibraryMediaItems(
  baseUrl: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  timeoutMs: number,
  fields: string,
  parentId?: string,
): Promise<JellyfinItemPayload[]> {
  const parentParam = parentId ? `ParentId=${encodeURIComponent(parentId)}&` : '';
  const params = `${parentParam}Recursive=true&IncludeItemTypes=Movie,Series&Fields=${fields}`;
  return fetchPaginatedJellyfinItems(
    baseUrl,
    params,
    headers,
    fetchFn,
    timeoutMs,
    'Jellyfin availability query',
  );
}

async function querySeriesEpisodes(
  baseUrl: string,
  seriesId: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<JellyfinItemPayload[]> {
  const params = `ParentId=${encodeURIComponent(seriesId)}&Recursive=true&IncludeItemTypes=Episode&Fields=Tags,Path`;
  return fetchPaginatedJellyfinItems(
    baseUrl,
    params,
    headers,
    fetchFn,
    timeoutMs,
    'Jellyfin episode query',
  );
}

interface MutableImdbAccumulator {
  rawMovieCount: number;
  rawSeriesCount: number;
  visibleMovie: boolean;
  visibleSeriesIds: string[];
  seenSeriesIds: Set<string>;
}

function buildLibraryIndexFromItems(
  items: readonly JellyfinItemPayload[],
  excludedTagSet: ReadonlySet<string>,
): JellyfinLibraryIndex {
  const accumulators = new Map<string, MutableImdbAccumulator>();

  const getAcc = (imdbId: string): MutableImdbAccumulator => {
    let acc = accumulators.get(imdbId);
    if (!acc) {
      acc = {
        rawMovieCount: 0,
        rawSeriesCount: 0,
        visibleMovie: false,
        visibleSeriesIds: [],
        seenSeriesIds: new Set<string>(),
      };
      accumulators.set(imdbId, acc);
    }
    return acc;
  };

  for (const item of items) {
    const imdbId = extractImdbIdFromProviderIds(item.ProviderIds);
    if (!imdbId) continue;

    if (item.Type === 'Movie') {
      const acc = getAcc(imdbId);
      acc.rawMovieCount += 1;
      if (!hasExcludedTag(item, excludedTagSet)) {
        acc.visibleMovie = true;
      }
    } else if (item.Type === 'Series' && typeof item.Id === 'string' && item.Id.length > 0) {
      const acc = getAcc(imdbId);
      acc.rawSeriesCount += 1;
      if (!hasExcludedTag(item, excludedTagSet) && !acc.seenSeriesIds.has(item.Id)) {
        acc.seenSeriesIds.add(item.Id);
        acc.visibleSeriesIds.push(item.Id);
      }
    }
  }

  const byImdbId = new Map<string, JellyfinIndexEntry>();
  for (const [imdbId, acc] of accumulators.entries()) {
    const suppressLocalMovie = acc.rawMovieCount > 0 && !acc.visibleMovie;
    const suppressAllLocalEpisodes = acc.rawSeriesCount > 0 && acc.visibleSeriesIds.length === 0;
    byImdbId.set(imdbId, {
      movieAvailable: acc.visibleMovie,
      seriesIds: acc.visibleSeriesIds,
      suppressLocalMovie,
      suppressAllLocalEpisodes,
    });
  }

  return { byImdbId };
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

  // Run availability checks whenever Jellyfin URL & API key are configured
  // (jellyfinEnabled controls automatic library refresh after downloads)
  if (!raw.jellyfinUrl || !raw.jellyfinApiKey) {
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
  const indexCacheKey = `${baseUrl}::index::libs=${excludedLibKey}::tags=${excludedTagKey}`;
  const unscopedCacheKey = `${baseUrl}::unscopedPresence`;
  const vfCacheKey = `${baseUrl}::virtualFolders`;

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const headers = buildJellyfinHeaders(raw.jellyfinApiKey);
  const secrets = getKnownSecrets(db);
  const indexTtlMs = options.indexTtlMs ?? options.ttlMs;
  const episodeTtlMs = options.episodeTtlMs ?? options.ttlMs;

  let jfMovieAvailable = false;
  let jfEpisodes: AvailableEpisode[] = [];
  let suppressLocalMovie = false;
  let suppressAllLocalEpisodes = false;
  const suppressedEpisodeSet = new Set<string>();

  try {
    const libraryIndex = await cache.getOrLoadLibraryIndex(
      indexCacheKey,
      async () => {
        if (excludedLibraryIdSet.size === 0) {
          const items = await fetchLibraryMediaItems(
            baseUrl,
            headers,
            fetchFn,
            timeoutMs,
            'ProviderIds,Tags,Path',
          );
          return buildLibraryIndexFromItems(items, excludedTagSet);
        }

        const gen = cache.getGeneration();
        let virtualFolders = cache.getVirtualFolders(vfCacheKey);
        if (!virtualFolders) {
          virtualFolders = await fetchJellyfinVirtualFolders(
            baseUrl,
            raw.jellyfinApiKey!,
            fetchFn,
            timeoutMs,
            secrets,
          );
          cache.setVirtualFolders(vfCacheKey, virtualFolders, indexTtlMs, gen);
        }

        const includedLibraries = virtualFolders.filter((lib) => !excludedLibraryIdSet.has(lib.id));
        const collectedItems: JellyfinItemPayload[] = [];
        for (const lib of includedLibraries) {
          const items = await fetchLibraryMediaItems(
            baseUrl,
            headers,
            fetchFn,
            timeoutMs,
            'ProviderIds,Tags,Path',
            lib.id,
          );
          collectedItems.push(...items);
        }
        return buildLibraryIndexFromItems(collectedItems, excludedTagSet);
      },
      indexTtlMs,
    );

    const entry = libraryIndex.byImdbId.get(normalizedImdbId);
    jfMovieAvailable = entry?.movieAvailable ?? false;
    suppressLocalMovie = entry?.suppressLocalMovie ?? false;
    suppressAllLocalEpisodes = entry?.suppressAllLocalEpisodes ?? false;

    const visibleSeriesIds = entry?.seriesIds ?? [];
    const visibleEpisodeKeys = new Set<string>();
    const excludedEpisodeKeys = new Set<string>();
    const rawEpisodes: AvailableEpisode[] = [];

    for (const seriesId of visibleSeriesIds) {
      const epCacheKey = `${baseUrl}::series=${seriesId}::tags=${excludedTagKey}`;
      const seriesEpResult = await cache.getOrLoadSeriesEpisodes(
        epCacheKey,
        async () => {
          const epItems = await querySeriesEpisodes(baseUrl, seriesId, headers, fetchFn, timeoutMs);
          const eps: AvailableEpisode[] = [];
          const visKeys = new Set<string>();
          const exclKeys = new Set<string>();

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
                  exclKeys.add(key);
                } else {
                  visKeys.add(key);
                  eps.push({ season, episode: e });
                }
              }
            }
          }

          return {
            episodes: mergeEpisodes(eps, []),
            suppressedEpisodeKeys: Array.from(exclKeys).filter((key) => !visKeys.has(key)),
          };
        },
        episodeTtlMs,
      );

      for (const ep of seriesEpResult.episodes) {
        visibleEpisodeKeys.add(`${ep.season}:${ep.episode}`);
        rawEpisodes.push(ep);
      }
      for (const key of seriesEpResult.suppressedEpisodeKeys) {
        excludedEpisodeKeys.add(key);
      }
    }

    jfEpisodes = mergeEpisodes(rawEpisodes, []);
    for (const key of excludedEpisodeKeys) {
      if (!visibleEpisodeKeys.has(key)) {
        suppressedEpisodeSet.add(key);
      }
    }

    // When library exclusions are active and local DB has available items not visible in included
    // libraries, verify via the cached unscoped presence index whether Jellyfin holds hidden items
    // so we never leak hidden titles back through local request_items.
    if (excludedLibraryIdSet.size > 0) {
      const needsMovieHiddenCheck =
        local.movieAvailable && !jfMovieAvailable && !suppressLocalMovie;
      const needsSeriesHiddenCheck =
        local.episodes.length > 0 && visibleSeriesIds.length === 0 && !suppressAllLocalEpisodes;

      if (needsMovieHiddenCheck || needsSeriesHiddenCheck) {
        const presence = await cache.getOrLoadUnscopedPresence(
          unscopedCacheKey,
          async () => {
            const unscopedItems = await fetchLibraryMediaItems(
              baseUrl,
              headers,
              fetchFn,
              timeoutMs,
              'ProviderIds',
            );
            const movieImdbIds = new Set<string>();
            const seriesImdbIds = new Set<string>();
            for (const item of unscopedItems) {
              const itemImdb = extractImdbIdFromProviderIds(item.ProviderIds);
              if (!itemImdb) continue;
              if (item.Type === 'Movie') {
                movieImdbIds.add(itemImdb);
              } else if (item.Type === 'Series') {
                seriesImdbIds.add(itemImdb);
              }
            }
            return { movieImdbIds, seriesImdbIds };
          },
          indexTtlMs,
        );

        if (needsMovieHiddenCheck && presence.movieImdbIds.has(normalizedImdbId)) {
          suppressLocalMovie = true;
        }
        if (needsSeriesHiddenCheck && presence.seriesImdbIds.has(normalizedImdbId)) {
          suppressAllLocalEpisodes = true;
        }
      }
    }
  } catch (err) {
    const safe = sanitizeErrorMessage(err, secrets);
    console.warn(`[jellyfin] Availability lookup failed open to local state: ${safe}`);
    return localFallback();
  }

  const effectiveLocalMovie = suppressLocalMovie ? false : local.movieAvailable;
  const effectiveLocalEpisodes = suppressAllLocalEpisodes
    ? []
    : local.episodes.filter((ep) => !suppressedEpisodeSet.has(`${ep.season}:${ep.episode}`));

  const mergedEpisodes = mergeEpisodes(jfEpisodes, effectiveLocalEpisodes);
  const movieAvailable = jfMovieAvailable || effectiveLocalMovie;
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

export async function resolveJellyfinMediaPaths(
  db: Database,
  mediaType: MediaType,
  imdbId: string,
  mediaRoots: readonly string[],
  options: JellyfinFetchOptions = {},
): Promise<ResolveJellyfinMediaPathsResult> {
  const normalizedImdbId = imdbId.trim().toLowerCase();
  const raw = getRawSettings(db);
  if (!raw.jellyfinUrl || !raw.jellyfinApiKey) {
    return { items: [] };
  }

  const secrets = getKnownSecrets(db);
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(raw.jellyfinUrl);
  } catch (err) {
    return {
      items: [],
      warning: sanitizeErrorMessage(err, secrets) || 'Invalid Jellyfin URL',
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const headers = buildJellyfinHeaders(raw.jellyfinApiKey);
  const excludedLibraryIdSet = new Set(normalizeExcludedLibraryIds(raw.jellyfinExcludedLibraryIds));
  const excludedTagSet = new Set(normalizeExcludedTags(raw.jellyfinExcludedTags));

  const mapAndValidate = (
    rawPath: string,
  ): { containerPath: string | null; pathResolved: boolean; reason?: string } => {
    const normalizedJfPath = normalizePosixPath(rawPath);
    const mapped = mapJellyfinToContainerPath(normalizedJfPath, raw.libraryRoots);
    try {
      const verified = resolveSafeMediaPath(mapped.containerPath, mediaRoots, {
        rejectSymlinkLeaf: true,
      });
      if (!existsSync(verified.resolvedPath)) {
        return {
          containerPath: null,
          pathResolved: false,
          reason: 'FILE_NOT_FOUND',
        };
      }
      return {
        containerPath: verified.resolvedPath,
        pathResolved: true,
      };
    } catch (err) {
      if (!mapped.mapped) {
        return {
          containerPath: null,
          pathResolved: false,
          reason: 'UNMAPPED_JELLYFIN_PATH',
        };
      }
      const code = err instanceof FilesystemError ? err.code : 'PATH_RESOLUTION_FAILED';
      return {
        containerPath: null,
        pathResolved: false,
        reason: code,
      };
    }
  };

  try {
    let mediaItems: JellyfinItemPayload[];
    if (excludedLibraryIdSet.size === 0) {
      mediaItems = await fetchLibraryMediaItems(
        baseUrl,
        headers,
        fetchFn,
        timeoutMs,
        'ProviderIds,Tags,Path',
      );
    } else {
      const virtualFolders = await fetchJellyfinVirtualFolders(
        baseUrl,
        raw.jellyfinApiKey,
        fetchFn,
        timeoutMs,
        secrets,
      );
      const includedLibraries = virtualFolders.filter((lib) => !excludedLibraryIdSet.has(lib.id));
      mediaItems = [];
      for (const lib of includedLibraries) {
        const libItems = await fetchLibraryMediaItems(
          baseUrl,
          headers,
          fetchFn,
          timeoutMs,
          'ProviderIds,Tags,Path',
          lib.id,
        );
        mediaItems.push(...libItems);
      }
    }

    if (mediaType === 'movie') {
      const seenKeys = new Set<string>();
      const resolvedMovies: ResolvedJellyfinMediaItem[] = [];

      for (const item of mediaItems) {
        if (item.Type !== 'Movie') continue;
        if (extractImdbIdFromProviderIds(item.ProviderIds) !== normalizedImdbId) continue;
        if (hasExcludedTag(item, excludedTagSet)) continue;
        if (typeof item.Path !== 'string' || item.Path.trim().length === 0) continue;

        const normalizedJfPath = normalizePosixPath(item.Path.trim());
        const validation = mapAndValidate(normalizedJfPath);
        const dedupeKey = validation.containerPath
          ? `path:${validation.containerPath}`
          : `jf:${normalizedJfPath}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        resolvedMovies.push({
          jellyfinItemId: typeof item.Id === 'string' && item.Id.length > 0 ? item.Id : dedupeKey,
          mediaType: 'movie',
          season: null,
          episode: null,
          jellyfinPath: normalizedJfPath,
          containerPath: validation.containerPath,
          pathResolved: validation.pathResolved,
          ...(validation.reason ? { reason: validation.reason } : {}),
        });
      }

      return { items: resolvedMovies };
    }

    const seriesIds: string[] = [];
    const seenSeriesIds = new Set<string>();
    for (const item of mediaItems) {
      if (item.Type !== 'Series') continue;
      if (extractImdbIdFromProviderIds(item.ProviderIds) !== normalizedImdbId) continue;
      if (hasExcludedTag(item, excludedTagSet)) continue;
      if (typeof item.Id !== 'string' || item.Id.length === 0 || seenSeriesIds.has(item.Id)) {
        continue;
      }
      seenSeriesIds.add(item.Id);
      seriesIds.push(item.Id);
    }

    const byPhysicalFile = new Map<string, ResolvedJellyfinMediaItem>();

    for (const seriesId of seriesIds) {
      const epItems = await querySeriesEpisodes(baseUrl, seriesId, headers, fetchFn, timeoutMs);
      for (const ep of epItems) {
        if (hasExcludedTag(ep, excludedTagSet)) continue;
        if (typeof ep.ParentIndexNumber !== 'number' || typeof ep.IndexNumber !== 'number') {
          continue;
        }
        if (typeof ep.Path !== 'string' || ep.Path.trim().length === 0) {
          continue;
        }

        const season = Math.max(0, Math.floor(ep.ParentIndexNumber));
        const startEp = Math.max(0, Math.floor(ep.IndexNumber));
        const endEp =
          typeof ep.IndexNumberEnd === 'number' && ep.IndexNumberEnd >= startEp
            ? Math.min(startEp + 20, Math.floor(ep.IndexNumberEnd))
            : startEp;

        const normalizedJfPath = normalizePosixPath(ep.Path.trim());
        const validation = mapAndValidate(normalizedJfPath);
        const dedupeKey = validation.containerPath
          ? `path:${validation.containerPath}`
          : `jf:${normalizedJfPath}`;

        const existing = byPhysicalFile.get(dedupeKey);
        if (existing) {
          const existingStart = existing.multiEpisodeRange?.start ?? existing.episode ?? startEp;
          const existingEnd = existing.multiEpisodeRange?.end ?? existing.episode ?? endEp;
          const mergedStart = Math.min(existingStart, startEp);
          const mergedEnd = Math.max(existingEnd, endEp);
          existing.episode = mergedStart;
          if (mergedEnd > mergedStart) {
            existing.multiEpisodeRange = { start: mergedStart, end: mergedEnd };
          }
          continue;
        }

        byPhysicalFile.set(dedupeKey, {
          jellyfinItemId: typeof ep.Id === 'string' && ep.Id.length > 0 ? ep.Id : dedupeKey,
          mediaType: 'series',
          season,
          episode: startEp,
          ...(endEp > startEp ? { multiEpisodeRange: { start: startEp, end: endEp } } : {}),
          jellyfinPath: normalizedJfPath,
          containerPath: validation.containerPath,
          pathResolved: validation.pathResolved,
          ...(validation.reason ? { reason: validation.reason } : {}),
        });
      }
    }

    const episodes = Array.from(byPhysicalFile.values()).sort((a, b) => {
      const seasonDiff = (a.season ?? 0) - (b.season ?? 0);
      if (seasonDiff !== 0) return seasonDiff;
      return (a.episode ?? 0) - (b.episode ?? 0);
    });

    return { items: episodes };
  } catch (err) {
    return {
      items: [],
      warning: sanitizeErrorMessage(err, secrets) || 'Failed to query Jellyfin media paths',
    };
  }
}
