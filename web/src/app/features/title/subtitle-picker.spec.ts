import { describe, expect, it } from 'bun:test';
import type {
  BatchSubtitleMatchResponse,
  SubtitleCandidateDTO,
  SubtitleTargetDTO,
  SubtitleTargetsResponse,
} from '../../core/models';
import {
  buildBatchSubtitleDownloadItems,
  buildBatchSubtitleMatchPayload,
  buildBatchSubtitleSelectionsMap,
  buildStandaloneDownloadItems,
  buildSubtitleSearchPayload,
  countBatchSelectedSubtitles,
  createBatchSubtitleRows,
  evaluateSubtitleQuotaGuard,
  formatPathResolutionReason,
  formatSubtitleTargetLabel,
  formatSubtitleTargetSourceBadge,
  formatSubtitleWarningsSummary,
  getAlternativesForLanguage,
  getTargetSubtitleBadges,
  groupSubtitleTargetsBySeason,
  isSubtitleTargetActionable,
  isSubtitleTargetActivelyDownloading,
  resolveAvailableLanguageChoices,
  resolveInitialSubtitleLanguages,
  shouldRefreshTargetsOnDownloadCompleted,
  summarizeSubtitleTargetsEligibility,
  swapBatchSubtitleSelection,
  targetHasAnySubtitleLanguage,
  toSubtitleSelectionInputs,
  toggleSubtitleCandidateSelection,
  toggleSubtitleLanguageSelection,
  validateBatchSubtitleMatchInput,
  validateSubtitleSearchInput,
} from './subtitle-picker.utils';

function makeCandidate(overrides: Partial<SubtitleCandidateDTO> = {}): SubtitleCandidateDTO {
  return {
    provider: 'opensubtitles',
    providerFileId: '9001',
    fileName: 'Dune.2021.2160p.WEB-DL.x265-FLUX.en.srt',
    release: 'Dune.2021.2160p.WEB-DL.x265-FLUX',
    language: 'en',
    extension: '.srt',
    downloadCount: 1250,
    rating: 8.6,
    fromTrusted: true,
    hearingImpaired: false,
    foreignPartsOnly: false,
    aiTranslated: false,
    machineTranslated: false,
    fps: 23.976,
    uploader: 'subber',
    matchScore: 95,
    bestMatch: true,
    ...overrides,
  };
}

function makeTarget(overrides: Partial<SubtitleTargetDTO> = {}): SubtitleTargetDTO {
  return {
    targetKey: 'series:1:1:path:/media/tv/Andor (2022)/Season 01/Andor - S01E01.mkv',
    mediaType: 'series',
    imdbId: 'tt9253284',
    season: 1,
    episode: 1,
    source: 'jellyfin',
    downloadId: null,
    downloadStatus: null,
    videoPath: '/media/tv/Andor (2022)/Season 01/Andor - S01E01.mkv',
    videoFilename: 'Andor - S01E01.mkv',
    pathResolved: true,
    existingSubtitles: [],
    stagedSubtitles: [],
    ...overrides,
  };
}

describe('subtitle-picker.utils', () => {
  it('resolves language choices and keeps at least one language active when toggling chips', () => {
    expect(resolveInitialSubtitleLanguages(['EN', 'zh-cn', 'en'])).toEqual(['en', 'zh-cn']);
    expect(resolveInitialSubtitleLanguages([])).toEqual(['en', 'zh-cn', 'zh-tw']);

    const choices = resolveAvailableLanguageChoices(['zh-tw', 'en'], ['vi']);
    expect(choices[0]).toBe('zh-tw');
    expect(choices[1]).toBe('en');
    expect(choices[2]).toBe('vi');
    expect(choices.includes('zh-cn')).toBe(true);

    // Toggling off the last remaining language keeps it selected
    expect(toggleSubtitleLanguageSelection(['en'], 'en')).toEqual(['en']);
    expect(toggleSubtitleLanguageSelection(['en', 'zh-cn'], 'en')).toEqual(['zh-cn']);
    expect(toggleSubtitleLanguageSelection(['en'], 'zh-tw')).toEqual(['en', 'zh-tw']);
  });

  it('distinguishes actionable vs unmapped targets and builds clear disabled hints', () => {
    const downloadingTarget = makeTarget({
      targetKey: 'movie:download:7',
      mediaType: 'movie',
      season: null,
      episode: null,
      source: 'downloading',
      downloadId: 7,
      downloadStatus: 'downloading',
      videoPath: '/media/movies/Dune (2021)/Dune (2021).mkv',
      videoFilename: 'Dune (2021).mkv',
      pathResolved: true,
    });
    const unmappedJellyfinTarget = makeTarget({
      targetKey: 'movie:jf:abc',
      mediaType: 'movie',
      season: null,
      episode: null,
      source: 'jellyfin',
      downloadId: null,
      videoPath: null,
      pathResolved: false,
      pathResolutionReason: 'UNMAPPED_JELLYFIN_PATH',
    });

    expect(isSubtitleTargetActionable(downloadingTarget)).toBe(true);
    expect(isSubtitleTargetActionable(unmappedJellyfinTarget)).toBe(false);
    expect(formatPathResolutionReason('UNMAPPED_JELLYFIN_PATH')).toContain('Library Root');
    expect(formatPathResolutionReason('FILE_NOT_FOUND')).toContain('not found');

    const emptyResponse: SubtitleTargetsResponse = {
      mediaType: 'movie',
      imdbId: 'tt1160419',
      hasConfiguredProvider: true,
      preferredLanguages: ['en'],
      targets: [],
    };
    const emptySummary = summarizeSubtitleTargetsEligibility(emptyResponse, 'movie');
    expect(emptySummary.canOpen).toBe(false);
    expect(emptySummary.disabledHint).toContain('Download this movie');

    const seriesEmptySummary = summarizeSubtitleTargetsEligibility(
      { ...emptyResponse, mediaType: 'series' },
      'series',
    );
    expect(seriesEmptySummary.canOpen).toBe(false);
    expect(seriesEmptySummary.disabledHint).toContain('Download at least one episode');

    const populatedSummary = summarizeSubtitleTargetsEligibility(
      {
        ...emptyResponse,
        targets: [downloadingTarget, unmappedJellyfinTarget],
      },
      'movie',
    );
    expect(populatedSummary.canOpen).toBe(true);
    expect(populatedSummary.actionableCount).toBe(1);
    expect(populatedSummary.unmappedCount).toBe(1);
    expect(populatedSummary.disabledHint).toBeNull();
  });

  it('groups eligible series targets by season with Specials last and formats multi-episode ranges', () => {
    const s0e1 = makeTarget({ targetKey: 's0e1', season: 0, episode: 1 });
    const s2e1 = makeTarget({ targetKey: 's2e1', season: 2, episode: 1 });
    const s1e2 = makeTarget({ targetKey: 's1e2', season: 1, episode: 2 });
    const s1e1 = makeTarget({
      targetKey: 's1e1',
      season: 1,
      episode: 1,
      multiEpisodeRange: { start: 1, end: 2 },
    });

    const groups = groupSubtitleTargetsBySeason([s0e1, s2e1, s1e2, s1e1]);
    expect(groups.map((g) => g.season)).toEqual([1, 2, 0]);
    expect(groups[0].targets.map((t) => t.episode)).toEqual([1, 2]);
    expect(groups[2].isSpecials).toBe(true);
    expect(formatSubtitleTargetLabel(s1e1)).toBe('S01E01-E02');
    expect(formatSubtitleTargetLabel(s1e2)).toBe('S01E02');
  });

  it('collects existing sidecar and staged/failed badges and checks missing languages cleanly', () => {
    const target = makeTarget({
      existingSubtitles: [{ filename: 'Andor - S01E01.en.srt', language: 'en', extension: '.srt' }],
      stagedSubtitles: [
        {
          id: 1,
          provider: 'opensubtitles',
          providerFileId: '201',
          language: 'zh-cn',
          extension: '.srt',
          releaseName: 'Andor.S01E01',
          status: 'staged',
          finalPath: null,
          errorMessage: null,
        },
        {
          id: 2,
          provider: 'opensubtitles',
          providerFileId: '202',
          language: 'zh-tw',
          extension: '.srt',
          releaseName: null,
          status: 'failed',
          finalPath: null,
          errorMessage: 'Quota exceeded',
        },
        {
          id: 3,
          provider: 'opensubtitles',
          providerFileId: '203',
          language: 'en',
          extension: '.srt',
          releaseName: null,
          status: 'moved',
          finalPath: '/media/tv/Andor - S01E01.en.srt',
          errorMessage: null,
        },
      ],
    });

    const badges = getTargetSubtitleBadges(target);
    expect(badges.map((b) => `${b.kind}:${b.label}`)).toEqual([
      'existing:EN',
      'staged:ZH-CN STAGED',
      'failed:ZH-TW FAILED',
    ]);
    expect(targetHasAnySubtitleLanguage(target, ['en'])).toBe(true);
    expect(targetHasAnySubtitleLanguage(target, ['zh-cn'])).toBe(true);
    expect(targetHasAnySubtitleLanguage(target, ['zh-tw'])).toBe(false);
    expect(targetHasAnySubtitleLanguage(target, ['ja'])).toBe(false);
  });

  it('matches download.completed SSE events against active title imdbId or target downloadId', () => {
    const targets = [makeTarget({ downloadId: 42, source: 'downloading', imdbId: 'tt9253284' })];

    expect(
      shouldRefreshTargetsOnDownloadCompleted(
        { seq: 1, downloadId: 99, imdbId: 'TT9253284' },
        'tt9253284',
        targets,
      ),
    ).toBe(true);
    expect(
      shouldRefreshTargetsOnDownloadCompleted(
        { seq: 2, downloadId: 42, imdbId: 'tt0000001' },
        'tt9253284',
        targets,
      ),
    ).toBe(true);
    expect(
      shouldRefreshTargetsOnDownloadCompleted(
        { seq: 3, downloadId: 100, imdbId: null },
        'tt9253284',
        targets,
      ),
    ).toBe(true);
    expect(
      shouldRefreshTargetsOnDownloadCompleted(
        { seq: 4, downloadId: 100, imdbId: 'tt1111111' },
        'tt9253284',
        targets,
      ),
    ).toBe(false);
  });

  it('validates and builds strict POST /api/subtitles/search payloads for IMDb and text-only queries', () => {
    expect(
      validateSubtitleSearchInput({
        matchImdb: false,
        imdbId: 'tt1160419',
        query: '   ',
        languages: ['en'],
      }),
    ).toContain('Enter a search term');

    expect(
      validateSubtitleSearchInput({
        matchImdb: true,
        imdbId: 'tt1160419',
        query: '',
        languages: [],
      }),
    ).toContain('at least one subtitle language');

    const imdbPayload = buildSubtitleSearchPayload({
      mediaType: 'series',
      imdbId: 'tt9253284',
      season: 1,
      episode: 3,
      query: '',
      matchImdb: true,
      languages: ['EN', 'zh-cn'],
      videoFilename: 'Andor.S01E03.1080p.WEB-DL-FLUX.mkv',
    });
    expect(imdbPayload).toEqual({
      mediaType: 'series',
      imdbId: 'tt9253284',
      season: 1,
      episode: 3,
      matchImdb: true,
      languages: ['en', 'zh-cn'],
      videoFilename: 'Andor.S01E03.1080p.WEB-DL-FLUX.mkv',
    });

    const textOnlyPayload = buildSubtitleSearchPayload({
      mediaType: 'movie',
      imdbId: 'tt1160419',
      query: '  Dune 2021 FLUX  ',
      matchImdb: false,
      languages: ['zh-tw'],
    });
    expect(textOnlyPayload).toEqual({
      mediaType: 'movie',
      query: 'Dune 2021 FLUX',
      matchImdb: false,
      languages: ['zh-tw'],
    });
    expect('imdbId' in textOnlyPayload).toBe(false);
  });

  it('toggles selected candidates and builds download/attachment payloads cleanly', () => {
    const c1 = makeCandidate({ providerFileId: '101', language: 'en' });
    const c2 = makeCandidate({ providerFileId: '102', language: 'zh-cn', release: 'Dune.ZH' });

    const s1 = toggleSubtitleCandidateSelection([], c1);
    const s2 = toggleSubtitleCandidateSelection(s1, c2);
    expect(s2.map((c) => c.providerFileId)).toEqual(['101', '102']);
    expect(toggleSubtitleCandidateSelection(s2, c1).map((c) => c.providerFileId)).toEqual(['102']);

    expect(toSubtitleSelectionInputs(s2)).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '101',
        language: 'en',
        releaseName: 'Dune.2021.2160p.WEB-DL.x265-FLUX',
      },
      {
        provider: 'opensubtitles',
        providerFileId: '102',
        language: 'zh-cn',
        releaseName: 'Dune.ZH',
      },
    ]);

    // Active download uses downloadId (never videoPath); on-disk uses videoPath
    const activeTarget = makeTarget({
      source: 'downloading',
      downloadId: 12,
      videoPath: '/media/tv/Andor - S01E01.mkv',
    });
    const activeItems = buildStandaloneDownloadItems(activeTarget, [c1]);
    expect(activeItems).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '101',
        language: 'en',
        releaseName: 'Dune.2021.2160p.WEB-DL.x265-FLUX',
        downloadId: 12,
      },
    ]);

    const onDiskTarget = makeTarget({
      source: 'jellyfin',
      downloadId: null,
      videoPath: '/media/tv/Andor - S01E01.mkv',
    });
    const diskItems = buildStandaloneDownloadItems(onDiskTarget, [c2]);
    expect(diskItems).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '102',
        language: 'zh-cn',
        releaseName: 'Dune.ZH',
        videoPath: '/media/tv/Andor - S01E01.mkv',
      },
    ]);
  });

  it('builds batch-match rows, supports per-episode swap/skip, counts selections, and evaluates Daily Quota Guard', () => {
    expect(
      validateBatchSubtitleMatchInput({
        imdbId: 'tt9253284',
        languages: ['en'],
        matchImdb: false,
        releaseHint: '  ',
        episodesCount: 2,
      }),
    ).toContain('release hint');

    const payload = buildBatchSubtitleMatchPayload({
      imdbId: 'tt9253284',
      season: 1,
      languages: ['EN', 'zh-cn'],
      releaseHint: 'FLUX',
      matchImdb: true,
      episodes: [
        {
          season: 1,
          episode: 1,
          targetKey: 't1',
          videoPath: '/media/tv/Andor - S01E01.mkv',
          videoFilename: 'Andor.S01E01.FLUX.mkv',
        },
        {
          season: 1,
          episode: 2,
          targetKey: 't2',
          downloadId: 88,
          videoFilename: 'Andor.S01E02.FLUX.mkv',
        },
      ],
    });
    expect(payload.languages).toEqual(['en', 'zh-cn']);
    expect(payload.episodes.length).toBe(2);

    const ep1En1 = makeCandidate({ providerFileId: '11', language: 'en', release: 'E01.EN.1' });
    const ep1En2 = makeCandidate({ providerFileId: '12', language: 'en', release: 'E01.EN.2' });
    const ep1Zh = makeCandidate({ providerFileId: '13', language: 'zh-cn', release: 'E01.ZH' });
    const ep2En = makeCandidate({ providerFileId: '21', language: 'en', release: 'E02.EN' });

    const response: BatchSubtitleMatchResponse = {
      provider: 'opensubtitles',
      imdbId: 'tt9253284',
      season: 1,
      languages: ['en', 'zh-cn'],
      totalMatched: 2,
      quota: { remaining: 2, resetTimeUtc: '2026-12-26T00:00:00Z' },
      results: [
        {
          episode: 1,
          targetKey: 't1',
          matchedSubtitle: ep1En1,
          matchedByLanguage: { en: ep1En1, 'zh-cn': ep1Zh },
          alternatives: [ep1En1, ep1En2, ep1Zh],
        },
        {
          episode: 2,
          targetKey: 't2',
          matchedSubtitle: ep2En,
          matchedByLanguage: { en: ep2En, 'zh-cn': null },
          alternatives: [ep2En],
        },
      ],
    };

    let rows = createBatchSubtitleRows(
      [
        {
          season: 1,
          episode: 1,
          episodeTitle: 'Kassa',
          targetKey: 't1',
          videoPath: '/media/tv/Andor - S01E01.mkv',
          videoFilename: 'Andor.S01E01.FLUX.mkv',
        },
        {
          season: 1,
          episode: 2,
          episodeTitle: 'That Would Be Me',
          targetKey: 't2',
          downloadId: 88,
          videoFilename: 'Andor.S01E02.FLUX.mkv',
        },
      ],
      response,
    );

    expect(countBatchSelectedSubtitles(rows, ['en', 'zh-cn'])).toBe(3);
    expect(getAlternativesForLanguage(rows[0], 'en').map((c) => c.providerFileId)).toEqual([
      '11',
      '12',
    ]);

    // Quota guard flags danger when 3 selected > 2 remaining
    const guardOver = evaluateSubtitleQuotaGuard(3, response.quota);
    expect(guardOver.exceedsQuota).toBe(true);
    expect(guardOver.severity).toBe('danger');
    expect(guardOver.summaryText).toContain('exceeding remaining daily quota (2 left)');

    // Swap E01 EN -> alternative 12, and skip E01 ZH-CN
    rows = swapBatchSubtitleSelection(rows, rows[0].rowKey, 'en', '12');
    rows = swapBatchSubtitleSelection(rows, rows[0].rowKey, 'zh-cn', '');
    expect(countBatchSelectedSubtitles(rows, ['en', 'zh-cn'])).toBe(2);

    const guardWithin = evaluateSubtitleQuotaGuard(2, response.quota);
    expect(guardWithin.exceedsQuota).toBe(false);
    expect(guardWithin.isLow).toBe(true);
    expect(guardWithin.severity).toBe('warning');

    // Batch standalone download payload preserves videoPath vs downloadId
    const dlItems = buildBatchSubtitleDownloadItems(rows, ['en', 'zh-cn']);
    expect(dlItems).toEqual([
      {
        provider: 'opensubtitles',
        providerFileId: '12',
        language: 'en',
        releaseName: 'E01.EN.2',
        videoPath: '/media/tv/Andor - S01E01.mkv',
      },
      {
        provider: 'opensubtitles',
        providerFileId: '21',
        language: 'en',
        releaseName: 'E02.EN',
        downloadId: 88,
      },
    ]);

    // Source Picker attachment map groups by season:episode
    const attachMap = buildBatchSubtitleSelectionsMap(rows, ['en', 'zh-cn']);
    expect(attachMap.get('1:1')?.[0].providerFileId).toBe('12');
    expect(attachMap.get('1:2')?.[0].providerFileId).toBe('21');
  });

  it('formats subtitleWarnings clearly for toast feedback', () => {
    expect(formatSubtitleWarningsSummary(undefined)).toBeNull();
    expect(formatSubtitleWarningsSummary([])).toBeNull();
    expect(
      formatSubtitleWarningsSummary([
        {
          downloadId: 1,
          provider: 'opensubtitles',
          providerFileId: '99',
          language: 'zh-cn',
          code: 'QUOTA_EXCEEDED',
          message: 'Daily quota exhausted',
        },
      ]),
    ).toBe('Subtitle (ZH-CN) failed: Daily quota exhausted');

    expect(
      formatSubtitleWarningsSummary([
        {
          provider: 'opensubtitles',
          providerFileId: '99',
          language: 'en',
          code: 'QUOTA_EXCEEDED',
          message: 'Daily quota exhausted',
        },
        {
          provider: 'opensubtitles',
          providerFileId: '100',
          language: 'zh-cn',
          code: 'QUOTA_EXCEEDED',
          message: 'Daily quota exhausted',
        },
      ]),
    ).toContain('2 subtitles failed to stage');
  });

  it('formats subtitle target source badges accurately for queued, paused, downloading, jellyfin, and local targets', () => {
    expect(
      formatSubtitleTargetSourceBadge({ source: 'downloading', downloadStatus: 'queued' }),
    ).toBe('QUEUING');
    expect(
      isSubtitleTargetActivelyDownloading({ source: 'downloading', downloadStatus: 'queued' }),
    ).toBe(false);
    expect(
      formatSubtitleTargetSourceBadge({ source: 'downloading', downloadStatus: 'paused' }),
    ).toBe('PAUSED');
    expect(
      isSubtitleTargetActivelyDownloading({ source: 'downloading', downloadStatus: 'paused' }),
    ).toBe(false);
    expect(
      formatSubtitleTargetSourceBadge({ source: 'downloading', downloadStatus: 'downloading' }),
    ).toBe('DOWNLOADING');
    expect(
      isSubtitleTargetActivelyDownloading({ source: 'downloading', downloadStatus: 'downloading' }),
    ).toBe(true);
    expect(formatSubtitleTargetSourceBadge({ source: 'jellyfin', downloadStatus: null })).toBe(
      'IN JELLYFIN',
    );
    expect(formatSubtitleTargetSourceBadge({ source: 'local', downloadStatus: null })).toBe(
      'LOCAL',
    );
  });
});
