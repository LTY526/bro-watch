import { describe, expect, it } from 'bun:test';
import type { BatchMatchEpisodeResult, ParsedStreamDTO } from '../../core/models';
import {
  SOURCE_PICKER_BATCH_SIZE,
  SOURCE_PICKER_RESOLUTIONS,
  type SourcePickerPreferenceField,
  type StorageLike,
  applyAlternativeSelection,
  buildDirectDownloadPayloads,
  buildFulfillRequestPayload,
  createBatchReviewRows,
  filterAndSortStreams,
  formatBatchDirectDownloadToast,
  formatSingleDirectDownloadToast,
  formatStreamAudioSummary,
  formatStreamMetadataSummary,
  getSourcePickerPrefsStorageKey,
  groupSelectionsBySeason,
  nextStreamBatchLimit,
  parseStoredSourcePickerPreferences,
  readLocalSourcePickerPreferences,
  requiresUncachedConfirmation,
  resolveSourcePickerPreferencesMerge,
  shouldShowAlternativeSelector,
  sliceVisibleStreams,
  writeLocalSourcePickerPreferences,
} from './source-picker.utils';

function makeStream(overrides: Partial<ParsedStreamDTO> = {}): ParsedStreamDTO {
  return {
    id: 'stream-1',
    playable: true,
    unsupportedReason: null,
    url: 'https://cdn.example.com/media/s01e01.mkv',
    proxyHeaders: null,
    rejectedHeaders: [],
    filename: 'Show.S01E01.2160p.WEB-DL.HEVC.HDR-GROUPA.mkv',
    sizeBytes: 4_000_000_000,
    resolution: '2160p',
    codec: 'HEVC',
    hdr: ['HDR10'],
    audio: ['DDP5.1'],
    releaseGroup: 'GROUPA',
    bingeGroup: 'group-a-2160p',
    cacheStatus: 'cached',
    addonName: 'StreamAddon',
    rawName: '2160p HEVC',
    rawDescription: 'Show.S01E01.2160p.WEB-DL.HEVC.HDR-GROUPA.mkv\n4.0 GB',
    sourceFingerprint: {
      releaseGroup: 'GROUPA',
      resolution: '2160p',
      codec: 'HEVC',
      hdr: ['HDR10'],
      audio: ['DDP5.1'],
      sizeBytes: 4_000_000_000,
      bingeGroup: 'group-a-2160p',
      filename: 'Show.S01E01.2160p.WEB-DL.HEVC.HDR-GROUPA.mkv',
      cacheStatus: 'cached',
    },
    ...overrides,
  };
}

describe('source-picker.utils', () => {
  it('filters by cachedOnly, resolution, text query, and sorts by size while distinguishing unsupported rows', () => {
    const cached4k = makeStream({
      id: 's1',
      resolution: '2160p',
      sizeBytes: 6_000_000_000,
      cacheStatus: 'cached',
      releaseGroup: 'FLUX',
      filename: 'Show.S01E01.2160p.FLUX.mkv',
    });
    const uncached1080 = makeStream({
      id: 's2',
      resolution: '1080p',
      sizeBytes: 2_000_000_000,
      cacheStatus: 'uncached',
      releaseGroup: 'NTb',
      filename: 'Show.S01E01.1080p.NTb.mkv',
    });
    const unknown4k = makeStream({
      id: 's3',
      resolution: '4K',
      sizeBytes: 8_000_000_000,
      cacheStatus: 'unknown',
      releaseGroup: 'SYNCOPY',
      filename: 'Show.S01E01.4K.SYNCOPY.mkv',
    });
    const unsupported = makeStream({
      id: 's4',
      playable: false,
      unsupportedReason: 'external',
      url: null,
      resolution: null,
      sizeBytes: null,
      cacheStatus: 'unknown',
      filename: null,
      rawName: 'External link',
    });

    const all = [cached4k, uncached1080, unknown4k, unsupported];

    // Cached only ON keeps cached playable streams + unsupported informational rows when resolution is 'all'
    const cachedOnly = filterAndSortStreams(all, {
      resolution: 'all',
      cachedOnly: true,
      query: '',
      sort: 'addon',
    });
    expect(cachedOnly.map((s) => s.id)).toEqual(['s1', 's4']);

    // Resolution 2160p normalizes '4K' to '2160p' and excludes unsupported rows
    const only4kSortedDesc = filterAndSortStreams(all, {
      resolution: '2160p',
      cachedOnly: false,
      query: '',
      sort: 'size_desc',
    });
    expect(only4kSortedDesc.map((s) => s.id)).toEqual(['s3', 's1']);

    // Text filter + size ascending
    const queryFiltered = filterAndSortStreams(all, {
      resolution: 'all',
      cachedOnly: false,
      query: 'ntb',
      sort: 'size_asc',
    });
    expect(queryFiltered.map((s) => s.id)).toEqual(['s2']);
  });

  it('triggers uncached confirmation gate strictly for playable uncached streams (D06)', () => {
    expect(requiresUncachedConfirmation(makeStream({ cacheStatus: 'cached' }))).toBe(false);
    expect(requiresUncachedConfirmation(makeStream({ cacheStatus: 'unknown' }))).toBe(false);
    expect(
      requiresUncachedConfirmation(makeStream({ cacheStatus: 'uncached', playable: true })),
    ).toBe(true);
    expect(
      requiresUncachedConfirmation(makeStream({ cacheStatus: 'uncached', playable: false })),
    ).toBe(false);
    expect(requiresUncachedConfirmation(null)).toBe(false);
  });

  it('groups multi-season selections cleanly with Season 00 Specials ordered after regular seasons', () => {
    const grouped = groupSelectionsBySeason([
      { season: 0, episode: 1, requestItemId: 10 },
      { season: 2, episode: 2, requestItemId: 11 },
      { season: 1, episode: 3, requestItemId: 12 },
      { season: 1, episode: 1, requestItemId: 13 },
    ]);

    expect([...grouped.keys()]).toEqual([1, 2, 0]);
    expect(grouped.get(1)?.map((e) => e.episode)).toEqual([1, 3]);
  });

  it('defaults unmatched batch episodes to Keep Pending and builds a single atomic fulfill payload (E01-E04 download + E05 decline)', () => {
    const anchorStream = makeStream({ id: 'ep1', filename: 'Show.S01E01.mkv' });
    const episodes = [1, 2, 3, 4, 5].map((ep) => ({
      season: 1,
      episode: ep,
      episodeTitle: `Episode ${ep}`,
      requestItemId: 100 + ep,
    }));

    const matchResults: BatchMatchEpisodeResult[] = [
      {
        episode: 2,
        confidence: 'high',
        matchedStream: makeStream({
          id: 'ep2',
          filename: 'Show.S01E02.mkv',
          url: 'https://cdn.example.com/e2.mkv',
        }),
        alternatives: [],
      },
      {
        episode: 3,
        confidence: 'high',
        matchedStream: makeStream({
          id: 'ep3',
          filename: 'Show.S01E03.mkv',
          url: 'https://cdn.example.com/e3.mkv',
        }),
        alternatives: [],
      },
      {
        episode: 4,
        confidence: 'medium',
        matchedStream: makeStream({
          id: 'ep4',
          filename: 'Show.S01E04.mkv',
          url: 'https://cdn.example.com/e4.mkv',
        }),
        alternatives: [],
      },
      { episode: 5, confidence: 'none', matchedStream: null, alternatives: [] },
    ];

    const rows = createBatchReviewRows(
      1,
      episodes,
      1,
      anchorStream,
      [anchorStream],
      matchResults,
      true,
    );

    // Unmatched E05 defaults to 'pending' (Keep Pending)
    expect(rows[4].confidence).toBe('none');
    expect(rows[4].action).toBe('pending');

    // Admin overrides E05 to 'decline' with a reason
    rows[4] = { ...rows[4], action: 'decline', reason: 'No source available' };

    const payload = buildFulfillRequestPayload(rows, {
      expectedVersion: 3,
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
    });

    expect(payload.expectedVersion).toBe(3);
    expect(payload.dispositions.length).toBe(5);
    expect(payload.dispositions.slice(0, 4).every((d) => d.action === 'download')).toBe(true);
    expect(payload.dispositions[0].requestItemId).toBe(101);
    expect(payload.dispositions[0].destination).toEqual({
      dir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
    });
    expect(payload.dispositions[4]).toEqual({
      requestItemId: 105,
      action: 'decline',
      reason: 'No source available',
    });
  });

  it('shows alternative selector for unmatched rows with 1 or more candidates and selects alternatives[0] cleanly', () => {
    const anchorStream = makeStream({ id: 'ep1', filename: 'Show.S01E01.mkv' });
    const singleFallback = makeStream({
      id: 'ep2-alt-0',
      filename: 'Show.S01E02.1080p.mkv',
      resolution: '1080p',
    });
    const multiAlt0 = makeStream({
      id: 'ep3-alt-0',
      filename: 'Show.S01E03.1080p.A.mkv',
      resolution: '1080p',
    });
    const multiAlt1 = makeStream({
      id: 'ep3-alt-1',
      filename: 'Show.S01E03.720p.B.mkv',
      resolution: '720p',
    });

    const episodes = [
      { season: 1, episode: 1, episodeTitle: 'Ep 1', requestItemId: 201 },
      { season: 1, episode: 2, episodeTitle: 'Ep 2', requestItemId: 202 },
      { season: 1, episode: 3, episodeTitle: 'Ep 3', requestItemId: 203 },
      { season: 1, episode: 4, episodeTitle: 'Ep 4', requestItemId: 204 },
    ];

    const matchResults: BatchMatchEpisodeResult[] = [
      { episode: 2, confidence: 'none', matchedStream: null, alternatives: [singleFallback] },
      { episode: 3, confidence: 'none', matchedStream: null, alternatives: [multiAlt0, multiAlt1] },
      { episode: 4, confidence: 'none', matchedStream: null, alternatives: [] },
    ];

    const rows = createBatchReviewRows(
      1,
      episodes,
      1,
      anchorStream,
      [anchorStream],
      matchResults,
      true,
    );

    // Single-alternative unmatched row shows selector (does not discard candidate)
    expect(rows[1].selectedStream).toBeNull();
    expect(rows[1].action).toBe('pending');
    expect(shouldShowAlternativeSelector(rows[1])).toBe(true);

    // Selecting alternatives[0] assigns selectedStream and flips action to 'download'
    const selectedSingle = applyAlternativeSelection(rows[1], 'ep2-alt-0');
    expect(selectedSingle.selectedStream?.id).toBe('ep2-alt-0');
    expect(selectedSingle.action).toBe('download');

    // Multi-alternative unmatched row shows selector and selects alternatives[0] cleanly
    expect(rows[2].selectedStream).toBeNull();
    expect(shouldShowAlternativeSelector(rows[2])).toBe(true);
    const selectedFirstMulti = applyAlternativeSelection(rows[2], 'ep3-alt-0');
    expect(selectedFirstMulti.selectedStream?.id).toBe('ep3-alt-0');
    expect(selectedFirstMulti.action).toBe('download');

    // Zero-alternative unmatched row falls back to Fetch Streams button
    expect(shouldShowAlternativeSelector(rows[3])).toBe(false);
  });

  it('slices large filtered stream lists in batches of 25 and resets cleanly after filter changes', () => {
    const streams = Array.from({ length: 60 }, (_, idx) =>
      makeStream({
        id: `s-${idx + 1}`,
        resolution: idx % 2 === 0 ? '2160p' : '1080p',
        filename: `Show.S01E01.${idx + 1}.mkv`,
      }),
    );

    expect(SOURCE_PICKER_BATCH_SIZE).toBe(25);

    // Batch 1: first 25 streams, 35 remaining
    const batch1 = sliceVisibleStreams(streams, SOURCE_PICKER_BATCH_SIZE);
    expect(batch1.items.length).toBe(25);
    expect(batch1.visibleCount).toBe(25);
    expect(batch1.totalCount).toBe(60);
    expect(batch1.remainingCount).toBe(35);
    expect(batch1.hasMore).toBe(true);

    // Batch 2: nextStreamBatchLimit advances 25 -> 50
    const limit2 = nextStreamBatchLimit(SOURCE_PICKER_BATCH_SIZE, streams.length);
    expect(limit2).toBe(50);
    const batch2 = sliceVisibleStreams(streams, limit2);
    expect(batch2.items.length).toBe(50);
    expect(batch2.remainingCount).toBe(10);
    expect(batch2.hasMore).toBe(true);

    // Batch 3: clamps cleanly at total count (60)
    const limit3 = nextStreamBatchLimit(limit2, streams.length);
    expect(limit3).toBe(60);
    const batch3 = sliceVisibleStreams(streams, limit3);
    expect(batch3.items.length).toBe(60);
    expect(batch3.remainingCount).toBe(0);
    expect(batch3.hasMore).toBe(false);

    // Short list (<= 25) has no "Show more" button
    const smallSlice = sliceVisibleStreams(streams.slice(0, 12), SOURCE_PICKER_BATCH_SIZE);
    expect(smallSlice.visibleCount).toBe(12);
    expect(smallSlice.remainingCount).toBe(0);
    expect(smallSlice.hasMore).toBe(false);

    // Filtering + resetting limit to SOURCE_PICKER_BATCH_SIZE yields first 25 filtered streams
    const only4k = filterAndSortStreams(streams, {
      resolution: '2160p',
      cachedOnly: true,
      query: '',
      sort: 'addon',
    });
    expect(only4k.length).toBe(30);
    const resetSlice = sliceVisibleStreams(only4k, SOURCE_PICKER_BATCH_SIZE);
    expect(resetSlice.visibleCount).toBe(25);
    expect(resetSlice.remainingCount).toBe(5);
    expect(resetSlice.hasMore).toBe(true);
  });

  it('formats audio/channels/language/subtitle summaries and filters streams by those metadata fields', () => {
    const jpStream = makeStream({
      id: 'jp-1',
      audio: ['TrueHD', 'Atmos'],
      audioChannels: ['7.1'],
      languages: ['Japanese', 'English'],
      subtitles: ['English', 'Chinese'],
    });
    const frStream = makeStream({
      id: 'fr-1',
      audio: ['AAC'],
      audioChannels: ['2.0'],
      languages: ['French'],
      subtitles: [],
    });

    expect(formatStreamAudioSummary(jpStream)).toBe('TrueHD / Atmos · 7.1');
    expect(formatStreamMetadataSummary(jpStream)).toBe(
      'TrueHD / Atmos · 7.1 · Japanese, English · Sub: English, Chinese',
    );
    expect(formatStreamMetadataSummary(frStream)).toBe('AAC · 2.0 · French');

    const byChannel = filterAndSortStreams([jpStream, frStream], {
      resolution: 'all',
      cachedOnly: false,
      query: '7.1',
      sort: 'addon',
    });
    expect(byChannel.map((s) => s.id)).toEqual(['jp-1']);

    const bySub = filterAndSortStreams([jpStream, frStream], {
      resolution: 'all',
      cachedOnly: false,
      query: 'chinese',
      sort: 'addon',
    });
    expect(bySub.map((s) => s.id)).toEqual(['jp-1']);

    const byLang = filterAndSortStreams([jpStream, frStream], {
      resolution: 'all',
      cachedOnly: false,
      query: 'french',
      sort: 'addon',
    });
    expect(byLang.map((s) => s.id)).toEqual(['fr-1']);
  });

  it('includes 480p in SOURCE_PICKER_RESOLUTIONS and filters 480p/SD streams cleanly', () => {
    expect(SOURCE_PICKER_RESOLUTIONS).toEqual(['all', '2160p', '1080p', '720p', '480p']);

    const sdStream = makeStream({ id: 'sd-1', resolution: 'SD', filename: 'Show.S01E01.SD.mkv' });
    const res480Stream = makeStream({
      id: 'sd-2',
      resolution: '480p',
      filename: 'Show.S01E01.480p.mkv',
    });
    const hdStream = makeStream({
      id: 'hd-1',
      resolution: '1080p',
      filename: 'Show.S01E01.1080p.mkv',
    });

    const matched = filterAndSortStreams([sdStream, res480Stream, hdStream], {
      resolution: '480p',
      cachedOnly: false,
      query: '',
      sort: 'addon',
    });
    expect(matched.map((s) => s.id)).toEqual(['sd-1', 'sd-2']);
  });

  it('scopes Source Picker localStorage preferences by userId and validates stored JSON safely', () => {
    const backing = new Map<string, string>();
    const storage: StorageLike = {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
    };

    expect(getSourcePickerPrefsStorageKey(null)).toBeNull();
    expect(getSourcePickerPrefsStorageKey(0)).toBeNull();
    expect(getSourcePickerPrefsStorageKey(7)).toBe('bro-watch:source-picker-prefs:7');

    writeLocalSourcePickerPreferences(
      7,
      { resolution: '480p', sortOrder: 'size_desc', cachedOnly: false },
      storage,
    );
    writeLocalSourcePickerPreferences(
      8,
      { resolution: '2160p', sortOrder: 'size_asc', cachedOnly: true },
      storage,
    );

    expect(readLocalSourcePickerPreferences(7, storage)).toEqual({
      resolution: '480p',
      sortOrder: 'size_desc',
      cachedOnly: false,
    });
    expect(readLocalSourcePickerPreferences(8, storage)).toEqual({
      resolution: '2160p',
      sortOrder: 'size_asc',
      cachedOnly: true,
    });
    expect(readLocalSourcePickerPreferences(99, storage)).toBeNull();

    // Corrupt or invalid values fail cleanly to null
    expect(parseStoredSourcePickerPreferences('not-json')).toBeNull();
    expect(
      parseStoredSourcePickerPreferences(
        JSON.stringify({ resolution: '360p', sortOrder: 'addon', cachedOnly: true }),
      ),
    ).toBeNull();
    expect(
      parseStoredSourcePickerPreferences(
        JSON.stringify({ resolution: '1080p', sortOrder: 'invalid', cachedOnly: true }),
      ),
    ).toBeNull();
  });

  it('merges remote/local/default preferences without cachedOnlyDefault or in-flight GETs clobbering saved or clicked state', () => {
    // 1. Remote saved preferences win over cachedOnlyDefault (no clobber)
    expect(
      resolveSourcePickerPreferencesMerge({
        local: null,
        remote: {
          resolution: '1080p',
          sortOrder: 'size_desc',
          cachedOnly: false,
          isDefault: false,
          updatedAt: 1_700_000_000_000,
        },
        cachedOnlyDefault: true,
        userEditedFields: new Set(),
        current: { resolution: 'all', sortOrder: 'addon', cachedOnly: true },
      }),
    ).toEqual({
      resolution: '1080p',
      sortOrder: 'size_desc',
      cachedOnly: false,
    });

    // 2. When remote GET fails, local saved preferences win over cachedOnlyDefault
    expect(
      resolveSourcePickerPreferencesMerge({
        local: { resolution: '480p', sortOrder: 'size_asc', cachedOnly: false },
        remote: null,
        cachedOnlyDefault: true,
        userEditedFields: new Set(),
        current: { resolution: '480p', sortOrder: 'size_asc', cachedOnly: false },
      }),
    ).toEqual({
      resolution: '480p',
      sortOrder: 'size_asc',
      cachedOnly: false,
    });

    // 3. When both remote and local are absent, falls back to cachedOnlyDefault
    expect(
      resolveSourcePickerPreferencesMerge({
        local: null,
        remote: null,
        cachedOnlyDefault: false,
        userEditedFields: new Set(),
        current: { resolution: 'all', sortOrder: 'addon', cachedOnly: true },
      }),
    ).toEqual({
      resolution: 'all',
      sortOrder: 'addon',
      cachedOnly: false,
    });

    // 4. Fresh user clicks during an in-flight GET are never overwritten by the stale GET response
    const edited = new Set<SourcePickerPreferenceField>(['resolution', 'cachedOnly']);
    expect(
      resolveSourcePickerPreferencesMerge({
        local: { resolution: '720p', sortOrder: 'addon', cachedOnly: true },
        remote: {
          resolution: '1080p',
          sortOrder: 'size_desc',
          cachedOnly: true,
          isDefault: false,
          updatedAt: 1_700_000_000_000,
        },
        cachedOnlyDefault: true,
        userEditedFields: edited,
        current: { resolution: '480p', sortOrder: 'addon', cachedOnly: false },
      }),
    ).toEqual({
      resolution: '480p',
      sortOrder: 'size_desc',
      cachedOnly: false,
    });
  });

  it('attaches optional subtitles strictly to download dispositions and direct download payloads', () => {
    const anchorStream = makeStream({ id: 'ep1', filename: 'Show.S01E01.mkv' });
    const episodes = [
      { season: 1, episode: 1, episodeTitle: 'Ep 1', requestItemId: 301 },
      { season: 1, episode: 2, episodeTitle: 'Ep 2', requestItemId: 302 },
    ];
    const rows = createBatchReviewRows(1, episodes, 1, anchorStream, [anchorStream], [], true);
    rows[1] = { ...rows[1], action: 'decline', reason: 'Unavailable' };

    const subsMap = new Map([
      [
        '1:1',
        [
          {
            provider: 'opensubtitles' as const,
            providerFileId: '501',
            language: 'en',
            releaseName: 'Show.S01E01.FLUX',
          },
        ],
      ],
      [
        '1:2',
        [
          {
            provider: 'opensubtitles' as const,
            providerFileId: '502',
            language: 'en',
            releaseName: 'Show.S01E02.FLUX',
          },
        ],
      ],
    ]);

    const fulfillPayload = buildFulfillRequestPayload(rows, {
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
      subtitlesByEpisode: subsMap,
    });
    expect(fulfillPayload.dispositions[0].subtitles).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '501',
        language: 'en',
        releaseName: 'Show.S01E01.FLUX',
      },
    ]);
    // Non-download dispositions MUST never carry subtitles (backend rejects with 400)
    expect('subtitles' in fulfillPayload.dispositions[1]).toBe(false);

    const directPayloads = buildDirectDownloadPayloads(rows, {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'Show',
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
      subtitlesByEpisode: subsMap,
    });
    expect(directPayloads.length).toBe(1);
    expect(directPayloads[0].subtitles).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '501',
        language: 'en',
        releaseName: 'Show.S01E01.FLUX',
      },
    ]);
  });

  it('forwards posterUrl in buildDirectDownloadPayloads when provided and omits blank/null values', () => {
    const anchorStream = makeStream({ id: 'ep1', filename: 'Show.S01E01.mkv' });
    const rows = createBatchReviewRows(
      1,
      [{ season: 1, episode: 1, episodeTitle: 'Pilot' }],
      1,
      anchorStream,
      [anchorStream],
      [],
      false,
    );

    const payloads = buildDirectDownloadPayloads(rows, {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'Show',
      year: '2025',
      posterUrl: '  https://images.example.com/show-poster.jpg  ',
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
    });

    expect(payloads.length).toBe(1);
    expect(payloads[0].posterUrl).toBe('https://images.example.com/show-poster.jpg');

    const withoutPoster = buildDirectDownloadPayloads(rows, {
      mediaType: 'series',
      imdbId: 'tt1234567',
      title: 'Show',
      year: '2025',
      posterUrl: '   ',
      destinationDir: '/media/tv',
      useJellyfinNaming: true,
      collisionPolicy: 'error',
    });
    expect('posterUrl' in withoutPoster[0]).toBe(false);
  });

  it('distinguishes origin=direct tracking from pending user-request linkage in single and batch direct-download toasts', () => {
    const baseDl = {
      id: 1,
      requestId: 50,
      requestItemId: 500,
      mediaType: 'movie' as const,
      imdbId: 'tt1375666',
      title: 'Inception',
      seasonKey: -1,
      episodeKey: -1,
      status: 'queued' as const,
      aria2Gid: null,
      sourceUrlRedacted: null,
      sourceFingerprint: null,
      sourceProvider: 'aiostreams' as const,
      fileRole: 'video' as const,
      destinationRoot: '/media/movies',
      destinationPath: '/media/movies/Inception (2010)/Inception (2010).mkv',
      stagingDir: '/media/movies/.incomplete/1',
      collisionPolicy: 'error' as const,
      jellyfinNaming: true,
      expectedBytes: null,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytes: 0,
      etaSeconds: null,
      errorMessage: null,
      createdBy: 1,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      completedAt: null,
    };

    const baseReq = {
      id: 50,
      userId: 1,
      mediaType: 'movie' as const,
      imdbId: 'tt1375666',
      title: 'Inception',
      year: '2010',
      posterUrl: 'https://images.example.com/inception.jpg',
      note: null,
      status: 'downloading' as const,
      fulfillmentMode: 'download' as const,
      fulfillmentNote: null,
      declineReason: null,
      version: 1,
      counts: {
        total: 1,
        available: 0,
        downloading: 1,
        pending: 0,
        failed: 0,
        declined: 0,
        cancelled: 0,
      },
      progress: 0,
      items: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };

    // Single direct download with origin='direct' must NOT say "Linked to pending request"
    expect(
      formatSingleDirectDownloadToast('Inception', {
        download: baseDl,
        request: { ...baseReq, origin: 'direct' },
      }),
    ).toEqual({
      message: 'Queued Inception for download',
      detail: 'Tracked in Requests',
    });

    // Single direct download auto-linked to user's pending request
    expect(
      formatSingleDirectDownloadToast('Inception', {
        download: baseDl,
        request: { ...baseReq, origin: 'request' },
      }),
    ).toEqual({
      message: 'Queued Inception for download',
      detail: 'Linked to pending request',
    });

    // Older server omitting request object still reports linkage when requestId != null
    expect(
      formatSingleDirectDownloadToast('Inception', {
        download: baseDl,
      }),
    ).toEqual({
      message: 'Queued Inception for download',
      detail: 'Linked to pending request',
    });

    // Unlinked download
    expect(
      formatSingleDirectDownloadToast('Inception', {
        download: { ...baseDl, requestId: null },
      }),
    ).toEqual({
      message: 'Queued Inception for download',
    });

    // Batch pure direct download
    expect(
      formatBatchDirectDownloadToast(2, {
        downloads: [
          { ...baseDl, id: 1, requestId: 50 },
          { ...baseDl, id: 2, requestId: 50 },
        ],
        requests: [{ ...baseReq, id: 50, origin: 'direct' }],
      }),
    ).toEqual({
      message: 'Queued 2 episode downloads',
      detail: 'Tracked in Requests',
    });

    // Batch mixed: 1 auto-linked user request + 1 direct-tracked
    expect(
      formatBatchDirectDownloadToast(2, {
        downloads: [
          { ...baseDl, id: 1, requestId: 40 },
          { ...baseDl, id: 2, requestId: 50 },
        ],
        requests: [
          { ...baseReq, id: 40, origin: 'request' },
          { ...baseReq, id: 50, origin: 'direct' },
        ],
      }),
    ).toEqual({
      message: 'Queued 2 episode downloads',
      detail: 'Linked 1 to pending request · 1 tracked directly',
    });

    // Batch all user-request linked
    expect(
      formatBatchDirectDownloadToast(2, {
        downloads: [
          { ...baseDl, id: 1, requestId: 40 },
          { ...baseDl, id: 2, requestId: 40 },
        ],
        requests: [{ ...baseReq, id: 40, origin: 'request' }],
      }),
    ).toEqual({
      message: 'Queued 2 episode downloads',
      detail: 'Linked 2 to pending requests',
    });
  });
});
