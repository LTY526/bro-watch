import { describe, expect, test } from 'bun:test';
import {
  DownloadRateLimitError,
  extractHostname,
  isAria2RateLimitError,
  parseRetryAfterMs,
  resolveDownloadUrl,
} from '../src/services/url-resolver';

describe('Download URL Redirect Resolver & 429 Helpers', () => {
  test('parseRetryAfterMs handles numeric seconds, HTTP-date, clamping, and invalid inputs', () => {
    const now = Date.UTC(2026, 11, 26, 6, 0, 0);
    expect(parseRetryAfterMs('12', now)).toBe(12_000);
    expect(parseRetryAfterMs('0.2', now)).toBe(1_000); // clamped to MIN_RETRY_AFTER_MS
    expect(parseRetryAfterMs('999', now)).toBe(300_000); // clamped to MAX_RETRY_AFTER_MS
    expect(parseRetryAfterMs('Sat, 26 Dec 2026 06:00:25 GMT', now)).toBe(25_000);
    expect(parseRetryAfterMs('Sat, 26 Dec 2026 05:59:00 GMT', now)).toBeNull();
    expect(parseRetryAfterMs('0', now)).toBeNull();
    expect(parseRetryAfterMs('not-a-date', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });

  test('isAria2RateLimitError matches aria2c HTTP 429 error shapes and ignores other errors', () => {
    expect(
      isAria2RateLimitError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=429',
      }),
    ).toBe(true);
    expect(
      isAria2RateLimitError({
        errorCode: '22',
        errorMessage: 'HTTP 429 Too Many Requests',
      }),
    ).toBe(true);
    expect(
      isAria2RateLimitError({
        errorCode: '22',
        errorMessage: 'The response status is not successful. status=404',
      }),
    ).toBe(false);
    expect(
      isAria2RateLimitError({
        errorCode: '3',
        errorMessage: 'Resource not found',
      }),
    ).toBe(false);
  });

  test('resolveDownloadUrl follows multi-hop redirects, sends Range probe, and strips cross-origin auth headers', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      calls.push({ url, headers });

      if (url === 'https://addon.example/resolve/ep1') {
        return new Response(null, {
          status: 302,
          headers: { Location: '/resolve/step2' },
        });
      }
      if (url === 'https://addon.example/resolve/step2') {
        return new Response(null, {
          status: 307,
          headers: { Location: 'https://cdn.torbox.example/file/ep1.mkv?sig=abc' },
        });
      }
      return new Response(new Uint8Array([0x1a]), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-0/1000' },
      });
    }) as unknown as typeof fetch;

    const result = await resolveDownloadUrl('https://addon.example/resolve/ep1', {
      headers: {
        'User-Agent': 'bro-watch/1.0',
        Authorization: 'Bearer secret-token',
        Cookie: 'session=abc',
      },
      fetchFn: mockFetch,
    });

    expect(result.redirected).toBe(true);
    expect(result.hops).toBe(2);
    expect(result.url).toBe('https://cdn.torbox.example/file/ep1.mkv?sig=abc');
    expect(result.headers).toEqual({ 'User-Agent': 'bro-watch/1.0' });

    // Hop 1 -> Hop 2 (same origin): preserved Authorization & Cookie
    expect(calls[0]!.headers.range).toBe('bytes=0-0');
    expect(calls[1]!.headers.authorization).toBe('Bearer secret-token');
    expect(calls[1]!.headers.cookie).toBe('session=abc');
    // Hop 3 (cross origin): stripped Authorization & Cookie, kept User-Agent
    expect(calls[2]!.headers.authorization).toBeUndefined();
    expect(calls[2]!.headers.cookie).toBeUndefined();
    expect(calls[2]!.headers['user-agent']).toBe('bro-watch/1.0');
  });

  test('resolveDownloadUrl throws DownloadRateLimitError on HTTP 429 with Retry-After', async () => {
    const mockFetch = (async () =>
      new Response('Rate limited', {
        status: 429,
        headers: { 'Retry-After': '18' },
      })) as unknown as typeof fetch;

    await expect(
      resolveDownloadUrl('https://torrentio.strem.fun/resolve/torbox/key/hash/file.mkv', {
        fetchFn: mockFetch,
      }),
    ).rejects.toMatchObject({
      name: 'DownloadRateLimitError',
      statusCode: 429,
      host: 'torrentio.strem.fun',
      retryAfterMs: 18_000,
    });
    expect(extractHostname('https://Torrentio.Strem.Fun/resolve/x')).toBe('torrentio.strem.fun');
  });

  test('resolveDownloadUrl falls back to last resolved URL on network error', async () => {
    let callCount = 0;
    const mockFetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.example/video.mkv' },
        });
      }
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;

    const result = await resolveDownloadUrl('https://resolver.example/resolve/video.mkv', {
      fetchFn: mockFetch,
    });

    expect(result.redirected).toBe(true);
    expect(result.hops).toBe(1);
    expect(result.url).toBe('https://cdn.example/video.mkv');
  });
});
