import { sanitizeErrorMessage } from '../security/redact';

export const DEFAULT_REDIRECT_RESOLVE_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_REDIRECT_HOPS = 10;
export const MIN_RETRY_AFTER_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 300_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
]);

export class DownloadRateLimitError extends Error {
  readonly statusCode = 429;
  readonly host: string;
  readonly retryAfterMs: number | null;

  constructor(host: string, retryAfterMs: number | null, message?: string) {
    super(
      message ??
        `Upstream rate limit (HTTP 429) from ${host}${
          retryAfterMs !== null ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)` : ''
        }`,
    );
    this.name = 'DownloadRateLimitError';
    this.host = host;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ResolveDownloadUrlOptions {
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  now?: () => number;
  secrets?: Iterable<string | null | undefined>;
}

export interface ResolvedDownloadTarget {
  url: string;
  headers: Record<string, string>;
  hops: number;
  redirected: boolean;
}

export function extractHostname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000)));
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  const delta = targetMs - nowMs;
  if (delta <= 0) return null;
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delta)));
}

export function isAria2RateLimitError(status: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): boolean {
  const msg = status.errorMessage ?? '';
  if (/\bstatus\s*=\s*429\b/i.test(msg)) return true;
  if (/\bhttp\s*429\b/i.test(msg)) return true;
  if (/too many requests/i.test(msg)) return true;
  if (status.errorCode === '22' && /\b429\b/.test(msg)) return true;
  return false;
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_STRIPPED_HEADERS.has(key.toLowerCase())) continue;
    filtered[key] = value;
  }
  return filtered;
}

function hasRangeHeader(headers: Record<string, string>): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'range') return true;
  }
  return false;
}

/**
 * Follows HTTP redirects once before handing a URL to aria2 so multi-connection
 * split downloads hit the final CDN directly instead of amplifying requests
 * against rate-limited addon/debrid `/resolve/...` endpoints.
 */
export async function resolveDownloadUrl(
  rawUrl: string,
  options: ResolveDownloadUrlOptions = {},
): Promise<ResolvedDownloadTarget> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REDIRECT_RESOLVE_TIMEOUT_MS;
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECT_HOPS);
  const nowFn = options.now ?? (() => Date.now());

  let currentUrl = rawUrl;
  let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let hops = 0;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsedCurrent: URL;
    try {
      parsedCurrent = new URL(currentUrl);
    } catch {
      break;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const probeHeaders: Record<string, string> = { ...currentHeaders };
      if (!hasRangeHeader(probeHeaders)) {
        probeHeaders.Range = 'bytes=0-0';
      }

      const response = await fetchFn(currentUrl, {
        method: 'GET',
        headers: probeHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      // Immediately release any response body without buffering media bytes
      void response.body?.cancel().catch(() => {});

      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), nowFn());
        const host = parsedCurrent.hostname.toLowerCase();
        throw new DownloadRateLimitError(host, retryAfterMs);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location || hop === maxRedirects) {
          break;
        }

        let nextParsed: URL;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          break;
        }

        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          break;
        }

        if (nextParsed.origin !== parsedCurrent.origin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders);
        }

        currentUrl = nextParsed.toString();
        hops += 1;
        continue;
      }

      // Non-redirect, non-429 response (200/206/416/etc.): stop here and hand URL to aria2
      break;
    } catch (err) {
      if (err instanceof DownloadRateLimitError) {
        throw err;
      }
      // Best-effort probe: fall back to last resolved URL so aria2 can attempt/report errors directly
      const safeErr = sanitizeErrorMessage(err, [
        rawUrl,
        currentUrl,
        ...Object.values(currentHeaders),
        ...(options.secrets ?? []),
      ]);
      console.warn(`[downloader] Redirect probe fallback for host ${parsedCurrent.hostname}: ${safeErr}`);
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    url: currentUrl,
    headers: currentHeaders,
    hops,
    redirected: hops > 0,
  };
}
