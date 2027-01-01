import { sanitizeErrorMessage } from '../security/redact';

export const DEFAULT_REDIRECT_RESOLVE_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_REDIRECT_HOPS = 10;
export const MIN_RETRY_AFTER_MS = 1_000;
export const MAX_RETRY_AFTER_MS = 300_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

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

export type Aria2TransientErrorKind = 'rate_limit' | 'transient_upstream';

const PERMANENT_ARIA2_ERROR_CODES = new Set([
  '3', // Resource not found (404)
  '4', // Max file not found
  '8', // Server did not support resume / invalid range header
  '9', // Not enough disk space
  '13', // File already existed
  '16', // Could not create/truncate file
  '17', // File I/O error
  '18', // Could not create directory
  '24', // HTTP authorization failed (401/403)
  '25', // Bencode / control-file parse failure
]);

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

/**
 * Detects expired/rejected signed link responses (HTTP 401/403/410 or aria2 code 24)
 * that `auto_resolve_ref` providers (e.g. OpenList) can recover by minting a fresh URL.
 */
export function isAria2ExpiredLinkError(status: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): boolean {
  const code = (status.errorCode ?? '').trim();
  const msg = status.errorMessage ?? '';
  if (code === '24') return true;
  if (/\bstatus\s*=\s*(?:401|403|410)\b/i.test(msg)) return true;
  if (/\bhttp\s*(?:401|403|410)\b/i.test(msg)) return true;
  if (/http authorization failed/i.test(msg)) return true;
  return false;
}

/**
 * Classifies transient aria2 errors that should be retried automatically with
 * exponential backoff, fresh URL resolution, and `.aria2` partial resume (#78).
 * Never matches permanent 4xx / disk / file I/O / unsupported-range errors.
 */
export function classifyAria2TransientError(status: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): Aria2TransientErrorKind | null {
  if (isAria2RateLimitError(status)) {
    return 'rate_limit';
  }

  const code = (status.errorCode ?? '').trim();
  const msg = status.errorMessage ?? '';

  if (code && PERMANENT_ARIA2_ERROR_CODES.has(code)) {
    return null;
  }
  // Never auto-retry permanent HTTP 4xx errors (400, 401, 403, 404, 410, 416, etc.)
  if (/\bstatus\s*=\s*4(?!29)\d{2}\b/i.test(msg) || /\bhttp\s*4(?!29)\d{2}\b/i.test(msg)) {
    return null;
  }

  // Transient upstream HTTP 5xx (500, 502, 503, 504)
  if (
    /\bstatus\s*=\s*50[0234]\b/i.test(msg) ||
    /\bhttp\s*50[0234]\b/i.test(msg) ||
    (code === '22' && /\b50[0234]\b/.test(msg))
  ) {
    return 'transient_upstream';
  }

  // Mid-stream EOF / premature disconnect (e.g. OpenList /p/ proxy -> Baidu/Quark drops)
  if (
    /got eof from the server/i.test(msg) ||
    /unexpected eof/i.test(msg) ||
    /\bend of file\b/i.test(msg) ||
    /premature.*close/i.test(msg)
  ) {
    return 'transient_upstream';
  }

  // Transient network / socket / timeout / DNS / generic mid-transfer abort errors
  if (
    code === '2' || // Timeout
    code === '6' || // Network problem
    code === '19' || // Name resolution failed
    (code === '1' && /download aborted/i.test(msg)) ||
    /connection reset/i.test(msg) ||
    /connection refused/i.test(msg) ||
    /failed to establish connection/i.test(msg) ||
    /name resolution failed/i.test(msg) ||
    /could not resolve host/i.test(msg) ||
    /broken pipe/i.test(msg) ||
    /\btimed?\s*out\b/i.test(msg) ||
    /network problem/i.test(msg) ||
    /failed to receive data/i.test(msg) ||
    /cannot connect/i.test(msg) ||
    /econnreset|etimedout|econnrefused|ehostunreach/i.test(msg) ||
    /(?:tls|ssl).*?(?:handshake|error|eof)/i.test(msg) ||
    /no uri available/i.test(msg)
  ) {
    return 'transient_upstream';
  }

  return null;
}

/**
 * Detects aria2 errors caused by resuming a mismatched/corrupt `.aria2` control file
 * or a server that rejects Range resume (code 8) so DownloadManager can safely fall back
 * to a clean 0% restart once (#77). Never matches generic `code=1` "Download aborted."
 */
export function isAria2ResumeMismatchError(status: {
  errorCode?: string | null;
  errorMessage?: string | null;
}): boolean {
  const code = (status.errorCode ?? '').trim();
  const msg = status.errorMessage ?? '';

  if (code === '8' || code === '13' || code === '16' || code === '17' || code === '25') {
    return true;
  }
  if (
    /\bstatus\s*=\s*416\b/i.test(msg) ||
    /\bhttp\s*416\b/i.test(msg) ||
    /range not satisfiable/i.test(msg) ||
    /invalid range/i.test(msg) ||
    /resume is not supported/i.test(msg) ||
    /file already exists/i.test(msg) ||
    /control file/i.test(msg) ||
    /piece length/i.test(msg) ||
    /(?:size|length|segment).*mismatch/i.test(msg) ||
    /does not match/i.test(msg)
  ) {
    return true;
  }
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
      console.warn(
        `[downloader] Redirect probe fallback for host ${parsedCurrent.hostname}: ${safeErr}`,
      );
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
