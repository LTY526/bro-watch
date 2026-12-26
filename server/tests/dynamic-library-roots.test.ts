import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { checkStorageReadiness, createAppRuntime, type AppRuntime } from '../src/index';
import type {
  AddDownloadTaskInput,
  DownloadTaskStatus,
  DownloaderAdapter,
} from '../src/services/aria2';
import {
  DENYLISTED_SYSTEM_ROOTS,
  FilesystemError,
  browseFilesystemDir,
  getEffectiveMediaRoots,
  getEffectiveMediaRootsWithRowRoot,
  isDenylistedSystemPath,
} from '../src/services/filesystem';
import type { SubtitleProvider } from '../src/services/subtitles/provider';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) {
    throw new Error('Missing session cookie');
  }
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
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
  return extractCookie(res);
}

class FakeDownloaderAdapter implements DownloaderAdapter {
  private gidCounter = 0;
  public readonly tasks = new Map<string, DownloadTaskStatus>();
  public readonly added: Array<{ gid: string; input: AddDownloadTaskInput }> = [];

  async ping(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true, detail: 'fake-aria2' };
  }

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    this.gidCounter += 1;
    const gid = `gid-${this.gidCounter}`;
    this.added.push({ gid, input });
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 1024,
      files: [],
    });
    return gid;
  }

  async pause(gid: string): Promise<void> {
    const task = this.tasks.get(gid);
    if (task) task.status = 'paused';
  }

  async unpause(gid: string): Promise<void> {
    const task = this.tasks.get(gid);
    if (task) task.status = 'active';
  }

  async forceRemove(gid: string): Promise<void> {
    this.tasks.delete(gid);
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.tasks.get(gid) ?? null;
  }

  async changeGlobalOption(): Promise<void> {}
}

class FakeSubtitleProvider implements SubtitleProvider {
  public readonly id = 'opensubtitles';

  async search() {
    return [];
  }

  async downloadFile(providerFileId: string) {
    return {
      provider: this.id,
      providerFileId,
      fileName: 'sub.en.srt',
      extension: '.srt',
      bytes: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello dynamic root\n', 'utf8'),
      quota: { remaining: 19, resetTimeUtc: null },
    };
  }

  async testConnection() {
    return { ok: true, authenticated: false };
  }

  getLastKnownQuota() {
    return { remaining: 19, resetTimeUtc: null };
  }
}

function writeFakeMkv(filePath: string, sizeBytes = 4096): void {
  const buf = Buffer.alloc(sizeBytes, 0x2a);
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  writeFileSync(filePath, buf);
}

describe('T01: Dynamic Library Roots & Safe Filesystem Browse', () => {
  let tempRoot: string;
  let configDir: string;
  let moviesRoot: string;
  let tvRoot: string;
  let fakeEtcDir: string;
  let fakeAppDir: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-dyn-')));
    configDir = path.join(tempRoot, 'config');
    moviesRoot = path.join(tempRoot, 'movies');
    tvRoot = path.join(tempRoot, 'tv');
    fakeEtcDir = path.join(tempRoot, 'etc');
    fakeAppDir = path.join(tempRoot, 'app');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(moviesRoot, { recursive: true });
    mkdirSync(tvRoot, { recursive: true });
    mkdirSync(fakeEtcDir, { recursive: true });
    mkdirSync(fakeAppDir, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('loadConfig tracks mediaRootsExplicit while preserving MEDIA_DIR fallback', () => {
    const unsetCfg = loadConfig({});
    expect(unsetCfg.mediaRootsExplicit).toBe(false);
    expect(unsetCfg.mediaRoots).toEqual(['./data/media']);

    const blankCfg = loadConfig({ MEDIA_ROOTS: ' ,  , ', MEDIA_DIR: '/srv/media' });
    expect(blankCfg.mediaRootsExplicit).toBe(false);
    expect(blankCfg.mediaRoots).toEqual(['/srv/media']);

    const explicitCfg = loadConfig({ MEDIA_ROOTS: '/media/movies, /media/tv' });
    expect(explicitCfg.mediaRootsExplicit).toBe(true);
    expect(explicitCfg.mediaRoots).toEqual(['/media/movies', '/media/tv']);
  });

  test('DENYLISTED_SYSTEM_ROOTS and isDenylistedSystemPath cover all system dirs including /lib32, /libx32, and configDir', () => {
    for (const expected of [
      '/app',
      '/bin',
      '/boot',
      '/dev',
      '/etc',
      '/lib',
      '/lib32',
      '/lib64',
      '/libx32',
      '/proc',
      '/root',
      '/run',
      '/sbin',
      '/sys',
      '/tmp',
      '/usr',
      '/var',
    ]) {
      expect(DENYLISTED_SYSTEM_ROOTS).toContain(expected);
      expect(isDenylistedSystemPath(expected, configDir)).toBe(true);
      expect(isDenylistedSystemPath(`${expected}/nested`, configDir)).toBe(true);
    }

    expect(isDenylistedSystemPath(configDir, configDir, [fakeEtcDir])).toBe(true);
    expect(isDenylistedSystemPath(path.join(configDir, 'bro-watch.db'), configDir, [fakeEtcDir])).toBe(
      true,
    );
    expect(isDenylistedSystemPath(moviesRoot, configDir, [fakeEtcDir])).toBe(false);
    expect(isDenylistedSystemPath('/', configDir)).toBe(false);
  });

  test('GET /api/files/roots reports dynamic vs explicit mode and browseFilesystemAllowed', async () => {
    const dynamicRuntime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      dbPath: ':memory:',
    });
    runtimes.push(dynamicRuntime);
    const dynCookie = await loginAs(dynamicRuntime.app, 'admin', 'AdminPassword123!');

    const dynRes = await dynamicRuntime.app.request('/api/files/roots', {
      headers: { Cookie: dynCookie },
    });
    expect(dynRes.status).toBe(200);
    const dynBody = (await dynRes.json()) as {
      roots: Array<{ path: string }>;
      mode?: string;
      browseFilesystemAllowed?: boolean;
    };
    expect(dynBody.mode).toBe('dynamic');
    expect(dynBody.browseFilesystemAllowed).toBe(true);
    expect(dynBody.roots).toEqual([]);

    const explicitRuntime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
    });
    runtimes.push(explicitRuntime);
    const expCookie = await loginAs(explicitRuntime.app, 'admin', 'AdminPassword123!');

    const expRes = await explicitRuntime.app.request('/api/files/roots', {
      headers: { Cookie: expCookie },
    });
    expect(expRes.status).toBe(200);
    const expBody = (await expRes.json()) as {
      roots: Array<{ path: string }>;
      mode?: string;
      browseFilesystemAllowed?: boolean;
    };
    expect(expBody.mode).toBe('explicit');
    expect(expBody.browseFilesystemAllowed).toBe(false);
    expect(expBody.roots.map((r) => r.path)).toEqual([moviesRoot, tvRoot]);
  });

  test('GET /api/files/browse?scope=filesystem enforces admin RBAC, explicit lock-down, and invalid scope 400', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: moviesRoot,
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    await runtime.app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'viewer', password: 'ViewerPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(runtime.app, 'viewer', 'ViewerPassword123!');

    // Unauthenticated -> 401; non-admin -> 403
    expect((await runtime.app.request('/api/files/browse?scope=filesystem')).status).toBe(401);
    expect(
      (
        await runtime.app.request('/api/files/browse?scope=filesystem', {
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);

    // Explicit mode -> 403 FILESYSTEM_BROWSE_DISABLED
    const disabledRes = await runtime.app.request('/api/files/browse?scope=filesystem', {
      headers: { Cookie: adminCookie },
    });
    expect(disabledRes.status).toBe(403);
    const disabledBody = (await disabledRes.json()) as { code?: string };
    expect(disabledBody.code).toBe('FILESYSTEM_BROWSE_DISABLED');

    // Invalid scope -> 400
    const invalidScopeRes = await runtime.app.request('/api/files/browse?scope=everything', {
      headers: { Cookie: adminCookie },
    });
    expect(invalidScopeRes.status).toBe(400);
  });

  test('browseFilesystemDir hides system dirs, configDir, .incomplete, files, and escaping symlinks and rejects direct access', async () => {
    mkdirSync(path.join(tempRoot, '.incomplete'), { recursive: true });
    mkdirSync(path.join(tempRoot, '.bro-watch-tmp-123'), { recursive: true });
    writeFileSync(path.join(tempRoot, 'visible-file.txt'), 'not-a-dir', 'utf8');

    const linkToRoot = path.join(tempRoot, 'link-to-root');
    const linkToEtc = path.join(tempRoot, 'link-to-etc');
    const linkToConfig = path.join(tempRoot, 'link-to-config');
    const linkToIncomplete = path.join(tempRoot, 'link-to-incomplete');
    const danglingLink = path.join(tempRoot, 'dangling-link');
    const linkToMovies = path.join(tempRoot, 'link-to-movies');

    symlinkSync('/', linkToRoot);
    symlinkSync(fakeEtcDir, linkToEtc);
    symlinkSync(configDir, linkToConfig);
    symlinkSync(path.join(tempRoot, '.incomplete'), linkToIncomplete);
    symlinkSync(path.join(tempRoot, 'does-not-exist'), danglingLink);
    symlinkSync(moviesRoot, linkToMovies);

    const denylist = [fakeEtcDir, fakeAppDir];
    const listing = browseFilesystemDir(tempRoot, {
      configDir,
      denylistedSystemRoots: denylist,
    });

    expect(listing.mountRoot).toBe('/');
    expect(listing.files).toEqual([]);
    expect(listing.directories.map((d) => d.name)).toEqual(['link-to-movies', 'movies', 'tv']);

    // Real "/" browse hides OS system dirs like /etc, /var, /usr, /tmp
    const rootListing = browseFilesystemDir('/', { configDir });
    expect(rootListing.path).toBe('/');
    expect(rootListing.mountRoot).toBe('/');
    expect(rootListing.parentPath).toBeNull();
    expect(rootListing.files).toEqual([]);
    const rootNames = new Set(rootListing.directories.map((d) => d.name));
    for (const hidden of ['etc', 'var', 'tmp', 'usr', 'bin', 'sbin', 'dev']) {
      expect(rootNames.has(hidden)).toBe(false);
    }

    // Direct access to denylisted paths, configDir, and bad symlinks returns 403
    for (const forbidden of [
      fakeEtcDir,
      fakeAppDir,
      configDir,
      linkToRoot,
      path.join(linkToRoot, 'movies'),
      linkToEtc,
      linkToConfig,
    ]) {
      let caught: unknown;
      try {
        browseFilesystemDir(forbidden, { configDir, denylistedSystemRoots: denylist });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FilesystemError);
      expect((caught as FilesystemError).statusCode).toBe(403);
      expect((caught as FilesystemError).code).toBe('SYSTEM_PATH_FORBIDDEN');
    }

    for (const incompleteTarget of [path.join(tempRoot, '.incomplete'), linkToIncomplete]) {
      let caught: unknown;
      try {
        browseFilesystemDir(incompleteTarget, { configDir, denylistedSystemRoots: denylist });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FilesystemError);
      expect((caught as FilesystemError).statusCode).toBe(403);
      expect((caught as FilesystemError).code).toBe('INCOMPLETE_DIR_FORBIDDEN');
    }

    expect(() =>
      browseFilesystemDir(danglingLink, { configDir, denylistedSystemRoots: denylist }),
    ).toThrow(FilesystemError);

    // HTTP route check against real /etc
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    const etcRes = await runtime.app.request(
      `/api/files/browse?scope=filesystem&path=${encodeURIComponent('/etc')}`,
      { headers: { Cookie: adminCookie } },
    );
    expect(etcRes.status).toBe(403);
    expect(((await etcRes.json()) as { code?: string }).code).toBe('SYSTEM_PATH_FORBIDDEN');
  });

  test('POST /api/files/mkdir remains strictly confined to effective media roots in dynamic and explicit modes', async () => {
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    // No library roots configured yet -> 403 NO_MEDIA_ROOTS
    const beforeRootRes = await runtime.app.request('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ parentPath: moviesRoot, name: 'Action' }),
    });
    expect(beforeRootRes.status).toBe(403);

    // Save moviesRoot as Library Root
    const saveRes = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'movies', label: 'Movies', containerPath: moviesRoot }],
      }),
    });
    expect(saveRes.status).toBe(200);

    // Outside configured Library Root (tvRoot) -> still 403
    const outsideRes = await runtime.app.request('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ parentPath: tvRoot, name: 'SciFi' }),
    });
    expect(outsideRes.status).toBe(403);

    // Inside configured Library Root -> 201 immediately without restart
    const insideRes = await runtime.app.request('/api/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ parentPath: moviesRoot, name: 'Action' }),
    });
    expect(insideRes.status).toBe(201);
    expect(existsSync(path.join(moviesRoot, 'Action'))).toBe(true);
  });

  test('PUT /api/settings validates libraryRoots containerPath via missing-suffix canonicalization and enforces explicit mode bounds', async () => {
    const linkToRoot = path.join(tempRoot, 'sym-root');
    const linkToEtc = path.join(tempRoot, 'sym-etc');
    const linkToCfg = path.join(tempRoot, 'sym-cfg');
    const danglingSym = path.join(tempRoot, 'sym-dangling');
    symlinkSync('/', linkToRoot);
    symlinkSync(fakeEtcDir, linkToEtc);
    symlinkSync(configDir, linkToCfg);
    symlinkSync(path.join(tempRoot, 'missing-target'), danglingSym);

    const dynamicRuntime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir, '/etc', '/lib32', '/libx32'],
      dbPath: ':memory:',
    });
    runtimes.push(dynamicRuntime);
    const dynCookie = await loginAs(dynamicRuntime.app, 'admin', 'AdminPassword123!');

    // Non-existent clean path is accepted (preserves settings.test.ts behavior)
    const nonExistentOk = await dynamicRuntime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: dynCookie },
      body: JSON.stringify({
        libraryRoots: [
          {
            id: 'future-lib',
            label: 'Future Library',
            containerPath: path.join(tempRoot, 'future-mount', 'movies'),
          },
        ],
      }),
    });
    expect(nonExistentOk.status).toBe(200);

    // Invalid, denylisted, or escaping paths -> 400
    for (const badPath of [
      '/',
      '/etc',
      '/lib32',
      '/libx32',
      fakeEtcDir,
      configDir,
      path.join(configDir, 'sub'),
      'relative/movies',
      `${moviesRoot}/../tv`,
      `${moviesRoot}\\sub`,
      `${moviesRoot}\0bad`,
      path.join(moviesRoot, '.incomplete'),
      linkToRoot,
      path.join(linkToRoot, 'movies'),
      linkToEtc,
      linkToCfg,
      danglingSym,
    ]) {
      const res = await dynamicRuntime.app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: dynCookie },
        body: JSON.stringify({
          libraryRoots: [{ id: 'bad', label: 'Bad', containerPath: badPath }],
        }),
      });
      expect(res.status).toBe(400);
    }

    // Explicit mode rejects Library Root outside MEDIA_ROOTS with 400, accepts inside MEDIA_ROOTS
    const explicitRuntime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_ROOTS: moviesRoot,
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      dbPath: ':memory:',
    });
    runtimes.push(explicitRuntime);
    const expCookie = await loginAs(explicitRuntime.app, 'admin', 'AdminPassword123!');

    const outsideExplicit = await explicitRuntime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: expCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'tv', label: 'TV', containerPath: tvRoot }],
      }),
    });
    expect(outsideExplicit.status).toBe(400);
    expect(((await outsideExplicit.json()) as { code?: string }).code).toBe(
      'PATH_OUTSIDE_MEDIA_ROOTS',
    );

    const insideExplicit = await explicitRuntime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: expCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'movies', label: 'Movies', containerPath: moviesRoot }],
      }),
    });
    expect(insideExplicit.status).toBe(200);
  });

  test('dynamic Library Roots take effect immediately for downloads + subtitles staging, guard active root removal with 409, and finalize cleanly', async () => {
    const adapter = new FakeDownloaderAdapter();
    const subtitleProvider = new FakeSubtitleProvider();
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      enableStorageReadinessCheck: true,
      downloaderAdapter: adapter,
      subtitleProvider,
      minMediaBytes: 1024,
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    // First-run /api/ready passes with empty Library Roots
    const readyFirstRun = await runtime.app.request('/api/ready');
    expect(readyFirstRun.status).toBe(200);
    const readyFirstBody = (await readyFirstRun.json()) as {
      ok: boolean;
      checks: { storage: { ok: boolean } };
    };
    expect(readyFirstBody.ok).toBe(true);
    expect(readyFirstBody.checks.storage.ok).toBe(true);

    // Save two Library Roots dynamically without restart
    const saveRes = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [
          { id: 'movies', label: 'Movies', containerPath: moviesRoot },
          { id: 'tv', label: 'TV', containerPath: tvRoot },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);

    // Enqueue download with attached subtitle into moviesRoot
    const enqueueRes = await runtime.app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        year: '2010',
        sourceUrl: 'https://cdn.example.com/inception.mkv',
        destinationBaseDir: moviesRoot,
        extension: '.mkv',
        useJellyfinNaming: true,
        subtitles: [{ providerFileId: 'sub-42', language: 'en' }],
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const enqueueBody = (await enqueueRes.json()) as {
      download: { id: number; destinationRoot: string; stagingDir: string; aria2Gid: string };
      subtitleWarnings?: unknown[];
    };
    expect(enqueueBody.subtitleWarnings).toBeUndefined();
    expect(enqueueBody.download.destinationRoot).toBe(moviesRoot);
    expect(enqueueBody.download.stagingDir).toBe(
      path.join(moviesRoot, '.incomplete', String(enqueueBody.download.id)),
    );

    const stagedSubDir = path.join(
      moviesRoot,
      '.incomplete',
      'subtitles',
      String(enqueueBody.download.id),
    );
    expect(existsSync(stagedSubDir)).toBe(true);

    // Attempting to remove moviesRoot while download is active -> 409 LIBRARY_ROOT_IN_USE
    const removeActiveRes = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'tv', label: 'TV', containerPath: tvRoot }],
      }),
    });
    expect(removeActiveRes.status).toBe(409);
    expect(((await removeActiveRes.json()) as { code?: string }).code).toBe(
      'LIBRARY_ROOT_IN_USE',
    );

    // Updating label while keeping moviesRoot is allowed (200)
    const renameLabelRes = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [
          { id: 'movies', label: '4K Movies', containerPath: moviesRoot },
          { id: 'tv', label: 'TV', containerPath: tvRoot },
        ],
      }),
    });
    expect(renameLabelRes.status).toBe(200);

    // Complete staged media + pollOnce -> moves both video and subtitle into moviesRoot
    mkdirSync(enqueueBody.download.stagingDir, { recursive: true });
    writeFakeMkv(path.join(enqueueBody.download.stagingDir, 'video.mkv'));
    adapter.tasks.set(enqueueBody.download.aria2Gid, {
      gid: enqueueBody.download.aria2Gid,
      status: 'complete',
      totalLength: 4096,
      completedLength: 4096,
      downloadSpeed: 0,
      files: [],
    });

    await runtime.downloadManager.pollOnce();

    const finalVideo = path.join(moviesRoot, 'Inception (2010)', 'Inception (2010).mkv');
    const finalSub = path.join(moviesRoot, 'Inception (2010)', 'Inception (2010).en.srt');
    expect(existsSync(finalVideo)).toBe(true);
    expect(existsSync(finalSub)).toBe(true);
    expect(readFileSync(finalSub, 'utf8')).toContain('Hello dynamic root');
    expect(existsSync(stagedSubDir)).toBe(false);

    // Once completed, removing moviesRoot succeeds (200)
    const removeAfterDoneRes = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'tv', label: 'TV', containerPath: tvRoot }],
      }),
    });
    expect(removeAfterDoneRes.status).toBe(200);
  });

  test('in-flight finalization and startup reconciliation retain validated row.destination_root even if libraryRoots changed out-of-band', async () => {
    const adapter = new FakeDownloaderAdapter();
    const subtitleProvider = new FakeSubtitleProvider();
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      downloaderAdapter: adapter,
      subtitleProvider,
      minMediaBytes: 1024,
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'movies', label: 'Movies', containerPath: moviesRoot }],
      }),
    });

    const enqueueRes = await runtime.app.request('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0133093',
        title: 'The Matrix',
        year: '1999',
        sourceUrl: 'https://cdn.example.com/matrix.mkv',
        destinationBaseDir: moviesRoot,
        extension: '.mkv',
        useJellyfinNaming: true,
        subtitles: [{ providerFileId: 'sub-99', language: 'en' }],
      }),
    });
    expect(enqueueRes.status).toBe(201);
    const { download } = (await enqueueRes.json()) as {
      download: { id: number; stagingDir: string; aria2Gid: string };
    };

    // Simulate out-of-band DB settings edit removing moviesRoot while download is in-flight
    runtime.db
      .query("UPDATE settings SET value_json = ? WHERE key = 'libraryRoots'")
      .run(JSON.stringify([{ id: 'tv', label: 'TV', containerPath: tvRoot }]));

    // Ensure validated row root includes moviesRoot, while rejecting denylisted /etc
    const withValidRow = getEffectiveMediaRootsWithRowRoot(
      runtime.db,
      runtime.config,
      moviesRoot,
      [fakeEtcDir, fakeAppDir],
    );
    expect(withValidRow).toContain(moviesRoot);
    expect(withValidRow).toContain(tvRoot);

    const withBadRow = getEffectiveMediaRootsWithRowRoot(
      runtime.db,
      runtime.config,
      fakeEtcDir,
      [fakeEtcDir, fakeAppDir],
    );
    expect(withBadRow).not.toContain(fakeEtcDir);

    // Stage completed file and run startup reconciliation -> still finalizes cleanly
    mkdirSync(download.stagingDir, { recursive: true });
    writeFakeMkv(path.join(download.stagingDir, 'matrix.mkv'));
    adapter.tasks.set(download.aria2Gid, {
      gid: download.aria2Gid,
      status: 'complete',
      totalLength: 4096,
      completedLength: 4096,
      downloadSpeed: 0,
      files: [],
    });

    const summary = await runtime.downloadManager.reconcileOnStartup();
    expect(summary.completed).toBe(1);
    expect(
      existsSync(path.join(moviesRoot, 'The Matrix (1999)', 'The Matrix (1999).mkv')),
    ).toBe(true);
    expect(
      existsSync(path.join(moviesRoot, 'The Matrix (1999)', 'The Matrix (1999).en.srt')),
    ).toBe(true);
  });

  test('checkStorageReadiness checks CONFIG_DIR and active dynamic Library Roots without checking /', async () => {
    const missingRoot = path.join(tempRoot, 'unmounted-share');
    const runtime = createAppRuntime({
      config: loadConfig({
        CONFIG_DIR: configDir,
        MEDIA_DIR: path.join(tempRoot, 'unused-media-dir'),
        ADMIN_USERNAME: 'admin',
        ADMIN_PASSWORD: 'AdminPassword123!',
      }),
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      enableStorageReadinessCheck: true,
      dbPath: ':memory:',
    });
    runtimes.push(runtime);
    const adminCookie = await loginAs(runtime.app, 'admin', 'AdminPassword123!');

    // 1. Empty libraryRoots on first run -> ready (200)
    expect((await runtime.app.request('/api/ready')).status).toBe(200);
    expect(checkStorageReadiness(runtime.config, runtime.db, [fakeEtcDir, fakeAppDir])).toEqual({
      ok: true,
    });

    // 2. Saving a non-existent/unmounted Library Root -> readiness becomes 503
    const saveMissing = await runtime.app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        libraryRoots: [{ id: 'missing', label: 'Unmounted', containerPath: missingRoot }],
      }),
    });
    expect(saveMissing.status).toBe(200);
    const unreadyRes = await runtime.app.request('/api/ready');
    expect(unreadyRes.status).toBe(503);

    // 3. Mounting/creating the Library Root -> readiness recovers to 200
    mkdirSync(missingRoot, { recursive: true });
    expect((await runtime.app.request('/api/ready')).status).toBe(200);

    // 4. Read-only Library Root -> readiness returns 503 (non-root user)
    if (process.getuid?.() !== 0) {
      chmodSync(missingRoot, 0o555);
      try {
        expect((await runtime.app.request('/api/ready')).status).toBe(503);
      } finally {
        chmodSync(missingRoot, 0o755);
      }
    }

    // 5. Fallback MEDIA_DIR works when libraryRoots is empty and MEDIA_DIR is writable
    const fallbackMediaDir = path.join(tempRoot, 'fallback-media');
    mkdirSync(fallbackMediaDir, { recursive: true });
    const fallbackCfg = loadConfig({
      CONFIG_DIR: configDir,
      MEDIA_DIR: fallbackMediaDir,
    });
    const fallbackRuntime = createAppRuntime({
      config: fallbackCfg,
      denylistedSystemRoots: [fakeEtcDir, fakeAppDir],
      dbPath: ':memory:',
    });
    runtimes.push(fallbackRuntime);
    expect(
      getEffectiveMediaRoots(fallbackRuntime.db, fallbackCfg, [fakeEtcDir, fakeAppDir]),
    ).toEqual([fallbackMediaDir]);
  });
});
