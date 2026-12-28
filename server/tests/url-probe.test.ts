import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';

const runtimes: AppRuntime[] = [];

function makeRuntime(probeFetch?: typeof fetch): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
    probeFetch,
  });
  runtimes.push(runtime);
  return runtime;
}

async function loginAs(
  app: AppRuntime['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return `${SESSION_COOKIE_NAME}=${match![1]}`;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('T01: Explicit Direct URL Probe (R05, D10)', () => {
  test('probes HEAD, falls back to GET Range: bytes=0-0 on 405, strips cross-origin auth, parses CJK Content-Disposition, and redacts errors', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    let bodyCancelled = false;

    const mockProbeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      calls.push({ url, method, headers });

      if (url.startsWith('https://origin-a.example/redirect')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn-b.example/stream?id=42' },
        });
      }

      if (url.startsWith('https://cdn-b.example/stream')) {
        if (method === 'HEAD') {
          return new Response(null, { status: 405 });
        }
        const stream = new ReadableStream({
          cancel() {
            bodyCancelled = true;
          },
        });
        return new Response(stream, {
          status: 206,
          headers: {
            'content-type': 'video/mp4; charset=binary',
            'content-disposition':
              "attachment; filename*=UTF-8''%E7%AC%AC01%E9%9B%86.mp4",
            'content-range': 'bytes 0-0/987654321',
            'content-length': '1',
          },
        });
      }

      if (url.startsWith('https://mime-only.example/dl')) {
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'video/x-matroska',
            'content-length': '555000',
          },
        });
      }

      if (url.startsWith('https://broken.example/')) {
        throw new Error(`ECONNRESET fetching ${url} with header secret-cookie-val`);
      }

      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const { app } = makeRuntime(mockProbeFetch);
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Enforces max 50 items
    const tooManyRes = await app.request('/api/external/probe-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: Array.from({ length: 51 }, (_, i) => ({
          id: `u${i}`,
          url: `https://example.com/${i}.mp4`,
        })),
      }),
    });
    expect(tooManyRes.status).toBe(400);

    const res = await app.request('/api/external/probe-urls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        items: [
          {
            id: 'u1',
            url: 'https://origin-a.example/redirect',
            headers: { Cookie: 'sid=top-secret', 'User-Agent': 'CustomUA' },
          },
          {
            id: 'u2',
            url: 'https://mime-only.example/dl',
          },
          {
            id: 'u3',
            url: 'https://broken.example/file?sign=secret-sign-val&auth_key=secret-auth-key',
            headers: { Cookie: 'secret-cookie-val' },
          },
          {
            id: 'u4',
            url: 'ftp://not-http.example/file.mp4',
          },
        ],
      }),
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      results: Array<{
        id: string;
        ok: boolean;
        filename: string | null;
        extension: string | null;
        sizeBytes: number | null;
        contentType: string | null;
        error?: string;
      }>;
    };

    const byId = new Map(body.results.map((r) => [r.id, r]));

    // u1: redirected cross-origin (Cookie stripped), HEAD 405 -> GET Range: bytes=0-0, body cancelled
    expect(byId.get('u1')).toEqual({
      id: 'u1',
      ok: true,
      filename: '第01集.mp4',
      extension: '.mp4',
      sizeBytes: 987654321,
      contentType: 'video/mp4',
    });
    expect(bodyCancelled).toBe(true);
    const cdnGet = calls.find(
      (c) => c.url === 'https://cdn-b.example/stream?id=42' && c.method === 'GET',
    );
    expect(cdnGet).toBeDefined();
    expect(cdnGet?.headers.range).toBe('bytes=0-0');
    expect(cdnGet?.headers.cookie).toBeUndefined();
    expect(cdnGet?.headers['user-agent']).toBe('CustomUA');

    // u2: Content-Type extension fallback
    expect(byId.get('u2')).toEqual({
      id: 'u2',
      ok: true,
      filename: 'dl',
      extension: '.mkv',
      sizeBytes: 555000,
      contentType: 'video/x-matroska',
    });

    // u3: Redacted error message (no sign, auth_key, or cookie leaked)
    const u3 = byId.get('u3')!;
    expect(u3.ok).toBe(false);
    expect(u3.error).not.toContain('secret-sign-val');
    expect(u3.error).not.toContain('secret-auth-key');
    expect(u3.error).not.toContain('secret-cookie-val');

    // u4: Non-HTTP rejected
    expect(byId.get('u4')?.ok).toBe(false);
  });
});
