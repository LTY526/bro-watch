import { describe, expect, it } from 'bun:test';
import type {
  EpisodeMapResponse,
  FulfillmentProviderDTO,
  OpenListEntryDTO,
} from '../../core/models';
import {
  type EditableExternalMapperRow,
  type ExternalMapperContextInfo,
  applyMapperRowRoleChange,
  applyProbeResultsToDirectEntries,
  buildDirectUrlCandidates,
  buildDirectUrlRetryPayload,
  buildDownloadsProviderFilterOptions,
  buildEpisodeMapRequest,
  buildOpenListBreadcrumbs,
  buildOpenListCandidates,
  chunkArray,
  chunkProbeUrlItems,
  directUrlNeedsVideoExtensionWarning,
  mergeMappedEpisodeRows,
  parseDirectUrlLines,
  parseHeaderLines,
  partitionExternalMapperSubmission,
  resolveDownloadProviderBadge,
  resolveDownloadProviderBadgeLabel,
  resolveDownloadRetryButtonLabel,
  resolveDownloadRetryStrategy,
  resolveSubtitlePairingStatus,
  toPositiveExpectedBytes,
} from './external-fulfillment.utils';

describe('external-fulfillment.utils', () => {
  describe('Direct URL & Header parsing', () => {
    it('parses plain HTTP(S) URLs and "filename | url" lines while reporting invalid lines', () => {
      const parsed = parseDirectUrlLines(
        [
          'https://cdn.example.com/files/Show.S01E01.mkv?token=abc',
          'Episode 02.mp4 | https://cdn.example.com/dl/987654?sig=xyz',
          'https://cdn.example.com/dl/noext?id=123',
          'ftp://unsupported.example.com/file.mkv',
          '   ',
        ].join('\n'),
      );

      expect(parsed.errors).toEqual([
        'Line 4: Enter a valid http:// or https:// URL (or "filename | url").',
      ]);
      expect(parsed.entries.length).toBe(3);
      expect(parsed.entries[0].filename).toBe('Show.S01E01.mkv');
      expect(parsed.entries[0].extension).toBe('.mkv');
      expect(directUrlNeedsVideoExtensionWarning(parsed.entries[0])).toBe(false);

      expect(parsed.entries[1].filename).toBe('Episode 02.mp4');
      expect(parsed.entries[1].extension).toBe('.mp4');
      expect(directUrlNeedsVideoExtensionWarning(parsed.entries[1])).toBe(false);

      expect(parsed.entries[2].filename).toBe('noext');
      expect(parsed.entries[2].extension).toBeNull();
      expect(directUrlNeedsVideoExtensionWarning(parsed.entries[2])).toBe(true);

      // Selecting manual container extension clears the warning and propagates to candidates
      const withOverride = { ...parsed.entries[2], extensionOverride: '.mkv' };
      expect(directUrlNeedsVideoExtensionWarning(withOverride)).toBe(false);
      const candidates = buildDirectUrlCandidates([withOverride], {
        headers: { Referer: 'https://pan.example.com/' },
        skipRedirectResolve: true,
      });
      expect(candidates[0].extension).toBe('.mkv');
      expect(candidates[0].sourceHeaders).toEqual({ Referer: 'https://pan.example.com/' });
      expect(candidates[0].skipRedirectResolve).toBe(true);
    });

    it('parses quick header fields and custom Header: Value lines strictly', () => {
      const ok = parseHeaderLines({
        userAgent: 'Mozilla/5.0',
        cookie: 'BDUSS=secret',
        referer: 'https://pan.baidu.com/',
        customLines: 'X-Custom: foo:bar\nAuthorization: Bearer tok',
      });
      expect(ok.errors).toEqual([]);
      expect(ok.headers).toEqual({
        'User-Agent': 'Mozilla/5.0',
        Cookie: 'BDUSS=secret',
        Referer: 'https://pan.baidu.com/',
        'X-Custom': 'foo:bar',
        Authorization: 'Bearer tok',
      });

      const bad = parseHeaderLines({
        customLines: 'Bad Header: value\nNoColonLine\nX-Empty:',
      });
      expect(bad.errors.length).toBe(3);
    });

    it('chunks probe requests to <= 50 items without skipRedirectResolve and merges probe results', () => {
      const parsed = parseDirectUrlLines(
        Array.from({ length: 55 }, (_, idx) => `https://cdn.example.com/item/${idx + 1}`).join(
          '\n',
        ),
      );
      const chunks = chunkProbeUrlItems(parsed.entries, { Cookie: 'a=1' });
      expect(chunks.length).toBe(2);
      expect(chunks[0].length).toBe(50);
      expect(chunks[1].length).toBe(5);
      expect('skipRedirectResolve' in chunks[0][0]).toBe(false);

      const updated = applyProbeResultsToDirectEntries(parsed.entries.slice(0, 2), [
        {
          id: parsed.entries[0].id,
          ok: true,
          filename: 'Probed.S01E01.mp4',
          extension: '.mp4',
          sizeBytes: 1_500_000_000,
          contentType: 'video/mp4',
        },
        {
          id: parsed.entries[1].id,
          ok: false,
          filename: null,
          extension: null,
          sizeBytes: null,
          contentType: null,
          error: '403 Forbidden',
        },
      ]);
      expect(updated[0].filename).toBe('Probed.S01E01.mp4');
      expect(updated[0].extension).toBe('.mp4');
      expect(updated[0].sizeBytes).toBe(1_500_000_000);
      expect(updated[0].probeStatus).toBe('ok');
      expect(updated[1].probeStatus).toBe('error');
      expect(updated[1].probeError).toBe('403 Forbidden');
    });
  });

  describe('OpenList breadcrumbs & Episode Mapper request building', () => {
    it('builds breadcrumbs and OpenList candidates with sourceRef only (no sourceUrl)', () => {
      expect(buildOpenListBreadcrumbs('/quark/JDrama/Season 1')).toEqual([
        { label: '/', path: '/' },
        { label: 'quark', path: '/quark' },
        { label: 'JDrama', path: '/quark/JDrama' },
        { label: 'Season 1', path: '/quark/JDrama/Season 1' },
      ]);

      const entries: OpenListEntryDTO[] = [
        {
          name: 'Subfolder',
          path: '/quark/Show/Subfolder',
          isDir: true,
          sizeBytes: 0,
          modifiedAt: null,
          extension: null,
          detectedRole: 'directory',
        },
        {
          name: 'Show.E01.mp4',
          path: '/quark/Show/Show.E01.mp4',
          isDir: false,
          sizeBytes: 900_000_000,
          modifiedAt: null,
          extension: '.mp4',
          detectedRole: 'video',
        },
      ];
      const candidates = buildOpenListCandidates(entries);
      expect(candidates.length).toBe(1);
      expect(candidates[0].sourceRef).toEqual({
        kind: 'openlist',
        path: '/quark/Show/Show.E01.mp4',
      });
      expect(candidates[0].sourceUrl).toBe(undefined);
      expect(candidates[0].sourceProvider).toBe('openlist');

      // Zero-size OpenList entry and >300-char deep path produce null sizeBytes and compact <= 128-char ID
      const deepPath = `/quark/${'nested-folder/'.repeat(25)}Show.E02.mp4`;
      const deepCandidates = buildOpenListCandidates([
        {
          name: 'Show.E02.mp4',
          path: deepPath,
          isDir: false,
          sizeBytes: 0,
          modifiedAt: null,
          extension: '.mp4',
          detectedRole: 'video',
        },
      ]);
      expect(deepCandidates[0].sizeBytes).toBeNull();
      expect(deepCandidates[0].id.length <= 128).toBe(true);
      expect(deepCandidates[0].sourceRef).toEqual({ kind: 'openlist', path: deepPath });
    });

    it('coerces zero/negative sizeBytes to null expectedBytes across fulfill, video, and uncategorized payloads (B1)', () => {
      expect(toPositiveExpectedBytes(0)).toBeNull();
      expect(toPositiveExpectedBytes(-5)).toBeNull();
      expect(toPositiveExpectedBytes(1234)).toBe(1234);

      const ctx: ExternalMapperContextInfo = {
        mediaType: 'series',
        imdbId: 'tt1234567',
        title: 'Show',
        episodes: [{ season: 1, episode: 1, requestItemId: 101 }],
        requestId: 10,
      };
      const rows: EditableExternalMapperRow[] = [
        {
          id: 'v-zero',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/baidu/E01.mp4' },
          filename: 'E01.mp4',
          sizeBytes: 0,
          extension: '.mp4',
          role: 'video',
          season: 1,
          episode: 1,
          rawParsedEpisode: 1,
          subtitleLanguage: null,
          requestItemId: 101,
          confidence: 'high',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 'v-direct-zero',
          sourceProvider: 'direct_url',
          sourceUrl: 'https://cdn.example.com/E02.mp4',
          filename: 'E02.mp4',
          sizeBytes: 0,
          extension: '.mp4',
          role: 'video',
          season: 1,
          episode: 2,
          rawParsedEpisode: 2,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'high',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 'x-zero',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/baidu/empty.txt' },
          filename: 'empty.txt',
          sizeBytes: 0,
          extension: '.txt',
          role: 'uncategorized',
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'none',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: 'uncategorized',
          action: 'download',
        },
      ];

      const plan = partitionExternalMapperSubmission(rows, ctx, {
        destinationDir: '/media/tv',
        useJellyfinNaming: true,
        smartNaming: true,
        collisionPolicy: 'error',
      });
      expect(plan.errors).toEqual([]);
      expect(plan.fulfillPayload?.dispositions[0]?.stream?.expectedBytes).toBeNull();
      expect(plan.directDownloads[0]?.expectedBytes).toBeNull();
      expect(plan.directDownloads[1]?.expectedBytes).toBeNull();
      expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    });

    it('clamps movie request targetEpisodes (-1/-1 -> 0/0) and maps episodeTitle -> title strictly', () => {
      const movieCtx: ExternalMapperContextInfo = {
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        year: '2010',
        episodes: [{ season: -1, episode: -1, requestItemId: 501 }],
        requestId: 50,
        expectedVersion: 3,
      };
      const req = buildEpisodeMapRequest(movieCtx, [
        {
          id: 'f1',
          sourceProvider: 'openlist',
          filename: 'Inception.2010.mkv',
          sizeBytes: 5_000_000_000,
          extension: '.mkv',
          sourceRef: { kind: 'openlist', path: '/baidu/Inception.2010.mkv' },
        },
      ]);
      expect(req.targetEpisodes).toEqual([
        { season: 0, episode: 0, title: 'Inception', requestItemId: 501 },
      ]);

      const seriesCtx: ExternalMapperContextInfo = {
        mediaType: 'series',
        imdbId: 'tt0944947',
        title: 'Show',
        year: '2024',
        episodes: [{ season: 2, episode: 1, episodeTitle: 'Premiere', requestItemId: 601 }],
        requestId: 60,
      };
      const seriesReq = buildEpisodeMapRequest(
        seriesCtx,
        [
          {
            id: 'f2',
            sourceProvider: 'direct_url',
            filename: 'Show.EP13',
            sizeBytes: null,
            extension: '.mp4',
            sourceUrl: 'https://cdn.example.com/ep13',
          },
        ],
        { seasonHint: 2, episodeOffset: 12 },
      );
      expect(seriesReq.seasonHint).toBe(2);
      expect(seriesReq.episodeOffset).toBe(12);
      expect(seriesReq.files[0].extension).toBe('.mp4');
      expect(seriesReq.targetEpisodes).toEqual([
        { season: 2, episode: 1, title: 'Premiere', requestItemId: 601 },
      ]);
    });
  });

  describe('Role transitions & Batch Submission Partitioner (D13, D14, D15, V11, V13)', () => {
    it('partitions OpenList videos, paired subtitles, standalone subtitles, kept extras, and removed items accurately in Request mode', () => {
      const ctx: ExternalMapperContextInfo = {
        mediaType: 'series',
        imdbId: 'tt1234567',
        title: 'JDrama',
        year: '2025',
        posterUrl: 'https://images.example.com/poster.jpg',
        episodes: [
          { season: 1, episode: 1, episodeTitle: 'Ep 1', requestItemId: 101 },
          { season: 1, episode: 2, episodeTitle: 'Ep 2', requestItemId: 102 },
          { season: 1, episode: 3, episodeTitle: 'Ep 3', requestItemId: 103 },
        ],
        requestId: 10,
        expectedVersion: 4,
      };

      const rows: EditableExternalMapperRow[] = [
        {
          id: 'v1',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/E01.mp4' },
          filename: 'E01.mp4',
          sizeBytes: 1_200_000_000,
          extension: '.mp4',
          role: 'video',
          season: 1,
          episode: 1,
          rawParsedEpisode: 1,
          subtitleLanguage: null,
          requestItemId: 101,
          confidence: 'high',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 's1-paired',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/E01.chs.ass' },
          filename: 'E01.chs.ass',
          sizeBytes: 85_000,
          extension: '.ass',
          role: 'subtitle',
          season: 1,
          episode: 1,
          rawParsedEpisode: 1,
          subtitleLanguage: 'zh-cn',
          requestItemId: 101,
          confidence: 'high',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 's2-standalone',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/E02.cht.srt' },
          filename: 'E02.cht.srt',
          sizeBytes: 64_000,
          extension: '.srt',
          role: 'subtitle',
          season: 1,
          episode: 2,
          rawParsedEpisode: 2,
          subtitleLanguage: 'zh-tw',
          requestItemId: 102,
          confidence: 'high',
          inLibrary: true,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 'extra-keep',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/README.txt' },
          filename: 'README.txt',
          sizeBytes: 1024,
          extension: '.txt',
          role: 'uncategorized',
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'none',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: 'uncategorized',
          action: 'download',
        },
        {
          id: 'extra-remove',
          sourceProvider: 'openlist',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/cover.jpg' },
          filename: 'cover.jpg',
          sizeBytes: 42_000,
          extension: '.jpg',
          role: 'uncategorized',
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'none',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: 'uncategorized',
          action: 'remove',
        },
      ];

      const pairing = resolveSubtitlePairingStatus(rows, 'series');
      expect(pairing.get('s1-paired')).toBe('paired');
      expect(pairing.get('s2-standalone')).toBe('standalone');

      const plan = partitionExternalMapperSubmission(rows, ctx, {
        destinationDir: '/media/tv',
        useJellyfinNaming: true,
        smartNaming: true,
        collisionPolicy: 'error',
      });

      expect(plan.errors).toEqual([]);
      expect(plan.counts).toEqual({
        keptVideos: 1,
        pairedSubtitles: 1,
        standaloneSubtitles: 1,
        keptUncategorized: 1,
        removed: 1,
        actionableTotal: 4,
      });

      // V11: fulfillPayload puts externalSubtitles on disposition (never stream), omits url when sourceRef set, never sets fileRole on stream
      expect(plan.fulfillPayload !== null).toBe(true);
      expect(plan.fulfillPayload!.expectedVersion).toBe(4);
      expect(plan.fulfillPayload!.dispositions.length).toBe(3);

      const dlDisp = plan.fulfillPayload!.dispositions[0];
      expect(dlDisp.requestItemId).toBe(101);
      expect(dlDisp.action).toBe('download');
      expect(dlDisp.stream?.sourceRef).toEqual({ kind: 'openlist', path: '/quark/JDrama/E01.mp4' });
      expect('url' in (dlDisp.stream ?? {})).toBe(false);
      expect('fileRole' in (dlDisp.stream ?? {})).toBe(false);
      expect('externalSubtitles' in (dlDisp.stream ?? {})).toBe(false);
      expect(dlDisp.externalSubtitles).toEqual([
        {
          language: 'zh-cn',
          extension: '.ass',
          originalFilename: 'E01.chs.ass',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/E01.chs.ass' },
        },
      ]);

      // Remaining eligible request items become pending
      expect(plan.fulfillPayload!.dispositions.slice(1)).toEqual([
        { requestItemId: 102, action: 'pending' },
        { requestItemId: 103, action: 'pending' },
      ]);

      // Uncategorized kept item routes via POST /api/downloads with fileRole: 'uncategorized' (never fulfill)
      expect(plan.directDownloads.length).toBe(1);
      expect(plan.directDownloads[0].fileRole).toBe('uncategorized');
      expect(plan.directDownloads[0].sourceRef).toEqual({
        kind: 'openlist',
        path: '/quark/JDrama/README.txt',
      });
      expect('sourceUrl' in plan.directDownloads[0]).toBe(false);
      expect('externalSubtitles' in plan.directDownloads[0]).toBe(false);
      expect(plan.directDownloads[0].season).toBeNull();
      expect(plan.directDownloads[0].episode).toBeNull();

      // Standalone subtitle routes via POST /api/external/subtitles
      expect(plan.standaloneSubtitlesRequest !== null).toBe(true);
      expect(plan.standaloneSubtitlesRequest!.items).toEqual([
        {
          language: 'zh-tw',
          extension: '.srt',
          originalFilename: 'E02.cht.srt',
          sourceRef: { kind: 'openlist', path: '/quark/JDrama/E02.cht.srt' },
          season: 1,
          episode: 2,
          episodeTitle: 'Ep 2',
        },
      ]);
    });

    it('V13: skips POST /api/requests/:id/fulfill completely when zero actionable request-item dispositions exist', () => {
      const ctx: ExternalMapperContextInfo = {
        mediaType: 'series',
        imdbId: 'tt1234567',
        title: 'JDrama',
        year: '2025',
        episodes: [{ season: 1, episode: 1, requestItemId: 101 }],
        requestId: 10,
        expectedVersion: 2,
      };

      const rows: EditableExternalMapperRow[] = [
        {
          id: 'sub-only',
          sourceProvider: 'direct_url',
          sourceUrl: 'https://cdn.example.com/E01.zh.srt',
          sourceHeaders: { Cookie: 'c=1' },
          filename: 'E01.zh.srt',
          sizeBytes: 50_000,
          extension: '.srt',
          role: 'subtitle',
          season: 1,
          episode: 1,
          rawParsedEpisode: 1,
          subtitleLanguage: 'zh-cn',
          requestItemId: 101,
          confidence: 'high',
          inLibrary: true,
          alreadyDownloaded: false,
          skipReason: null,
          action: 'download',
        },
        {
          id: 'extra-only',
          sourceProvider: 'direct_url',
          sourceUrl: 'https://cdn.example.com/notes.pdf',
          filename: 'notes.pdf',
          sizeBytes: 20_000,
          extension: '.pdf',
          role: 'uncategorized',
          season: null,
          episode: null,
          rawParsedEpisode: null,
          subtitleLanguage: null,
          requestItemId: null,
          confidence: 'none',
          inLibrary: false,
          alreadyDownloaded: false,
          skipReason: 'uncategorized',
          action: 'download',
        },
      ];

      const plan = partitionExternalMapperSubmission(rows, ctx, {
        destinationDir: '/media/tv',
        useJellyfinNaming: true,
        smartNaming: true,
        collisionPolicy: 'error',
      });

      expect(plan.errors).toEqual([]);
      expect(plan.fulfillPayload).toBeNull();
      expect(plan.standaloneSubtitlesRequest?.items.length).toBe(1);
      expect(plan.directDownloads.length).toBe(1);
      expect(plan.directDownloads[0].fileRole).toBe('uncategorized');
    });

    it('merges server map response and supports switching row roles cleanly', () => {
      const response: EpisodeMapResponse = {
        mediaType: 'series',
        imdbId: 'tt1234567',
        seasonHint: 1,
        episodeOffset: 0,
        items: [
          {
            id: 'f1',
            filename: 'bonus.txt',
            sizeBytes: 500,
            extension: '.txt',
            role: 'uncategorized',
            season: null,
            episode: null,
            rawParsedEpisode: null,
            subtitleLanguage: null,
            requestItemId: null,
            confidence: 'none',
            inLibrary: false,
            alreadyDownloaded: false,
            skipReason: 'uncategorized',
            action: 'remove',
          },
        ],
      };

      const rows = mergeMappedEpisodeRows(
        [
          {
            id: 'f1',
            sourceProvider: 'openlist',
            filename: 'bonus.txt',
            sizeBytes: 500,
            extension: '.txt',
            sourceRef: { kind: 'openlist', path: '/baidu/bonus.txt' },
          },
        ],
        response,
      );
      expect(rows[0].action).toBe('remove');

      const asSub = applyMapperRowRoleChange(rows[0], 'subtitle', {
        mediaType: 'series',
        defaultSubtitleLanguage: 'ja',
        defaultSeason: 2,
      });
      expect(asSub.role).toBe('subtitle');
      expect(asSub.action).toBe('download');
      expect(asSub.subtitleLanguage).toBe('ja');
      expect(asSub.season).toBe(2);

      const backToExtra = applyMapperRowRoleChange(asSub, 'uncategorized', {
        mediaType: 'series',
      });
      expect(backToExtra.role).toBe('uncategorized');
      expect(backToExtra.action).toBe('remove');
    });

    it('rejects duplicate movie or episode video targets and missing video extensions', () => {
      const ctx: ExternalMapperContextInfo = {
        mediaType: 'movie',
        imdbId: 'tt1375666',
        title: 'Inception',
        episodes: [],
      };
      const baseRow: EditableExternalMapperRow = {
        id: 'm1',
        sourceProvider: 'direct_url',
        sourceUrl: 'https://cdn.example.com/a.mp4',
        filename: 'a.mp4',
        sizeBytes: 1000,
        extension: '.mp4',
        role: 'video',
        season: null,
        episode: null,
        rawParsedEpisode: null,
        subtitleLanguage: null,
        requestItemId: null,
        confidence: 'high',
        inLibrary: false,
        alreadyDownloaded: false,
        skipReason: null,
        action: 'download',
      };
      const plan = partitionExternalMapperSubmission(
        [baseRow, { ...baseRow, id: 'm2', filename: 'b.mkv', extension: '.mkv' }],
        ctx,
        { destinationDir: '/media/movies', useJellyfinNaming: true, collisionPolicy: 'error' },
      );
      expect(plan.errors.some((e) => e.includes('Only one video file'))).toBe(true);
    });
  });

  describe('Synthetic 4th remote_browser provider end-to-end mapping & submission', () => {
    it('preserves synthetic webdav sourceProvider and sourceRef.kind across candidates, mapping, paired/standalone subtitles, and extras', () => {
      const webdavEntries: OpenListEntryDTO[] = [
        {
          name: 'Show.S01E01.mkv',
          path: '/dav/Show/Show.S01E01.mkv',
          isDir: false,
          sizeBytes: 2_000_000_000,
          modifiedAt: null,
          extension: '.mkv',
          detectedRole: 'video',
        },
        {
          name: 'Show.S01E01.en.srt',
          path: '/dav/Show/Show.S01E01.en.srt',
          isDir: false,
          sizeBytes: 60_000,
          modifiedAt: null,
          extension: '.srt',
          detectedRole: 'subtitle',
        },
        {
          name: 'Show.S01E02.zh.ass',
          path: '/dav/Show/Show.S01E02.zh.ass',
          isDir: false,
          sizeBytes: 75_000,
          modifiedAt: null,
          extension: '.ass',
          detectedRole: 'subtitle',
        },
        {
          name: 'notes.txt',
          path: '/dav/Show/notes.txt',
          isDir: false,
          sizeBytes: 512,
          modifiedAt: null,
          extension: '.txt',
          detectedRole: 'uncategorized',
        },
      ];

      const candidates = buildOpenListCandidates(webdavEntries, 'webdav');
      expect(candidates.every((c) => c.sourceProvider === 'webdav')).toBe(true);
      expect(candidates.every((c) => c.sourceRef?.kind === 'webdav')).toBe(true);

      const ctx: ExternalMapperContextInfo = {
        mediaType: 'series',
        imdbId: 'tt1234567',
        title: 'Show',
        year: '2025',
        episodes: [{ season: 1, episode: 1, episodeTitle: 'Pilot', requestItemId: 401 }],
        requestId: 40,
        expectedVersion: 1,
      };

      const mapReq = buildEpisodeMapRequest(ctx, candidates, { seasonHint: 1 });
      expect(mapReq.files.length).toBe(4);

      const mappedRows = mergeMappedEpisodeRows(candidates, {
        mediaType: 'series',
        imdbId: 'tt1234567',
        seasonHint: 1,
        episodeOffset: 0,
        items: [
          {
            id: candidates[0].id,
            filename: 'Show.S01E01.mkv',
            sizeBytes: 2_000_000_000,
            extension: '.mkv',
            role: 'video',
            season: 1,
            episode: 1,
            rawParsedEpisode: 1,
            subtitleLanguage: null,
            requestItemId: 401,
            confidence: 'high',
            inLibrary: false,
            alreadyDownloaded: false,
            skipReason: null,
            action: 'download',
          },
          {
            id: candidates[1].id,
            filename: 'Show.S01E01.en.srt',
            sizeBytes: 60_000,
            extension: '.srt',
            role: 'subtitle',
            season: 1,
            episode: 1,
            rawParsedEpisode: 1,
            subtitleLanguage: 'en',
            requestItemId: 401,
            confidence: 'high',
            inLibrary: false,
            alreadyDownloaded: false,
            skipReason: null,
            action: 'download',
          },
          {
            id: candidates[2].id,
            filename: 'Show.S01E02.zh.ass',
            sizeBytes: 75_000,
            extension: '.ass',
            role: 'subtitle',
            season: 1,
            episode: 2,
            rawParsedEpisode: 2,
            subtitleLanguage: 'zh-cn',
            requestItemId: null,
            confidence: 'high',
            inLibrary: true,
            alreadyDownloaded: false,
            skipReason: null,
            action: 'download',
          },
          {
            id: candidates[3].id,
            filename: 'notes.txt',
            sizeBytes: 512,
            extension: '.txt',
            role: 'uncategorized',
            season: null,
            episode: null,
            rawParsedEpisode: null,
            subtitleLanguage: null,
            requestItemId: null,
            confidence: 'none',
            inLibrary: false,
            alreadyDownloaded: false,
            skipReason: 'uncategorized',
            action: 'download',
          },
        ],
      });

      const plan = partitionExternalMapperSubmission(mappedRows, ctx, {
        destinationDir: '/media/tv',
        useJellyfinNaming: true,
        smartNaming: true,
        collisionPolicy: 'error',
      });

      expect(plan.errors).toEqual([]);
      expect(plan.fulfillPayload?.dispositions[0].stream?.sourceProvider).toBe('webdav');
      expect(plan.fulfillPayload?.dispositions[0].stream?.sourceRef).toEqual({
        kind: 'webdav',
        path: '/dav/Show/Show.S01E01.mkv',
      });
      expect(plan.fulfillPayload?.dispositions[0].externalSubtitles?.[0].sourceRef).toEqual({
        kind: 'webdav',
        path: '/dav/Show/Show.S01E01.en.srt',
      });
      expect(plan.standaloneSubtitlesRequest?.items[0].sourceRef).toEqual({
        kind: 'webdav',
        path: '/dav/Show/Show.S01E02.zh.ass',
      });
      expect(plan.directDownloads[0].sourceProvider).toBe('webdav');
      expect(plan.directDownloads[0].sourceRef).toEqual({
        kind: 'webdav',
        path: '/dav/Show/notes.txt',
      });
    });
  });

  describe('Downloads badges, filter options, retry strategies & Direct URL Retry payload builder', () => {
    it('resolves uniform provider badges, fallback formatting, metadata retry strategies, and filter options (V16)', () => {
      const makeProvider = (
        overrides: Partial<FulfillmentProviderDTO>,
      ): FulfillmentProviderDTO => ({
        id: 'aiostreams',
        displayName: 'AIOStreams',
        shortLabel: 'AIOStreams',
        description: '',
        icon: 'sparkles',
        accentToken: 'cyan',
        showBadge: true,
        order: 10,
        enabled: true,
        configured: true,
        uiKind: 'stream_search',
        retryStrategy: 'auto_refetch_stream',
        supportsTest: true,
        endpoints: {},
        configSchema: [],
        config: {},
        secretFields: {},
        downloadLimits: {
          maxConcurrentDownloads: null,
          maxSpeedLimit: null,
          perFileSpeedLimit: null,
          split: null,
        },
        ...overrides,
      });

      expect(resolveDownloadProviderBadgeLabel('openlist')).toBe('OpenList');
      expect(resolveDownloadProviderBadgeLabel('direct_url')).toBe('Direct URL');
      expect(resolveDownloadProviderBadgeLabel('aiostreams')).toBe('AIOStreams');
      expect(resolveDownloadProviderBadgeLabel('legacy_ftp')).toBe('Legacy Ftp');
      expect(resolveDownloadProviderBadgeLabel(undefined)).toBeNull();

      const customProviders = [
        makeProvider({ id: 'aiostreams', order: 10 }),
        makeProvider({
          id: 'webdav',
          displayName: 'NAS WebDAV',
          shortLabel: 'WebDAV',
          icon: 'folder',
          accentToken: 'indigo',
          order: 40,
          uiKind: 'remote_browser',
          retryStrategy: 'auto_resolve_ref',
        }),
        makeProvider({
          id: 'hidden_badge',
          shortLabel: 'Hidden',
          showBadge: false,
          order: 50,
          retryStrategy: 'fresh_url_required',
        }),
      ];
      const map = new Map(customProviders.map((p) => [p.id, p]));

      const webdavBadge = resolveDownloadProviderBadge('webdav', map);
      expect(webdavBadge).toEqual({
        providerId: 'webdav',
        label: 'WebDAV',
        iconName: 'lucideFolder',
        badgeClasses: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400',
      });
      expect(resolveDownloadProviderBadge('hidden_badge', map)).toBeNull();
      expect(resolveDownloadRetryStrategy({ sourceProvider: 'hidden_badge' }, map)).toBe(
        'fresh_url_required',
      );
      expect(resolveDownloadRetryStrategy({ sourceProvider: 'webdav' }, map)).toBe(
        'auto_resolve_ref',
      );
      expect(resolveDownloadRetryButtonLabel('fresh_url_required')).toBe('Retry with Fresh URL');
      expect(resolveDownloadRetryButtonLabel('auto_resolve_ref')).toBe('Retry (Re-resolve)');
      expect(resolveDownloadRetryButtonLabel('auto_refetch_stream')).toBe('Retry (Re-fetch URL)');

      const filterOptions = buildDownloadsProviderFilterOptions(customProviders, [
        { sourceProvider: 'aiostreams' },
        { sourceProvider: 'legacy_cloud' },
      ]);
      expect(filterOptions.map((o) => ({ id: o.id, count: o.activeCount }))).toEqual([
        { id: 'aiostreams', count: 1 },
        { id: 'webdav', count: 0 },
        { id: 'hidden_badge', count: 0 },
        { id: 'legacy_cloud', count: 1 },
      ]);

      const invalid = buildDirectUrlRetryPayload({
        url: 'not-a-url',
        skipRedirectResolve: true,
      });
      expect(invalid.payload).toBeNull();
      expect(invalid.errors.length > 0).toBe(true);

      const valid = buildDirectUrlRetryPayload({
        url: 'https://cdn.example.com/fresh.mp4?token=new',
        cookie: 'sid=123',
        customHeaders: 'X-Auth: ok',
        skipRedirectResolve: true,
      });
      expect(valid.errors).toEqual([]);
      expect(valid.payload).toEqual({
        url: 'https://cdn.example.com/fresh.mp4?token=new',
        headers: { Cookie: 'sid=123', 'X-Auth': 'ok' },
        skipRedirectResolve: true,
      });
    });
  });
});
