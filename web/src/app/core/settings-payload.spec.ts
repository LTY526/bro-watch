import { describe, expect, it } from 'bun:test';
import {
  buildCreditsSettingsUpdatePayload,
  buildDownloaderUpdatePayload,
  buildJellyfinUpdatePayload,
  buildStorageUpdatePayload,
  buildStreamAddonUpdatePayload,
  buildTestJellyfinPayload,
  buildTestManifestPayload,
  formatSpeedLimitSetting,
  normalizeExcludedLibraryIds,
  normalizeExcludedTags,
  parseExcludedTagInput,
  parseSpeedLimit,
  slugifyRootId,
  speedLimitToKbps,
} from './settings-payload';

describe('Write-Only Settings Payload Builders', () => {
  it('omits aiostreamsManifestUrl when input is blank so stored secrets are never overwritten', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: '   ',
      clearManifestUrl: false,
      cachedOnlyDefault: true,
    });

    expect(payload).toEqual({ cachedOnlyDefault: true });
    expect('aiostreamsManifestUrl' in payload).toBe(false);
    expect('clearAIOStreamsUrl' in payload).toBe(false);
  });

  it('sends aiostreamsManifestUrl when provided and never sends clearAIOStreamsUrl together', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: '  https://addon.example.com/secret/manifest.json  ',
      clearManifestUrl: false,
      cachedOnlyDefault: false,
    });

    expect(payload).toEqual({
      cachedOnlyDefault: false,
      aiostreamsManifestUrl: 'https://addon.example.com/secret/manifest.json',
    });
    expect('clearAIOStreamsUrl' in payload).toBe(false);
  });

  it('sends clearAIOStreamsUrl exclusively when clearing stored manifest URL', () => {
    const payload = buildStreamAddonUpdatePayload({
      manifestUrlInput: 'https://ignored.example.com/manifest.json',
      clearManifestUrl: true,
      cachedOnlyDefault: true,
    });

    expect(payload).toEqual({
      cachedOnlyDefault: true,
      clearAIOStreamsUrl: true,
    });
    expect('aiostreamsManifestUrl' in payload).toBe(false);
  });

  it('omits jellyfinApiKey when blank and preserves existing stored API key', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: true,
      jellyfinUrl: '  http://192.168.1.10:8096  ',
      apiKeyInput: '',
      clearApiKey: false,
    });

    expect(payload).toEqual({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
    });
    expect('jellyfinApiKey' in payload).toBe(false);
    expect('clearJellyfinApiKey' in payload).toBe(false);
  });

  it('sends clearJellyfinApiKey exclusively and normalizes blank jellyfinUrl to null', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: false,
      jellyfinUrl: '   ',
      apiKeyInput: 'should-not-be-sent',
      clearApiKey: true,
    });

    expect(payload).toEqual({
      jellyfinEnabled: false,
      jellyfinUrl: null,
      clearJellyfinApiKey: true,
    });
    expect('jellyfinApiKey' in payload).toBe(false);
  });

  it('normalizes libraryRoots and omits blank jellyfinPath', () => {
    const payload = buildStorageUpdatePayload({
      jellyfinNamingEnabled: true,
      libraryRoots: [
        {
          id: ' movies ',
          label: ' Movies ',
          containerPath: ' /media/movies ',
          jellyfinPath: ' /data/movies ',
        },
        {
          id: 'tv',
          label: 'TV Shows',
          containerPath: '/media/tv',
          jellyfinPath: '   ',
        },
      ],
    });

    expect(payload).toEqual({
      jellyfinNamingEnabled: true,
      libraryRoots: [
        {
          id: 'movies',
          label: 'Movies',
          containerPath: '/media/movies',
          jellyfinPath: '/data/movies',
        },
        {
          id: 'tv',
          label: 'TV Shows',
          containerPath: '/media/tv',
        },
      ],
    });
  });

  it('builds downloader settings payload with clean integers and default unlimited speed', () => {
    expect(
      buildDownloaderUpdatePayload({
        maxConcurrentDownloads: 4,
        downloadSplit: 12,
        downloadSpeedLimit: '',
      }),
    ).toEqual({
      maxConcurrentDownloads: 4,
      downloadSplit: 12,
      downloadSpeedLimit: '0',
    });

    expect(
      buildDownloaderUpdatePayload({
        maxConcurrentDownloads: 3,
        downloadSplit: 16,
        downloadSpeedLimit: '50M',
        downloadPerFileSpeedLimit: '15M',
      }),
    ).toEqual({
      maxConcurrentDownloads: 3,
      downloadSplit: 16,
      downloadSpeedLimit: '50M',
      downloadPerFileSpeedLimit: '15M',
    });

    expect(parseSpeedLimit('0')).toEqual({ value: 0, unit: 'M' });
    expect(parseSpeedLimit('25M')).toEqual({ value: 25, unit: 'M' });
    expect(parseSpeedLimit('500K')).toEqual({ value: 500, unit: 'K' });
    expect(parseSpeedLimit('2G')).toEqual({ value: 2048, unit: 'M' });
    expect(formatSpeedLimitSetting(0, 'M')).toBe('0');
    expect(formatSpeedLimitSetting(15, 'M')).toBe('15M');
    expect(formatSpeedLimitSetting(512, 'K')).toBe('512K');
    expect(speedLimitToKbps(10, 'M')).toBe(10240);
    expect(speedLimitToKbps(500, 'K')).toBe(500);
  });

  it('builds test payloads omitting blank secrets so backend tests saved credentials', () => {
    expect(buildTestManifestPayload('   ')).toEqual({});
    expect(buildTestManifestPayload(' https://addon.example.com/manifest.json ')).toEqual({
      manifestUrl: 'https://addon.example.com/manifest.json',
    });

    expect(buildTestJellyfinPayload('', '')).toEqual({});
    expect(buildTestJellyfinPayload(' http://jf:8096 ', '')).toEqual({
      jellyfinUrl: 'http://jf:8096',
    });
    expect(buildTestJellyfinPayload('http://jf:8096', ' secret-token ')).toEqual({
      jellyfinUrl: 'http://jf:8096',
      jellyfinApiKey: 'secret-token',
    });
  });

  it('generates unique library root slug IDs', () => {
    expect(slugifyRootId('Movies', [])).toBe('movies');
    expect(slugifyRootId('Movies', ['movies'])).toBe('movies-2');
    expect(slugifyRootId('4K Movies!', ['4k-movies', '4k-movies-2'])).toBe('4k-movies-3');
  });

  it('normalizes and serializes jellyfinExcludedLibraryIds and jellyfinExcludedTags in Jellyfin payload', () => {
    const payload = buildJellyfinUpdatePayload({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
      apiKeyInput: '',
      clearApiKey: false,
      jellyfinExcludedLibraryIds: [' lib-private ', '', 'lib-archive', 'lib-private', '   '],
      jellyfinExcludedTags: [' Private ', 'HIDDEN', 'private', '', 'Kids-Only '],
    });

    expect(payload).toEqual({
      jellyfinEnabled: true,
      jellyfinUrl: 'http://192.168.1.10:8096',
      jellyfinExcludedLibraryIds: ['lib-private', 'lib-archive'],
      jellyfinExcludedTags: ['private', 'hidden', 'kids-only'],
    });
  });

  it('parses comma-separated excluded tag input and normalizes library IDs and tags', () => {
    expect(parseExcludedTagInput(' Private, HIDDEN , , private ,  archive ')).toEqual([
      'private',
      'hidden',
      'archive',
    ]);
    expect(normalizeExcludedLibraryIds([' lib-a ', 'lib-b', 'lib-a', ''])).toEqual([
      'lib-a',
      'lib-b',
    ]);
    expect(normalizeExcludedTags([' TagOne ', 'tagone', 'TAGTWO', '   '])).toEqual([
      'tagone',
      'tagtwo',
    ]);
  });

  it('builds request credits and timezone settings payload cleanly', () => {
    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: true,
        defaultDailyCredits: 5,
        serverTimezone: '  Asia/Singapore  ',
      }),
    ).toEqual({
      creditsEnabled: true,
      defaultDailyCredits: 5,
      serverTimezone: 'Asia/Singapore',
    });

    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: false,
        defaultDailyCredits: 0,
        serverTimezone: '   ',
      }),
    ).toEqual({
      creditsEnabled: false,
      defaultDailyCredits: 0,
      serverTimezone: 'UTC',
    });

    expect(
      buildCreditsSettingsUpdatePayload({
        creditsEnabled: true,
        defaultDailyCredits: 2500,
        serverTimezone: 'America/New_York',
      }),
    ).toEqual({
      creditsEnabled: true,
      defaultDailyCredits: 1000,
      serverTimezone: 'America/New_York',
    });
  });
});
