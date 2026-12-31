import path from 'node:path';
import { sanitizeErrorMessage } from '../security/redact';
import { validateProxyHeaders } from './aria2';

export const MAX_PROBE_URLS = 50;
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_PROBE_MAX_REDIRECTS = 5;
export const DEFAULT_PROBE_CONCURRENCY = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

const CONTENT_TYPE_EXTENSION_MAP: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/x-m4v': '.m4v',
  'video/x-matroska': '.mkv',
  'video/mkv': '.mkv',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
  'video/mp2t': '.ts',
  'video/mpeg': '.mpeg',
  'application/x-subrip': '.srt',
  'text/srt': '.srt',
  'text/vtt': '.vtt',
  'text/x-ssa': '.ass',
  'text/x-ass': '.ass',
};

export interface ProbeUrlItemInput {
  id: string;
  url: string;
  headers?: Record<string, string> | null;
}

export interface ProbeUrlItemResult {
  id: string;
  ok: boolean;
  filename: string | null;
  extension: string | null;
  sizeBytes: number | null;
  contentType: string | null;
  error?: string;
}

export interface ProbeUrlsOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRedirects?: number;
  concurrency?: number;
  knownSecrets?: Iterable<string | null | undefined>;
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_STRIPPED_HEADERS.has(key.toLowerCase())) continue;
    filtered[key] = value;
  }
  return filtered;
}

export function parseContentDispositionFilename(headerValue: string | null): string | null {
  if (!headerValue) return null;

  // RFC 5987 filename*=UTF-8''...
  const starMatch = headerValue.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|[^']*''?)([^;\r\n]+)/i);
  if (starMatch?.[1]) {
    const raw = starMatch[1].trim().replace(/^["']|["']$/g, '');
    try {
      const decoded = decodeURIComponent(raw);
      const leaf = path.posix.basename(decoded.replace(/\\/g, '/')).trim();
      if (leaf) return leaf;
    } catch {
      const leaf = path.posix.basename(raw.replace(/\\/g, '/')).trim();
      if (leaf) return leaf;
    }
  }

  const quotedMatch = headerValue.match(/filename\s*=\s*"([^"\r\n]+)"/i);
  if (quotedMatch?.[1]) {
    const leaf = path.posix.basename(quotedMatch[1].replace(/\\/g, '/')).trim();
    if (leaf) return leaf;
  }

  const plainMatch = headerValue.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch?.[1]) {
    const cleaned = plainMatch[1].trim().replace(/^["']|["']$/g, '');
    const leaf = path.posix.basename(cleaned.replace(/\\/g, '/')).trim();
    if (leaf) return leaf;
  }

  return null;
}

function extractFilenameFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
    const last = segments[segments.length - 1];
    if (!last) return null;
    try {
      const decoded = decodeURIComponent(last).trim();
      return decoded || null;
    } catch {
      return last.trim() || null;
    }
  } catch {
    return null;
  }
}

function extractExtension(filename: string | null, contentType: string | null): string | null {
  if (filename) {
    const ext = path.posix.extname(filename).toLowerCase();
    if (ext && /^\.[a-z0-9]{1,10}$/.test(ext)) {
      return ext;
    }
  }
  if (contentType) {
    const mapped = CONTENT_TYPE_EXTENSION_MAP[contentType.toLowerCase()];
    if (mapped) return mapped;
  }
  return null;
}

function parseSizeBytes(
  headers: Headers,
  status: number,
  usedRangeFallback: boolean,
): number | null {
  const contentRange = headers.get('content-range');
  if (contentRange) {
    const rangeMatch = contentRange.match(/\/(\d+)\s*$/);
    if (rangeMatch?.[1]) {
      const parsed = Number.parseInt(rangeMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }

  if (usedRangeFallback && status === 206) {
    // 206 bytes 0-0 Content-Length is 1, not the full file size
    return null;
  }

  const contentLength = headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    const parsed = Number.parseInt(contentLength.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

async function sendProbeRequest(
  initialUrl: string,
  initialHeaders: Record<string, string>,
  method: 'HEAD' | 'GET',
  options: {
    fetchFn: typeof fetch;
    deadlineMs: number;
    maxRedirects: number;
  },
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  let currentHeaders: Record<string, string> = { ...initialHeaders };

  for (let hop = 0; hop <= options.maxRedirects; hop++) {
    const remainingMs = options.deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error('URL probe timed out');
    }
    const parsedCurrent = new URL(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);

    try {
      const reqHeaders: Record<string, string> = { ...currentHeaders };
      if (method === 'GET') {
        const hasRange = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'range');
        if (!hasRange) {
          reqHeaders.Range = 'bytes=0-0';
        }
      }

      const response = await options.fetchFn(currentUrl, {
        method,
        headers: reqHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });

      // Immediately release any response body without buffering bytes
      void response.body?.cancel().catch(() => {});

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location || hop === options.maxRedirects) {
          return { response, finalUrl: currentUrl };
        }
        const nextParsed = new URL(location, currentUrl);
        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          return { response, finalUrl: currentUrl };
        }
        if (nextParsed.origin !== parsedCurrent.origin) {
          currentHeaders = stripCrossOriginHeaders(currentHeaders);
        }
        currentUrl = nextParsed.toString();
        continue;
      }

      return { response, finalUrl: currentUrl };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Too many redirects');
}

async function probeSingleUrl(
  item: ProbeUrlItemInput,
  options: {
    fetchFn: typeof fetch;
    timeoutMs: number;
    maxRedirects: number;
    knownSecrets: string[];
  },
): Promise<ProbeUrlItemResult> {
  const trimmedUrl = item.url.trim();
  const secrets = [...options.knownSecrets, trimmedUrl];

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    return {
      id: item.id,
      ok: false,
      filename: null,
      extension: null,
      sizeBytes: null,
      contentType: null,
      error: 'Invalid HTTP(S) URL',
    };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      id: item.id,
      ok: false,
      filename: null,
      extension: null,
      sizeBytes: null,
      contentType: null,
      error: 'URL must use http:// or https://',
    };
  }

  let headers: Record<string, string>;
  try {
    headers = validateProxyHeaders(item.headers);
  } catch (err) {
    return {
      id: item.id,
      ok: false,
      filename: null,
      extension: null,
      sizeBytes: null,
      contentType: null,
      error: sanitizeErrorMessage(err, secrets) || 'Invalid headers',
    };
  }

  for (const val of Object.values(headers)) {
    secrets.push(val);
  }

  try {
    const deadlineMs = Date.now() + options.timeoutMs;
    let usedRangeFallback = false;
    let { response, finalUrl } = await sendProbeRequest(trimmedUrl, headers, 'HEAD', {
      fetchFn: options.fetchFn,
      deadlineMs,
      maxRedirects: options.maxRedirects,
    });

    if (response.status === 405 || response.status === 501) {
      usedRangeFallback = true;
      const fallback = await sendProbeRequest(trimmedUrl, headers, 'GET', {
        fetchFn: options.fetchFn,
        deadlineMs,
        maxRedirects: options.maxRedirects,
      });
      response = fallback.response;
      finalUrl = fallback.finalUrl;
    }

    if (!response.ok && response.status !== 206) {
      return {
        id: item.id,
        ok: false,
        filename: null,
        extension: null,
        sizeBytes: null,
        contentType: null,
        error: `Upstream returned HTTP ${response.status}`,
      };
    }

    const rawContentType = response.headers.get('content-type');
    const contentType = rawContentType
      ? rawContentType.split(';')[0]?.trim().toLowerCase() || null
      : null;

    const dispositionFilename = parseContentDispositionFilename(
      response.headers.get('content-disposition'),
    );
    const filename = dispositionFilename ?? extractFilenameFromUrl(finalUrl);
    const extension = extractExtension(filename, contentType);
    const sizeBytes = parseSizeBytes(response.headers, response.status, usedRangeFallback);

    return {
      id: item.id,
      ok: true,
      filename,
      extension,
      sizeBytes,
      contentType,
    };
  } catch (err) {
    return {
      id: item.id,
      ok: false,
      filename: null,
      extension: null,
      sizeBytes: null,
      contentType: null,
      error: sanitizeErrorMessage(err, secrets) || 'URL probe failed',
    };
  }
}

export async function probeUrls(
  items: readonly ProbeUrlItemInput[],
  options: ProbeUrlsOptions = {},
): Promise<{ results: ProbeUrlItemResult[] }> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_PROBE_MAX_REDIRECTS);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_PROBE_CONCURRENCY);
  const knownSecrets = options.knownSecrets
    ? Array.from(options.knownSecrets).filter(
        (s): s is string => typeof s === 'string' && s.length > 0,
      )
    : [];

  const results: ProbeUrlItemResult[] = new Array(items.length);
  let nextIdx = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await probeSingleUrl(items[idx]!, {
        fetchFn,
        timeoutMs,
        maxRedirects,
        knownSecrets,
      });
    }
  };

  const workerCount = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return { results };
}
