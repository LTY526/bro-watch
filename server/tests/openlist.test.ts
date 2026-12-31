import { afterEach, describe, expect, test } from 'bun:test';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { createAppRuntime, type AppRuntime } from '../src/index';
import { getKnownSecrets, getRawSettings } from '../src/routes/settings';
import { redactSecrets } from '../src/security/redact';
import {
  OpenListError,
  encodeOpenListUrlPath,
  normalizeOpenListPath,
} from '../src/services/openlist';

const runtimes: AppRuntime[] = [];

function makeRuntime(openlistFetch?: typeof fetch): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
    openlistFetch,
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

describe('T01: Redaction, OpenList Settings, Connection Test, and Directory Browse', () => {
  test('redactSecrets scrubs OpenList sign and Quark/OSS auth_key & x-oss-* query params (R02, V09)', () => {
    const openlistUrl =
      'http://192.168.1.10:5244/p/quark/Show/EP01.mp4?sign=G5y1-DWraQ5MFtsMnujcO162XMlFWLiz6QRzL1HshYM=:0';
    const quarkUrl =
      'https://dl.quark.cn/file.mp4?auth_key=1735000000-abc-0-def123&x-oss-signature=sigXYZ&x-oss-security-token=stsToken999&x-oss-credential=credABC';

    const redactedOpenlist = redactSecrets(openlistUrl, ['my-static-openlist-token']);
    expect(redactedOpenlist).toContain('?sign=[REDACTED]');
    expect(redactedOpenlist).not.toContain('G5y1-DWraQ5MFtsMnujcO162XMlFWLiz6QRzL1HshYM');

    const redactedQuark = redactSecrets(quarkUrl);
    expect(redactedQuark).toContain('auth_key=[REDACTED]');
    expect(redactedQuark).toContain('x-oss-signature=[REDACTED]');
    expect(redactedQuark).toContain('x-oss-security-token=[REDACTED]');
    expect(redactedQuark).toContain('x-oss-credential=[REDACTED]');
    expect(redactedQuark).not.toContain('1735000000-abc');
    expect(redactedQuark).not.toContain('sigXYZ');
    expect(redactedQuark).not.toContain('stsToken999');
    expect(redactedQuark).not.toContain('credABC');
  });

  test('OpenList settings persist write-only token, normalize trailing slash, enforce mutual exclusion, and feed getKnownSecrets (R01)', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    const initialRes = await app.request('/api/settings', {
      headers: { Cookie: adminCookie },
    });
    expect(initialRes.status).toBe(200);
    const initial = (await initialRes.json()) as {
      settings: {
        openlistEnabled: boolean;
        openlistUrl: string | null;
        hasOpenlistToken: boolean;
        openlistDownloadMode: string;
      };
    };
    expect(initial.settings.openlistEnabled).toBe(false);
    expect(initial.settings.openlistUrl).toBeNull();
    expect(initial.settings.hasOpenlistToken).toBe(false);
    expect(initial.settings.openlistDownloadMode).toBe('proxy');

    // Mutual exclusion check
    const conflictRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistToken: 'openlist-secret-token-1234',
        clearOpenlistToken: true,
      }),
    });
    expect(conflictRes.status).toBe(400);

    // Save OpenList settings with trailing slashes
    const putRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://192.168.1.10:5244///',
        openlistToken: 'openlist-secret-token-1234',
        openlistDownloadMode: 'direct',
      }),
    });
    expect(putRes.status).toBe(200);
    const putBodyText = await putRes.text();
    expect(putBodyText).not.toContain('openlist-secret-token-1234');

    const parsedPut = JSON.parse(putBodyText) as {
      settings: {
        openlistEnabled: boolean;
        openlistUrl: string | null;
        hasOpenlistToken: boolean;
        openlistDownloadMode: string;
      };
    };
    expect(parsedPut.settings.openlistEnabled).toBe(true);
    expect(parsedPut.settings.openlistUrl).toBe('http://192.168.1.10:5244');
    expect(parsedPut.settings.hasOpenlistToken).toBe(true);
    expect(parsedPut.settings.openlistDownloadMode).toBe('direct');

    expect(getRawSettings(db).openlistToken).toBe('openlist-secret-token-1234');
    expect(getKnownSecrets(db)).toContain('openlist-secret-token-1234');

    // Clear token explicitly
    const clearRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ clearOpenlistToken: true, openlistDownloadMode: 'proxy' }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as {
      settings: { hasOpenlistToken: boolean; openlistDownloadMode: string };
    };
    expect(cleared.settings.hasOpenlistToken).toBe(false);
    expect(cleared.settings.openlistDownloadMode).toBe('proxy');
    expect(getRawSettings(db).openlistToken).toBeNull();
  });

  test('POST /api/settings/test-openlist enforces admin RBAC, tests draft & saved creds, returns drives, and redacts errors (R01)', async () => {
    let lastAuthHeader: string | null = null;
    let lastUrl = '';

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      lastUrl = String(input);
      lastAuthHeader = new Headers(init?.headers).get('authorization');

      if (lastAuthHeader === 'bad-token-secret-999') {
        return new Response(
          JSON.stringify({ code: 401, message: 'invalid token bad-token-secret-999' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            total: 2,
            content: [
              { name: 'quark', is_dir: true, size: 0 },
              { name: 'baidu', is_dir: true, size: 0 },
              { name: 'readme.txt', is_dir: false, size: 12 },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const { app } = makeRuntime(mockFetch);
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'viewer', 'ViewerPassword123!');

    expect((await app.request('/api/settings/test-openlist', { method: 'POST' })).status).toBe(401);
    expect(
      (
        await app.request('/api/settings/test-openlist', {
          method: 'POST',
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);

    // Test unsaved draft credentials
    const draftRes = await app.request('/api/settings/test-openlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistUrl: 'http://openlist.local:5244/',
        openlistToken: 'draft-admin-token-xyz',
      }),
    });
    expect(draftRes.status).toBe(200);
    const draftBody = (await draftRes.json()) as {
      ok: boolean;
      drives: Array<{ name: string; path: string }>;
    };
    expect(draftBody.ok).toBe(true);
    expect(draftBody.drives).toEqual([
      { name: 'baidu', path: '/baidu' },
      { name: 'quark', path: '/quark' },
    ]);
    expect(lastUrl).toBe('http://openlist.local:5244/api/fs/list');
    expect(lastAuthHeader as string | null).toBe('draft-admin-token-xyz');

    // Error path redacts token
    const failRes = await app.request('/api/settings/test-openlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistUrl: 'http://openlist.local:5244',
        openlistToken: 'bad-token-secret-999',
      }),
    });
    expect(failRes.status).toBe(200);
    const failBody = (await failRes.json()) as { ok: boolean; error?: string };
    expect(failBody.ok).toBe(false);
    expect(failBody.error).toContain('[REDACTED]');
    expect(failBody.error).not.toContain('bad-token-secret-999');
  });

  test('POST /api/openlist/list validates canonical paths, detects roles, and omits raw_url & sign (R03)', async () => {
    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/fs/list')) {
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: {
              total: 4,
              content: [
                {
                  name: 'Season 01',
                  is_dir: true,
                  size: 0,
                  modified: '2026-12-20T00:00:00Z',
                  sign: 'secret-dir-sign',
                },
                {
                  name: '[Sub] 第01集.mp4',
                  is_dir: false,
                  size: 1_500_000_000,
                  modified: '2026-12-21T00:00:00Z',
                  sign: 'secret-video-sign-abc',
                  raw_url: 'https://cdn.quark.cn/video.mp4?auth_key=super-secret',
                },
                {
                  name: '[Sub] 第01集.chs.ass',
                  is_dir: false,
                  size: 92_000,
                  modified: '2026-12-21T00:00:00Z',
                  sign: 'secret-sub-sign',
                  raw_url: 'https://cdn.quark.cn/sub.ass?sign=secret',
                },
                {
                  name: 'README.txt',
                  is_dir: false,
                  size: 512,
                  modified: '2026-12-21T00:00:00Z',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/api/fs/get')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { path: string };
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'success',
            data: {
              name: body.path.split('/').pop(),
              size: 1_234_567_890,
              is_dir: false,
              sign: 'G5y1-DWraQ5MFtsMnujcO162XMlFWLiz6QRzL1HshYM=:0',
              raw_url: 'https://dl.quark.cn/direct/ep01.mp4?auth_key=abc123',
              header: {
                'User-Agent': ['pan.baidu.com'],
                Referer: 'https://pan.quark.cn/',
                Host: 'evil.override.example',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const { app, openlistService } = makeRuntime(mockFetch);
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Unconfigured -> 400 OPENLIST_NOT_CONFIGURED
    const uncfgRes = await app.request('/api/openlist/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/' }),
    });
    expect(uncfgRes.status).toBe(400);
    expect(((await uncfgRes.json()) as { code: string }).code).toBe('OPENLIST_NOT_CONFIGURED');

    // Configure OpenList
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        openlistEnabled: true,
        openlistUrl: 'http://192.168.1.10:5244',
        openlistToken: 'admin-token-001',
        openlistDownloadMode: 'proxy',
      }),
    });

    // Traversal & malformed paths rejected
    for (const badPath of [
      '../etc',
      '/quark/../secret',
      '/quark\\bad',
      'quark/no-slash',
      '/a/\0b',
    ]) {
      const badRes = await app.request('/api/openlist/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ path: badPath }),
      });
      expect(badRes.status).toBe(400);
    }

    // Valid browse
    const listRes = await app.request('/api/openlist/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ path: '/quark/JDrama/' }),
    });
    expect(listRes.status).toBe(200);
    const rawText = await listRes.text();
    expect(rawText).not.toContain('raw_url');
    expect(rawText).not.toContain('secret-video-sign-abc');
    expect(rawText).not.toContain('super-secret');

    const body = JSON.parse(rawText) as {
      path: string;
      parentPath: string | null;
      total: number;
      entries: Array<{
        name: string;
        path: string;
        isDir: boolean;
        extension: string | null;
        detectedRole: string;
      }>;
    };
    expect(body.path).toBe('/quark/JDrama');
    expect(body.parentPath).toBe('/quark');
    expect(body.entries.map((e) => [e.name, e.detectedRole])).toEqual([
      ['Season 01', 'directory'],
      ['[Sub] 第01集.chs.ass', 'subtitle'],
      ['[Sub] 第01集.mp4', 'video'],
      ['README.txt', 'uncategorized'],
    ]);

    // Verify segment-wise CJK + bracket encoding in proxy mode
    expect(normalizeOpenListPath('/quark/日剧 [2026]/第01集 (1080p).mp4')).toBe(
      '/quark/日剧 [2026]/第01集 (1080p).mp4',
    );
    expect(encodeOpenListUrlPath('/quark/日剧 [2026]/第01集 (1080p).mp4')).toBe(
      '/quark/%E6%97%A5%E5%89%A7%20%5B2026%5D/%E7%AC%AC01%E9%9B%86%20(1080p).mp4',
    );

    const proxyTarget = await openlistService.resolveDownloadTarget(
      '/quark/日剧 [2026]/第01集 (1080p).mp4',
    );
    expect(proxyTarget.mode).toBe('proxy');
    expect(proxyTarget.url).toBe(
      'http://192.168.1.10:5244/p/quark/%E6%97%A5%E5%89%A7%20%5B2026%5D/%E7%AC%AC01%E9%9B%86%20(1080p).mp4?sign=G5y1-DWraQ5MFtsMnujcO162XMlFWLiz6QRzL1HshYM%3D%3A0',
    );
    expect(proxyTarget.headers).toEqual({});
    expect(proxyTarget.sizeBytes).toBe(1_234_567_890);

    // Switch to direct mode and verify raw_url + sanitized headers (Host hop-by-hop stripped)
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ openlistDownloadMode: 'direct' }),
    });
    const directTarget = await openlistService.resolveDownloadTarget(
      '/quark/日剧 [2026]/第01集 (1080p).mp4',
    );
    expect(directTarget.mode).toBe('direct');
    expect(directTarget.url).toBe('https://dl.quark.cn/direct/ep01.mp4?auth_key=abc123');
    expect(directTarget.headers).toEqual({
      'User-Agent': 'pan.baidu.com',
      Referer: 'https://pan.quark.cn/',
    });

    expect(() => normalizeOpenListPath('/a/../b')).toThrow(OpenListError);
  });
});
