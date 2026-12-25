import type { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import { getKnownSecrets, getRawSettings } from '../../routes/settings';
import { sanitizeErrorMessage } from '../../security/redact';
import {
  extractSubtitleExtensionFromFilename,
  normalizeSubtitleLanguage,
} from './naming';
import {
  SubtitleError,
  type OpenSubtitlesCredentialsCandidate,
  type SubtitleCandidateDTO,
  type SubtitleDownloadResult,
  type SubtitleProvider,
  type SubtitleProviderTestResult,
  type SubtitleQuotaInfo,
  type SubtitleSearchQuery,
} from './provider';
import { rankSubtitleCandidates } from './ranker';

export const OPENSUBTITLES_DEFAULT_BASE_URL = 'https://api.opensubtitles.com/api/v1';
export const OPENSUBTITLES_DEFAULT_USER_AGENT = 'bro-watch v1.0';
export const MAX_SUBTITLE_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_OPENSUBTITLES_TIMEOUT_MS = 15_000;

const ALLOWED_OPENSUBTITLES_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*opensubtitles\.com$/i;
const JWT_CACHE_TTL_MS = 20 * 60 * 60 * 1000;

export interface OpenSubtitlesProviderOptions {
  db: Database;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  userAgent?: string;
  timeoutMs?: number;
  maxDownloadBytes?: number;
  now?: () => number;
}

interface ResolvedOpenSubtitlesCreds {
  apiKey: string | null;
  username: string | null;
  password: string | null;
}

interface CachedJwtSession {
  credentialHash: string;
  token: string;
  baseUrl: string;
  expiresAt: number;
  userLevel?: string;
  allowedDownloads?: number;
}

interface OpenSubtitlesLoginPayload {
  token?: unknown;
  base_url?: unknown;
  user?: {
    allowed_downloads?: unknown;
    level?: unknown;
  };
}

interface OpenSubtitlesSearchItemPayload {
  attributes?: {
    language?: unknown;
    release?: unknown;
    download_count?: unknown;
    ratings?: unknown;
    from_trusted?: unknown;
    hearing_impaired?: unknown;
    foreign_parts_only?: unknown;
    ai_translated?: unknown;
    machine_translated?: unknown;
    fps?: unknown;
    uploader?: {
      name?: unknown;
    } | null;
    files?: Array<{
      file_id?: unknown;
      file_name?: unknown;
    }>;
  };
}

interface OpenSubtitlesDownloadPayload {
  link?: unknown;
  file_name?: unknown;
  remaining?: unknown;
  reset_time_utc?: unknown;
  message?: unknown;
}

interface OpenSubtitlesUserInfoPayload {
  data?: {
    allowed_downloads?: unknown;
    remaining_downloads?: unknown;
    downloads_count?: unknown;
    level?: unknown;
  };
  allowed_downloads?: unknown;
  remaining_downloads?: unknown;
  level?: unknown;
}

function hashCredentials(creds: { apiKey: string; username: string; password: string }): string {
  return crypto
    .createHash('sha256')
    .update(`${creds.apiKey}\0${creds.username}\0${creds.password}`)
    .digest('hex');
}

function normalizeOpenSubtitlesBaseUrl(rawBaseUrl: unknown, fallbackBaseUrl: string): string {
  if (typeof rawBaseUrl !== 'string' || rawBaseUrl.trim().length === 0) {
    return fallbackBaseUrl;
  }
  const trimmed = rawBaseUrl.trim();
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === 'https:' &&
      ALLOWED_OPENSUBTITLES_HOST_PATTERN.test(parsed.hostname)
    ) {
      return `${parsed.origin}/api/v1`;
    }
  } catch {
  }
  return fallbackBaseUrl;
}

function normalizeImdbNumeric(rawImdbId: string): string | null {
  const cleaned = rawImdbId.trim().toLowerCase();
  const match = cleaned.match(/^(?:tt)?(\d+)$/);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : null;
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

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SubtitleError(
        'SUBTITLE_FILE_TOO_LARGE',
        `Subtitle file exceeds maximum allowed size of ${maxBytes} bytes`,
        400,
      );
    }
  }

  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new SubtitleError(
        'SUBTITLE_FILE_TOO_LARGE',
        `Subtitle file exceeds maximum allowed size of ${maxBytes} bytes`,
        400,
      );
    }
    return Buffer.from(arr);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new SubtitleError(
          'SUBTITLE_FILE_TOO_LARGE',
          `Subtitle file exceeds maximum allowed size of ${maxBytes} bytes`,
          400,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export class OpenSubtitlesProvider implements SubtitleProvider {
  public readonly id = 'opensubtitles';

  private readonly db: Database;
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxDownloadBytes: number;
  private readonly now: () => number;

  private jwtSession: CachedJwtSession | null = null;
  private lastQuota: SubtitleQuotaInfo = {
    remaining: null,
    resetTimeUtc: null,
  };

  constructor(options: OpenSubtitlesProviderOptions) {
    this.db = options.db;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? OPENSUBTITLES_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.userAgent = options.userAgent ?? OPENSUBTITLES_DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENSUBTITLES_TIMEOUT_MS;
    this.maxDownloadBytes = options.maxDownloadBytes ?? MAX_SUBTITLE_DOWNLOAD_BYTES;
    this.now = options.now ?? (() => Date.now());
  }

  invalidateAuthCache(): void {
    this.jwtSession = null;
  }

  getLastKnownQuota(): SubtitleQuotaInfo {
    return { ...this.lastQuota };
  }

  private resolveSavedCredentials(): ResolvedOpenSubtitlesCreds {
    const raw = getRawSettings(this.db);
    return {
      apiKey: raw.opensubtitlesApiKey,
      username: raw.opensubtitlesUsername,
      password: raw.opensubtitlesPassword,
    };
  }

  private resolveCandidateCredentials(
    candidate?: OpenSubtitlesCredentialsCandidate,
  ): ResolvedOpenSubtitlesCreds {
    const saved = this.resolveSavedCredentials();
    if (!candidate) return saved;

    let apiKey = saved.apiKey;
    if (candidate.clearOpensubtitlesApiKey) {
      apiKey = null;
    } else if (
      typeof candidate.opensubtitlesApiKey === 'string' &&
      candidate.opensubtitlesApiKey.trim().length > 0
    ) {
      apiKey = candidate.opensubtitlesApiKey.trim();
    }

    let username = saved.username;
    if (candidate.opensubtitlesUsername !== undefined) {
      if (
        candidate.opensubtitlesUsername === null ||
        candidate.opensubtitlesUsername.trim().length === 0
      ) {
        username = null;
      } else {
        username = candidate.opensubtitlesUsername.trim();
      }
    }

    let password = saved.password;
    if (candidate.clearOpensubtitlesPassword) {
      password = null;
    } else if (
      typeof candidate.opensubtitlesPassword === 'string' &&
      candidate.opensubtitlesPassword.trim().length > 0
    ) {
      password = candidate.opensubtitlesPassword.trim();
    }

    return { apiKey, username, password };
  }

  private buildHeaders(
    apiKey: string,
    options?: { token?: string; jsonBody?: boolean },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Api-Key': apiKey,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
    if (options?.jsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (options?.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    return headers;
  }

  private collectSecrets(extra: Array<string | null | undefined> = []): string[] {
    const secrets = [...getKnownSecrets(this.db)];
    if (this.jwtSession?.token) {
      secrets.push(this.jwtSession.token);
    }
    for (const item of extra) {
      if (item && item.trim().length > 0) {
        secrets.push(item.trim());
      }
    }
    return secrets;
  }

  private async performLogin(
    creds: { apiKey: string; username: string; password: string },
    extraSecrets: string[],
  ): Promise<{
    token: string;
    baseUrl: string;
    userLevel?: string;
    allowedDownloads?: number;
  }> {
    let res: Response;
    try {
      res = await fetchWithTimeout(
        this.fetchFn,
        `${this.baseUrl}/login`,
        {
          method: 'POST',
          headers: this.buildHeaders(creds.apiKey, { jsonBody: true }),
          body: JSON.stringify({
            username: creds.username,
            password: creds.password,
          }),
        },
        this.timeoutMs,
      );
    } catch (err) {
      throw new SubtitleError(
        'OPENSUBTITLES_UNREACHABLE',
        sanitizeErrorMessage(err, this.collectSecrets(extraSecrets)) ||
          'Failed to connect to OpenSubtitles login endpoint',
        502,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new SubtitleError(
        'OPENSUBTITLES_AUTH_FAILED',
        `OpenSubtitles authentication failed (HTTP ${res.status})`,
        res.status,
      );
    }
    if (res.status === 429) {
      throw new SubtitleError(
        'OPENSUBTITLES_RATE_LIMITED',
        'OpenSubtitles rate limit exceeded during login',
        429,
      );
    }
    if (!res.ok) {
      throw new SubtitleError(
        'OPENSUBTITLES_UPSTREAM_ERROR',
        `OpenSubtitles login returned HTTP ${res.status}`,
        502,
      );
    }

    const data = (await res.json()) as OpenSubtitlesLoginPayload;
    if (typeof data.token !== 'string' || data.token.trim().length === 0) {
      throw new SubtitleError(
        'OPENSUBTITLES_INVALID_RESPONSE',
        'OpenSubtitles login response did not include a JWT token',
        502,
      );
    }

    return {
      token: data.token.trim(),
      baseUrl: normalizeOpenSubtitlesBaseUrl(data.base_url, this.baseUrl),
      userLevel:
        typeof data.user?.level === 'string' && data.user.level.trim().length > 0
          ? data.user.level.trim()
          : undefined,
      allowedDownloads:
        typeof data.user?.allowed_downloads === 'number' &&
        Number.isFinite(data.user.allowed_downloads)
          ? data.user.allowed_downloads
          : undefined,
    };
  }

  private async getOrLoginSession(
    creds: ResolvedOpenSubtitlesCreds,
    forceRefresh = false,
  ): Promise<{ token?: string; baseUrl: string }> {
    if (!creds.apiKey || !creds.username || !creds.password) {
      return { baseUrl: this.baseUrl };
    }

    const hash = hashCredentials({
      apiKey: creds.apiKey,
      username: creds.username,
      password: creds.password,
    });
    const now = this.now();

    if (
      !forceRefresh &&
      this.jwtSession &&
      this.jwtSession.credentialHash === hash &&
      this.jwtSession.expiresAt > now
    ) {
      return {
        token: this.jwtSession.token,
        baseUrl: this.jwtSession.baseUrl,
      };
    }

    const loginResult = await this.performLogin(
      {
        apiKey: creds.apiKey,
        username: creds.username,
        password: creds.password,
      },
      [creds.apiKey, creds.password],
    );

    this.jwtSession = {
      credentialHash: hash,
      token: loginResult.token,
      baseUrl: loginResult.baseUrl,
      expiresAt: now + JWT_CACHE_TTL_MS,
      userLevel: loginResult.userLevel,
      allowedDownloads: loginResult.allowedDownloads,
    };

    return {
      token: loginResult.token,
      baseUrl: loginResult.baseUrl,
    };
  }

  async search(query: SubtitleSearchQuery): Promise<SubtitleCandidateDTO[]> {
    const creds = this.resolveSavedCredentials();
    if (!creds.apiKey) {
      throw new SubtitleError(
        'OPENSUBTITLES_NOT_CONFIGURED',
        'OpenSubtitles API key is not configured',
        400,
      );
    }

    const matchImdb = query.matchImdb !== false;
    const params = new URLSearchParams();

    if (matchImdb && query.imdbId) {
      const numericImdb = normalizeImdbNumeric(query.imdbId);
      if (!numericImdb) {
        throw new SubtitleError('INVALID_IMDB_ID', 'Invalid IMDb ID format', 400);
      }
      if (query.mediaType === 'series') {
        params.set('parent_imdb_id', numericImdb);
      } else {
        params.set('imdb_id', numericImdb);
      }
    }

    if (query.mediaType === 'series') {
      if (typeof query.season === 'number' && Number.isInteger(query.season) && query.season >= 0) {
        params.set('season_number', String(query.season));
      }
      if (typeof query.episode === 'number' && Number.isInteger(query.episode) && query.episode >= 0) {
        params.set('episode_number', String(query.episode));
      }
    }

    const trimmedQuery = query.query?.trim() ?? '';
    if (trimmedQuery.length > 0) {
      params.set('query', trimmedQuery);
    }

    if (!params.has('imdb_id') && !params.has('parent_imdb_id') && !params.has('query')) {
      throw new SubtitleError(
        'SUBTITLE_SEARCH_QUERY_REQUIRED',
        'Either an IMDb ID or a search query is required',
        400,
      );
    }

    const normalizedLangs = query.languages
      .map((lang) => normalizeSubtitleLanguage(lang))
      .filter((lang): lang is string => lang !== null);
    if (normalizedLangs.length > 0) {
      params.set('languages', Array.from(new Set(normalizedLangs)).join(','));
    }

    const url = `${this.baseUrl}/subtitles?${params.toString()}`;
    const secrets = this.collectSecrets([creds.apiKey]);

    let res: Response;
    try {
      res = await fetchWithTimeout(
        this.fetchFn,
        url,
        {
          method: 'GET',
          headers: this.buildHeaders(creds.apiKey),
        },
        this.timeoutMs,
      );
    } catch (err) {
      throw new SubtitleError(
        'OPENSUBTITLES_UNREACHABLE',
        sanitizeErrorMessage(err, secrets) || 'Failed to query OpenSubtitles',
        502,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new SubtitleError(
        'OPENSUBTITLES_AUTH_FAILED',
        `OpenSubtitles rejected the request (HTTP ${res.status})`,
        res.status,
      );
    }
    if (res.status === 429) {
      throw new SubtitleError(
        'OPENSUBTITLES_RATE_LIMITED',
        'OpenSubtitles rate limit exceeded; please retry shortly',
        429,
      );
    }
    if (!res.ok) {
      throw new SubtitleError(
        'OPENSUBTITLES_UPSTREAM_ERROR',
        `OpenSubtitles search returned HTTP ${res.status}`,
        502,
      );
    }

    const payload = (await res.json()) as { data?: unknown };
    const rawItems = Array.isArray(payload.data)
      ? (payload.data as OpenSubtitlesSearchItemPayload[])
      : [];

    const seenFileIds = new Set<string>();
    const parsedCandidates: Array<Omit<SubtitleCandidateDTO, 'matchScore' | 'bestMatch'>> = [];

    for (const item of rawItems) {
      const attrs = item?.attributes;
      if (!attrs || typeof attrs !== 'object') continue;

      const rawLang = typeof attrs.language === 'string' ? attrs.language : '';
      const language = normalizeSubtitleLanguage(rawLang);
      if (!language) continue;

      const files = Array.isArray(attrs.files) ? attrs.files : [];
      for (const file of files) {
        const rawFileId = file?.file_id;
        if (
          (typeof rawFileId !== 'number' && typeof rawFileId !== 'string') ||
          String(rawFileId).trim().length === 0
        ) {
          continue;
        }
        const providerFileId = String(rawFileId).trim();
        if (seenFileIds.has(providerFileId)) continue;

        const fileName =
          typeof file?.file_name === 'string' && file.file_name.trim().length > 0
            ? file.file_name.trim()
            : `${providerFileId}.srt`;
        const extension = extractSubtitleExtensionFromFilename(fileName) ?? '.srt';
        const release =
          typeof attrs.release === 'string' && attrs.release.trim().length > 0
            ? attrs.release.trim()
            : fileName;

        seenFileIds.add(providerFileId);
        parsedCandidates.push({
          provider: this.id,
          providerFileId,
          fileName,
          release,
          language,
          extension,
          downloadCount:
            typeof attrs.download_count === 'number' && Number.isFinite(attrs.download_count)
              ? Math.max(0, Math.floor(attrs.download_count))
              : 0,
          rating:
            typeof attrs.ratings === 'number' && Number.isFinite(attrs.ratings)
              ? attrs.ratings
              : 0,
          fromTrusted: attrs.from_trusted === true,
          hearingImpaired: attrs.hearing_impaired === true,
          foreignPartsOnly: attrs.foreign_parts_only === true,
          aiTranslated: attrs.ai_translated === true,
          machineTranslated: attrs.machine_translated === true,
          fps: typeof attrs.fps === 'number' && Number.isFinite(attrs.fps) ? attrs.fps : null,
          uploader:
            typeof attrs.uploader?.name === 'string' && attrs.uploader.name.trim().length > 0
              ? attrs.uploader.name.trim()
              : null,
        });
      }
    }

    return rankSubtitleCandidates(parsedCandidates, query.videoFilename);
  }

  async downloadFile(fileId: string): Promise<SubtitleDownloadResult> {
    const creds = this.resolveSavedCredentials();
    if (!creds.apiKey) {
      throw new SubtitleError(
        'OPENSUBTITLES_NOT_CONFIGURED',
        'OpenSubtitles API key is not configured',
        400,
      );
    }

    const trimmedFileId = String(fileId).trim();
    if (!/^\d+$/.test(trimmedFileId)) {
      throw new SubtitleError('INVALID_FILE_ID', 'OpenSubtitles file ID must be numeric', 400);
    }
    const numericFileId = Number(trimmedFileId);
    const hasAccountLogin = Boolean(creds.username && creds.password);

    const requestDownloadLink = async (forceRefresh: boolean): Promise<Response> => {
      const session = await this.getOrLoginSession(creds, forceRefresh);
      const secrets = this.collectSecrets([creds.apiKey, creds.password, session.token]);
      try {
        return await fetchWithTimeout(
          this.fetchFn,
          `${session.baseUrl}/download`,
          {
            method: 'POST',
            headers: this.buildHeaders(creds.apiKey!, {
              token: session.token,
              jsonBody: true,
            }),
            body: JSON.stringify({ file_id: numericFileId }),
          },
          this.timeoutMs,
        );
      } catch (err) {
        throw new SubtitleError(
          'OPENSUBTITLES_UNREACHABLE',
          sanitizeErrorMessage(err, secrets) || 'Failed to request subtitle download link',
          502,
        );
      }
    };

    let res = await requestDownloadLink(false);
    if (res.status === 401 && hasAccountLogin) {
      this.invalidateAuthCache();
      res = await requestDownloadLink(true);
    }

    const secrets = this.collectSecrets([creds.apiKey, creds.password]);

    if (res.status === 406) {
      let remaining: number | null = 0;
      let resetTimeUtc: string | null = null;
      let message = 'OpenSubtitles daily download quota exceeded';
      try {
        const errPayload = (await res.json()) as OpenSubtitlesDownloadPayload;
        if (typeof errPayload.remaining === 'number') remaining = errPayload.remaining;
        if (typeof errPayload.reset_time_utc === 'string') resetTimeUtc = errPayload.reset_time_utc;
        if (typeof errPayload.message === 'string' && errPayload.message.trim().length > 0) {
          message = sanitizeErrorMessage(errPayload.message, secrets);
        }
      } catch {
      }
      this.lastQuota = {
        ...this.lastQuota,
        remaining,
        resetTimeUtc,
      };
      throw new SubtitleError('OPENSUBTITLES_QUOTA_EXCEEDED', message, 406, {
        remaining,
        resetTimeUtc,
      });
    }

    if (res.status === 429) {
      throw new SubtitleError(
        'OPENSUBTITLES_RATE_LIMITED',
        'OpenSubtitles rate limit exceeded; please retry shortly',
        429,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new SubtitleError(
        'OPENSUBTITLES_AUTH_FAILED',
        `OpenSubtitles rejected download request (HTTP ${res.status})`,
        res.status,
      );
    }

    if (!res.ok) {
      throw new SubtitleError(
        'OPENSUBTITLES_UPSTREAM_ERROR',
        `OpenSubtitles download endpoint returned HTTP ${res.status}`,
        502,
      );
    }

    const payload = (await res.json()) as OpenSubtitlesDownloadPayload;
    const remaining =
      typeof payload.remaining === 'number' && Number.isFinite(payload.remaining)
        ? payload.remaining
        : null;
    const resetTimeUtc =
      typeof payload.reset_time_utc === 'string' && payload.reset_time_utc.trim().length > 0
        ? payload.reset_time_utc.trim()
        : null;

    this.lastQuota = {
      ...this.lastQuota,
      remaining,
      resetTimeUtc,
    };

    if (typeof payload.link !== 'string' || payload.link.trim().length === 0) {
      if (remaining === 0) {
        throw new SubtitleError(
          'OPENSUBTITLES_QUOTA_EXCEEDED',
          'OpenSubtitles daily download quota exceeded',
          406,
          { remaining, resetTimeUtc },
        );
      }
      throw new SubtitleError(
        'OPENSUBTITLES_INVALID_RESPONSE',
        'OpenSubtitles did not return a download link',
        502,
      );
    }

    let downloadUrl: URL;
    try {
      downloadUrl = new URL(payload.link.trim());
    } catch {
      throw new SubtitleError(
        'OPENSUBTITLES_INVALID_RESPONSE',
        'OpenSubtitles returned an invalid download URL',
        502,
      );
    }
    if (downloadUrl.protocol !== 'http:' && downloadUrl.protocol !== 'https:') {
      throw new SubtitleError(
        'OPENSUBTITLES_INVALID_RESPONSE',
        'OpenSubtitles download URL must use http:// or https://',
        502,
      );
    }

    const fileName =
      typeof payload.file_name === 'string' && payload.file_name.trim().length > 0
        ? payload.file_name.trim()
        : decodeURIComponent(downloadUrl.pathname.split('/').pop() ?? `${trimmedFileId}.srt`);

    const extension =
      extractSubtitleExtensionFromFilename(fileName) ??
      extractSubtitleExtensionFromFilename(downloadUrl.pathname);

    if (!extension) {
      throw new SubtitleError(
        'DISALLOWED_SUBTITLE_EXTENSION',
        `Subtitle file "${fileName}" does not have an allowed extension`,
        400,
      );
    }

    let fileRes: Response;
    try {
      fileRes = await fetchWithTimeout(
        this.fetchFn,
        downloadUrl.toString(),
        {
          method: 'GET',
          headers: {
            'User-Agent': this.userAgent,
          },
        },
        this.timeoutMs,
      );
    } catch (err) {
      throw new SubtitleError(
        'SUBTITLE_DOWNLOAD_FAILED',
        sanitizeErrorMessage(err, secrets) || 'Failed to download subtitle file',
        502,
      );
    }

    if (!fileRes.ok) {
      throw new SubtitleError(
        'SUBTITLE_DOWNLOAD_FAILED',
        `Subtitle file download returned HTTP ${fileRes.status}`,
        502,
      );
    }

    const bytes = await readResponseBytesWithLimit(fileRes, this.maxDownloadBytes);
    if (bytes.byteLength === 0) {
      throw new SubtitleError('SUBTITLE_EMPTY_FILE', 'Downloaded subtitle file is empty', 502);
    }

    return {
      provider: this.id,
      providerFileId: trimmedFileId,
      fileName,
      extension,
      bytes,
      quota: {
        remaining,
        resetTimeUtc,
        allowedDownloads: this.jwtSession?.allowedDownloads ?? null,
        userLevel: this.jwtSession?.userLevel ?? null,
      },
    };
  }

  async testConnection(
    candidate?: OpenSubtitlesCredentialsCandidate,
  ): Promise<SubtitleProviderTestResult> {
    const resolved = this.resolveCandidateCredentials(candidate);
    const secrets = this.collectSecrets([
      candidate?.opensubtitlesApiKey,
      candidate?.opensubtitlesPassword,
      resolved.apiKey,
      resolved.password,
    ]);

    if (!resolved.apiKey) {
      return { ok: false, error: 'OpenSubtitles API key is not configured' };
    }

    const hasUser = Boolean(resolved.username);
    const hasPass = Boolean(resolved.password);
    if (hasUser !== hasPass) {
      return {
        ok: false,
        error: 'Both OpenSubtitles username and password are required for account login',
      };
    }

    if (hasUser && hasPass) {
      try {
        const login = await this.performLogin(
          {
            apiKey: resolved.apiKey,
            username: resolved.username!,
            password: resolved.password!,
          },
          secrets,
        );

        let remaining: number | undefined;
        let allowedDownloads = login.allowedDownloads;
        let userLevel = login.userLevel;

        try {
          const infoRes = await fetchWithTimeout(
            this.fetchFn,
            `${login.baseUrl}/infos/user`,
            {
              method: 'GET',
              headers: this.buildHeaders(resolved.apiKey, { token: login.token }),
            },
            this.timeoutMs,
          );
          if (infoRes.ok) {
            const infoPayload = (await infoRes.json()) as OpenSubtitlesUserInfoPayload;
            const infoData = infoPayload.data ?? infoPayload;
            if (typeof infoData.allowed_downloads === 'number') {
              allowedDownloads = infoData.allowed_downloads;
            }
            if (typeof infoData.remaining_downloads === 'number') {
              remaining = infoData.remaining_downloads;
            } else if (
              typeof allowedDownloads === 'number' &&
              typeof infoPayload.data?.downloads_count === 'number'
            ) {
              remaining = Math.max(0, allowedDownloads - infoPayload.data.downloads_count);
            }
            if (typeof infoData.level === 'string' && infoData.level.trim().length > 0) {
              userLevel = infoData.level.trim();
            }
          }
        } catch {
        }

        return {
          ok: true,
          authenticated: true,
          ...(remaining !== undefined ? { remaining } : {}),
          ...(allowedDownloads !== undefined ? { allowedDownloads } : {}),
          ...(userLevel !== undefined ? { userLevel } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          authenticated: false,
          error: sanitizeErrorMessage(err, secrets) || 'Failed to authenticate with OpenSubtitles',
        };
      }
    }

    try {
      const res = await fetchWithTimeout(
        this.fetchFn,
        `${this.baseUrl}/infos/languages`,
        {
          method: 'GET',
          headers: this.buildHeaders(resolved.apiKey),
        },
        this.timeoutMs,
      );

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          authenticated: false,
          error: `OpenSubtitles rejected API key (HTTP ${res.status})`,
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          authenticated: false,
          error: 'OpenSubtitles rate limit exceeded',
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          authenticated: false,
          error: `OpenSubtitles returned HTTP ${res.status}`,
        };
      }

      return {
        ok: true,
        authenticated: false,
      };
    } catch (err) {
      return {
        ok: false,
        authenticated: false,
        error: sanitizeErrorMessage(err, secrets) || 'Failed to connect to OpenSubtitles',
      };
    }
  }
}
