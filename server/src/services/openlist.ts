import type { Database } from 'bun:sqlite';
import path from 'node:path';
import type { AppConfig } from '../config';
import {
  getKnownSecrets,
  getRawSettings,
  normalizeOpenListUrl,
  type OpenListDownloadMode,
} from '../routes/settings';
import { sanitizeErrorMessage } from '../security/redact';
import { validateProxyHeaders } from './aria2';
import { ALLOWED_MEDIA_EXTENSIONS } from './media-validator';
import { ALLOWED_SUBTITLE_EXTENSIONS } from './subtitles/naming';

export const DEFAULT_OPENLIST_TIMEOUT_MS = 15_000;

export type OpenListEntryRole = 'directory' | 'video' | 'subtitle' | 'uncategorized';

export class OpenListError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 401 | 403 | 404 | 502;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 401 | 403 | 404 | 502 = 502,
  ) {
    super(message);
    this.name = 'OpenListError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface OpenListDriveDTO {
  name: string;
  path: string;
}

export interface OpenListTestResult {
  ok: boolean;
  drives?: OpenListDriveDTO[];
  error?: string;
}

export interface OpenListEntryDTO {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string | null;
  extension: string | null;
  detectedRole: OpenListEntryRole;
}

export interface OpenListListResult {
  path: string;
  parentPath: string | null;
  total: number;
  entries: OpenListEntryDTO[];
}

export interface OpenListResolvedTarget {
  url: string;
  headers: Record<string, string>;
  filename: string;
  sizeBytes: number | null;
  mode: OpenListDownloadMode;
  canonicalPath: string;
}

export interface OpenListTestOverrides {
  openlistUrl?: string | null;
  openlistToken?: string | null;
  clearOpenlistToken?: boolean;
}

export interface OpenListServiceOptions {
  db: Database;
  config?: AppConfig;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

interface RawOpenListItem {
  name?: unknown;
  size?: unknown;
  is_dir?: unknown;
  modified?: unknown;
  sign?: unknown;
  raw_url?: unknown;
  header?: unknown;
}

interface RawOpenListResponse<T> {
  code?: unknown;
  message?: unknown;
  data?: T | null;
}

interface RawOpenListListData {
  content?: RawOpenListItem[] | null;
  total?: unknown;
}

const CONTROL_OR_BACKSLASH_PATTERN = /[\x00-\x1f\x7f\\]/;

export function normalizeOpenListPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new OpenListError('INVALID_OPENLIST_PATH', 'OpenList path is required', 400);
  }
  if (!rawPath.startsWith('/')) {
    throw new OpenListError('INVALID_OPENLIST_PATH', 'OpenList path must start with "/"', 400);
  }
  if (CONTROL_OR_BACKSLASH_PATTERN.test(rawPath)) {
    throw new OpenListError(
      'INVALID_OPENLIST_PATH',
      'OpenList path contains forbidden control characters or backslashes',
      400,
    );
  }
  const rawSegments = rawPath.split('/');
  for (const seg of rawSegments) {
    if (seg === '..' || seg === '.') {
      throw new OpenListError(
        'INVALID_OPENLIST_PATH',
        'OpenList path must not contain traversal segments',
        400,
      );
    }
  }

  const normalized = path.posix.normalize(rawPath);
  if (!normalized.startsWith('/')) {
    throw new OpenListError('INVALID_OPENLIST_PATH', 'Invalid OpenList path', 400);
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function encodeOpenListUrlPath(canonicalPath: string): string {
  const normalized = normalizeOpenListPath(canonicalPath);
  if (normalized === '/') return '/';
  const segments = normalized.split('/').slice(1);
  return `/${segments.map((seg) => encodeURIComponent(seg)).join('/')}`;
}

export function detectOpenListEntryRole(
  name: string,
  isDir: boolean,
): { extension: string | null; detectedRole: OpenListEntryRole } {
  if (isDir) {
    return { extension: null, detectedRole: 'directory' };
  }
  const ext = path.posix.extname(name).toLowerCase();
  const extension = ext.length > 0 ? ext : null;
  if (extension && ALLOWED_MEDIA_EXTENSIONS.has(extension)) {
    return { extension, detectedRole: 'video' };
  }
  if (extension && ALLOWED_SUBTITLE_EXTENSIONS.has(extension)) {
    return { extension, detectedRole: 'subtitle' };
  }
  return { extension, detectedRole: 'uncategorized' };
}

function normalizeOpenListHeaders(rawHeader: unknown): Record<string, string> {
  if (!rawHeader || typeof rawHeader !== 'object' || Array.isArray(rawHeader)) {
    return {};
  }
  const flattened: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeader as Record<string, unknown>)) {
    if (typeof value === 'string') {
      flattened[key] = value;
    } else if (Array.isArray(value)) {
      const strings = value.filter((item): item is string => typeof item === 'string');
      if (strings.length > 0) {
        flattened[key] = strings.join(', ');
      }
    }
  }
  try {
    return validateProxyHeaders(flattened);
  } catch {
    // Strip any forbidden hop-by-hop headers returned by OpenList storage drivers
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(flattened)) {
      try {
        Object.assign(safe, validateProxyHeaders({ [key]: value }));
      } catch {
        // Ignore single unsafe header
      }
    }
    return safe;
  }
}

export class OpenListService {
  private readonly db: Database;
  private readonly config?: AppConfig;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenListServiceOptions) {
    this.db = options.db;
    this.config = options.config;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENLIST_TIMEOUT_MS;
  }

  private collectSecrets(extra?: Iterable<string | null | undefined>): string[] {
    const secrets = getKnownSecrets(this.db, this.config);
    if (extra) {
      for (const s of extra) {
        if (s) secrets.push(s);
      }
    }
    return secrets;
  }

  private async postJson<T>(
    baseUrl: string,
    endpoint: string,
    body: Record<string, unknown>,
    token: string | null,
    extraSecrets?: Iterable<string | null | undefined>,
  ): Promise<T> {
    const url = `${baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (token) {
      headers.Authorization = token;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const secrets = this.collectSecrets([token, ...(extraSecrets ? Array.from(extraSecrets) : [])]);

    try {
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new OpenListError(
          'OPENLIST_AUTH_FAILED',
          `OpenList authentication failed (HTTP ${response.status})`,
          502,
        );
      }

      if (response.status === 404) {
        throw new OpenListError('OPENLIST_NOT_FOUND', 'OpenList endpoint or path not found', 404);
      }

      if (!response.ok) {
        throw new OpenListError(
          'OPENLIST_UNAVAILABLE',
          `OpenList returned HTTP ${response.status}`,
          502,
        );
      }

      let payload: RawOpenListResponse<T>;
      try {
        payload = (await response.json()) as RawOpenListResponse<T>;
      } catch {
        throw new OpenListError('OPENLIST_UNAVAILABLE', 'OpenList returned invalid JSON', 502);
      }

      const apiCode = typeof payload.code === 'number' ? payload.code : 200;
      const apiMessage =
        typeof payload.message === 'string' && payload.message.trim().length > 0
          ? sanitizeErrorMessage(payload.message, secrets)
          : 'OpenList request failed';

      if (apiCode === 401 || apiCode === 403) {
        throw new OpenListError('OPENLIST_AUTH_FAILED', apiMessage, 502);
      }
      if (apiCode === 404 || /object not found|path not found/i.test(apiMessage)) {
        throw new OpenListError('OPENLIST_NOT_FOUND', apiMessage, 404);
      }
      if (apiCode !== 200) {
        throw new OpenListError('OPENLIST_UNAVAILABLE', apiMessage, 502);
      }

      if (payload.data === undefined || payload.data === null) {
        throw new OpenListError('OPENLIST_UNAVAILABLE', 'OpenList returned empty data', 502);
      }

      return payload.data;
    } catch (err) {
      if (err instanceof OpenListError) {
        throw err;
      }
      const safeMessage =
        sanitizeErrorMessage(err, secrets) || 'Failed to communicate with OpenList';
      throw new OpenListError('OPENLIST_UNAVAILABLE', safeMessage, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection(overrides: OpenListTestOverrides = {}): Promise<OpenListTestResult> {
    const raw = getRawSettings(this.db);

    let effectiveUrl: string | null = raw.openlistUrl;
    if (overrides.openlistUrl !== undefined) {
      if (overrides.openlistUrl === null || overrides.openlistUrl.trim() === '') {
        effectiveUrl = null;
      } else {
        effectiveUrl = normalizeOpenListUrl(overrides.openlistUrl);
        if (!effectiveUrl) {
          return {
            ok: false,
            error: 'OpenList URL must be a valid http:// or https:// address',
          };
        }
      }
    }

    if (!effectiveUrl) {
      return { ok: false, error: 'OpenList URL is not configured' };
    }

    let effectiveToken: string | null = raw.openlistToken;
    if (overrides.clearOpenlistToken) {
      effectiveToken = null;
    } else if (
      typeof overrides.openlistToken === 'string' &&
      overrides.openlistToken.trim().length > 0
    ) {
      effectiveToken = overrides.openlistToken.trim();
    }

    const extraSecrets = [effectiveToken];

    try {
      const data = await this.postJson<RawOpenListListData>(
        effectiveUrl,
        '/api/fs/list',
        { path: '/', page: 1, per_page: 100, refresh: false },
        effectiveToken,
        extraSecrets,
      );

      const content = Array.isArray(data.content) ? data.content : [];
      const drives: OpenListDriveDTO[] = [];
      for (const item of content) {
        if (typeof item.name !== 'string' || !item.name.trim()) continue;
        if (item.is_dir !== true) continue;
        const cleanName = item.name.trim();
        if (cleanName.includes('/') || cleanName.includes('\\') || cleanName === '..') continue;
        drives.push({
          name: cleanName,
          path: `/${cleanName}`,
        });
      }

      drives.sort((a, b) => a.name.localeCompare(b.name));
      return { ok: true, drives };
    } catch (err) {
      const safeError =
        sanitizeErrorMessage(err, this.collectSecrets(extraSecrets)) ||
        'OpenList connection test failed';
      return { ok: false, error: safeError };
    }
  }

  async listDirectory(input: {
    path: string;
    refresh?: boolean;
    page?: number;
    perPage?: number;
  }): Promise<OpenListListResult> {
    const raw = getRawSettings(this.db);
    if (!raw.openlistUrl) {
      throw new OpenListError(
        'OPENLIST_NOT_CONFIGURED',
        'OpenList integration is not enabled or configured',
        400,
      );
    }
    if (!raw.openlistEnabled) {
      throw new OpenListError(
        'PROVIDER_DISABLED',
        'OpenList provider is disabled',
        400,
      );
    }

    const canonicalPath = normalizeOpenListPath(input.path);
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const perPage = Math.max(1, Math.min(500, Math.floor(input.perPage ?? 200)));
    const refresh = input.refresh === true;

    const data = await this.postJson<RawOpenListListData>(
      raw.openlistUrl,
      '/api/fs/list',
      {
        path: canonicalPath,
        page,
        per_page: perPage,
        refresh,
      },
      raw.openlistToken,
    );

    const content = Array.isArray(data.content) ? data.content : [];
    const entries: OpenListEntryDTO[] = [];

    for (const item of content) {
      if (typeof item.name !== 'string' || item.name.length === 0) continue;
      if (item.name.includes('/') || item.name.includes('\\') || item.name === '..' || item.name === '.') {
        continue;
      }

      const isDir = item.is_dir === true;
      const entryPath = canonicalPath === '/' ? `/${item.name}` : `${canonicalPath}/${item.name}`;
      const sizeBytes =
        typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? Math.floor(item.size)
          : 0;
      const modifiedAt =
        typeof item.modified === 'string' && item.modified.trim().length > 0
          ? item.modified.trim()
          : null;
      const { extension, detectedRole } = detectOpenListEntryRole(item.name, isDir);

      // Security invariant: never return raw_url or sign to clients
      entries.push({
        name: item.name,
        path: entryPath,
        isDir,
        sizeBytes,
        modifiedAt,
        extension,
        detectedRole,
      });
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const total =
      typeof data.total === 'number' && Number.isFinite(data.total) && data.total >= 0
        ? Math.floor(data.total)
        : entries.length;
    const parentPath = canonicalPath === '/' ? null : path.posix.dirname(canonicalPath);

    return {
      path: canonicalPath,
      parentPath,
      total,
      entries,
    };
  }

  async resolveDownloadTarget(
    rawPath: string,
    options?: { allowWhenDisabled?: boolean },
  ): Promise<OpenListResolvedTarget> {
    const raw = getRawSettings(this.db);
    if (!raw.openlistUrl) {
      throw new OpenListError(
        'OPENLIST_NOT_CONFIGURED',
        'OpenList integration is not enabled or configured',
        400,
      );
    }
    if (!options?.allowWhenDisabled && !raw.openlistEnabled) {
      throw new OpenListError(
        'PROVIDER_DISABLED',
        'OpenList provider is disabled',
        400,
      );
    }

    const canonicalPath = normalizeOpenListPath(rawPath);
    if (canonicalPath === '/') {
      throw new OpenListError(
        'INVALID_OPENLIST_PATH',
        'OpenList download path must refer to a file, not root directory',
        400,
      );
    }

    const data = await this.postJson<RawOpenListItem>(
      raw.openlistUrl,
      '/api/fs/get',
      { path: canonicalPath },
      raw.openlistToken,
    );

    if (data.is_dir === true) {
      throw new OpenListError(
        'INVALID_OPENLIST_PATH',
        'OpenList download path refers to a directory',
        400,
      );
    }

    const filename =
      typeof data.name === 'string' && data.name.trim().length > 0
        ? data.name.trim()
        : path.posix.basename(canonicalPath);
    const sizeBytes =
      typeof data.size === 'number' && Number.isFinite(data.size) && data.size > 0
        ? Math.floor(data.size)
        : null;
    const mode: OpenListDownloadMode = raw.openlistDownloadMode;

    if (mode === 'direct') {
      const rawUrl = typeof data.raw_url === 'string' ? data.raw_url.trim() : '';
      let parsed: URL | null = null;
      try {
        parsed = new URL(rawUrl);
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw new OpenListError(
          'OPENLIST_DIRECT_URL_UNAVAILABLE',
          'OpenList did not return a valid HTTP(S) direct download URL',
          502,
        );
      }
      const headers = normalizeOpenListHeaders(data.header);
      return {
        url: rawUrl,
        headers,
        filename,
        sizeBytes,
        mode,
        canonicalPath,
      };
    }

    const encodedPath = encodeOpenListUrlPath(canonicalPath);
    const sign = typeof data.sign === 'string' && data.sign.trim().length > 0 ? data.sign.trim() : '';
    const proxyUrl = sign
      ? `${raw.openlistUrl}/p${encodedPath}?sign=${encodeURIComponent(sign)}`
      : `${raw.openlistUrl}/p${encodedPath}`;

    return {
      url: proxyUrl,
      headers: {},
      filename,
      sizeBytes,
      mode,
      canonicalPath,
    };
  }
}
