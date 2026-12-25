import { describe, expect, it } from 'bun:test';
import type { RequestDTO, RequestItemDTO } from '../../core/models';
import {
  buildEpisodeTimestamp,
  buildRequestTimeline,
  buildRequestsListParams,
  canHideRequest,
  formatBytes,
  formatDedupeRequestSummary,
  formatEpisodeCode,
  formatEta,
  formatFullTimestamp,
  formatMediaTypeLabel,
  formatRequestSummaryCounts,
  formatRequestTimestamp,
  formatStatusLabel,
  getMovieInlineDetails,
  getRequestTabCount,
  getRequestTabStatusQuery,
  matchesRequestTab,
  shouldReturnToActiveAfterHiddenLoad,
  shouldShowExpandToggle,
  type TimestampFormatOptions,
} from './requests.utils';

const NOW_2026 = Date.UTC(2026, 11, 23, 18, 0, 0);
const CREATED_AT = Date.UTC(2026, 11, 23, 14, 15, 0);
const RESOLVED_AT = Date.UTC(2026, 11, 23, 16, 45, 0);
const UPDATED_AT = Date.UTC(2026, 11, 23, 17, 10, 0);
const PRIOR_YEAR_AT = Date.UTC(2025, 4, 12, 9, 30, 0);

const FORMAT_OPTS: TimestampFormatOptions = {
  now: NOW_2026,
  locale: 'en-US',
  timeZone: 'UTC',
};

function makeItem(overrides: Partial<RequestItemDTO> = {}): RequestItemDTO {
  return {
    id: 1,
    requestId: 10,
    season: -1,
    episode: -1,
    episodeTitle: null,
    status: 'pending',
    fulfillmentMethod: null,
    fulfillmentNote: null,
    declineReason: null,
    resolvedBy: null,
    resolvedAt: null,
    progress: 0,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

function makeRequest(overrides: Partial<RequestDTO> = {}): RequestDTO {
  return {
    id: 10,
    userId: 2,
    username: 'alex',
    mediaType: 'movie',
    imdbId: 'tt1375666',
    title: 'Inception',
    year: '2010',
    posterUrl: null,
    note: null,
    status: 'pending',
    fulfillmentMode: null,
    fulfillmentNote: null,
    declineReason: null,
    version: 1,
    counts: {
      total: 1,
      available: 0,
      downloading: 0,
      pending: 1,
      failed: 0,
      declined: 0,
      cancelled: 0,
    },
    progress: 0,
    items: [makeItem()],
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

describe('requests.utils', () => {
  it('formats graceful deduplication toast summaries (D08)', () => {
    expect(
      formatDedupeRequestSummary({
        addedCount: 3,
        skippedDuplicateCount: 1,
        skippedLibraryCount: 1,
      }),
    ).toEqual({
      message: 'Added 3 requests (1 already requested, 1 already in Jellyfin)',
      variant: 'success',
    });

    expect(
      formatDedupeRequestSummary({
        addedCount: 0,
        skippedDuplicateCount: 2,
        skippedLibraryCount: 0,
      }),
    ).toEqual({
      message: 'Added 0 new requests (all already requested)',
      variant: 'default',
    });

    expect(
      formatDedupeRequestSummary({
        addedCount: 0,
        skippedDuplicateCount: 0,
        skippedLibraryCount: 4,
      }),
    ).toEqual({
      message: 'Added 0 new requests (all already in Jellyfin)',
      variant: 'default',
    });

    expect(
      formatDedupeRequestSummary({
        addedCount: 1,
        skippedDuplicateCount: 0,
        skippedLibraryCount: 0,
      }),
    ).toEqual({
      message: 'Added 1 request',
      variant: 'success',
    });
  });

  it('formats itemized request counts like "4/5 Fulfilled · 1 Rejected"', () => {
    const text = formatRequestSummaryCounts({
      total: 5,
      available: 4,
      downloading: 0,
      pending: 0,
      failed: 0,
      declined: 1,
      cancelled: 0,
    });
    expect(text).toBe('4/5 Fulfilled · 1 Rejected');
  });

  it('maps request and item statuses to user-facing display labels', () => {
    expect(formatStatusLabel('available')).toBe('FULFILLED');
    expect(formatStatusLabel('declined')).toBe('REJECTED');
    expect(formatStatusLabel('pending')).toBe('PENDING');
    expect(formatStatusLabel('queued')).toBe('QUEUED');
    expect(formatStatusLabel('downloading')).toBe('DOWNLOADING');
    expect(formatStatusLabel('partial')).toBe('PARTIAL');
    expect(formatStatusLabel('failed')).toBe('FAILED');
    expect(formatStatusLabel('cancelled')).toBe('CANCELLED');
  });

  it('filters requests cleanly by status tab', () => {
    expect(matchesRequestTab({ status: 'pending' }, 'pending')).toBe(true);
    expect(matchesRequestTab({ status: 'downloading' }, 'active')).toBe(true);
    expect(matchesRequestTab({ status: 'partial' }, 'partial_failed')).toBe(true);
    expect(matchesRequestTab({ status: 'failed' }, 'partial_failed')).toBe(true);
    expect(matchesRequestTab({ status: 'available' }, 'completed')).toBe(true);
    expect(matchesRequestTab({ status: 'declined' }, 'declined')).toBe(true);
    expect(matchesRequestTab({ status: 'available' }, 'pending')).toBe(false);
  });

  it('formats episode codes, byte sizes, and ETA cleanly', () => {
    expect(formatEpisodeCode(-1, -1)).toBe('Movie');
    expect(formatEpisodeCode(0, 2)).toBe('S00E02');
    expect(formatEpisodeCode(2, 11)).toBe('S02E11');
    expect(formatBytes(0)).toBe('—');
    expect(formatBytes(4_294_967_296)).toBe('4.00 GB');
    expect(formatEta(45)).toBe('45s left');
    expect(formatEta(125)).toBe('2m 5s left');
  });

  it('distinguishes movie vs series media labels and expandability', () => {
    expect(formatMediaTypeLabel('movie')).toBe('MOVIE');
    expect(formatMediaTypeLabel('series')).toBe('SERIES');
    expect(shouldShowExpandToggle({ mediaType: 'movie' })).toBe(false);
    expect(shouldShowExpandToggle({ mediaType: 'series' })).toBe(true);
  });

  it('extracts movie inline fulfillment note and decline reason with item fallback', () => {
    expect(
      getMovieInlineDetails(
        makeRequest({
          mediaType: 'movie',
          fulfillmentNote: 'Added 4K remux manually',
          declineReason: null,
        }),
      ),
    ).toEqual({
      fulfillmentNote: 'Added 4K remux manually',
      declineReason: null,
    });

    expect(
      getMovieInlineDetails(
        makeRequest({
          mediaType: 'movie',
          fulfillmentNote: '   ',
          declineReason: null,
          items: [
            makeItem({
              status: 'declined',
              fulfillmentNote: null,
              declineReason: 'No playable sources available',
            }),
          ],
        }),
      ),
    ).toEqual({
      fulfillmentNote: null,
      declineReason: 'No playable sources available',
    });

    expect(
      getMovieInlineDetails(
        makeRequest({
          mediaType: 'series',
          fulfillmentNote: 'Should not apply to movie inline helper',
          declineReason: 'Series decline',
        }),
      ),
    ).toEqual({
      fulfillmentNote: null,
      declineReason: null,
    });
  });

  it('formats timestamps concisely for current year, includes year for prior years, and exposes full tooltips', () => {
    expect(formatRequestTimestamp(null, FORMAT_OPTS)).toBe('');
    expect(formatRequestTimestamp(0, FORMAT_OPTS)).toBe('');
    expect(formatRequestTimestamp(Number.NaN, FORMAT_OPTS)).toBe('');

    const sameYearText = formatRequestTimestamp(CREATED_AT, FORMAT_OPTS);
    expect(sameYearText).toContain('Dec 23');
    expect(sameYearText).toContain('2:15');
    expect(sameYearText.includes('2026')).toBe(false);

    const priorYearText = formatRequestTimestamp(PRIOR_YEAR_AT, FORMAT_OPTS);
    expect(priorYearText).toContain('May 12');
    expect(priorYearText).toContain('2025');

    const tooltip = formatFullTimestamp(CREATED_AT, FORMAT_OPTS);
    expect(tooltip).toContain('2026');
    expect(tooltip).toContain('Dec 23');
  });

  it('builds lifecycle timelines for pending and downloading requests', () => {
    const pendingEvents = buildRequestTimeline(makeRequest({ status: 'pending' }), FORMAT_OPTS);
    expect(pendingEvents.length).toBe(1);
    expect(pendingEvents[0]!.kind).toBe('requested');
    expect(pendingEvents[0]!.label).toBe('Requested');
    expect(pendingEvents[0]!.epochMs).toBe(CREATED_AT);

    const downloadingEvents = buildRequestTimeline(
      makeRequest({ status: 'downloading' }),
      FORMAT_OPTS,
    );
    expect(downloadingEvents.length).toBe(1);
    expect(downloadingEvents[0]!.kind).toBe('requested');
  });

  it('builds lifecycle timelines for available requests using latest resolvedAt with updatedAt fallback', () => {
    const earlierResolved = Date.UTC(2026, 11, 23, 15, 0, 0);
    const laterResolved = Date.UTC(2026, 11, 23, 16, 30, 0);
    const withResolved = buildRequestTimeline(
      makeRequest({
        mediaType: 'series',
        status: 'available',
        counts: {
          total: 2,
          available: 2,
          downloading: 0,
          pending: 0,
          failed: 0,
          declined: 0,
          cancelled: 0,
        },
        items: [
          makeItem({ id: 1, season: 1, episode: 1, status: 'available', resolvedAt: earlierResolved }),
          makeItem({ id: 2, season: 1, episode: 2, status: 'available', resolvedAt: laterResolved }),
        ],
      }),
      FORMAT_OPTS,
    );

    expect(withResolved.map((e) => e.kind)).toEqual(['requested', 'fulfilled']);
    expect(withResolved[1]!.label).toBe('Fulfilled');
    expect(withResolved[1]!.epochMs).toBe(laterResolved);
    expect(withResolved[1]!.tone).toBe('success');

    const fallbackToUpdated = buildRequestTimeline(
      makeRequest({
        status: 'available',
        items: [makeItem({ status: 'available', resolvedAt: null })],
      }),
      FORMAT_OPTS,
    );
    expect(fallbackToUpdated[1]!.kind).toBe('fulfilled');
    expect(fallbackToUpdated[1]!.epochMs).toBe(UPDATED_AT);
  });

  it('builds lifecycle timelines for partial requests (Fulfilled when any available, Updated otherwise)', () => {
    const partialWithAvailable = buildRequestTimeline(
      makeRequest({
        mediaType: 'series',
        status: 'partial',
        counts: {
          total: 2,
          available: 1,
          downloading: 0,
          pending: 0,
          failed: 0,
          declined: 1,
          cancelled: 0,
        },
        items: [
          makeItem({ id: 1, season: 1, episode: 1, status: 'available', resolvedAt: RESOLVED_AT }),
          makeItem({ id: 2, season: 1, episode: 2, status: 'declined', resolvedAt: UPDATED_AT }),
        ],
      }),
      FORMAT_OPTS,
    );
    expect(partialWithAvailable.map((e) => e.kind)).toEqual(['requested', 'fulfilled']);
    expect(partialWithAvailable[1]!.epochMs).toBe(RESOLVED_AT);
    expect(partialWithAvailable[1]!.tone).toBe('success');

    const partialWithoutAvailable = buildRequestTimeline(
      makeRequest({
        mediaType: 'series',
        status: 'partial',
        counts: {
          total: 2,
          available: 0,
          downloading: 0,
          pending: 1,
          failed: 0,
          declined: 1,
          cancelled: 0,
        },
        items: [
          makeItem({ id: 1, season: 1, episode: 1, status: 'pending', resolvedAt: null }),
          makeItem({ id: 2, season: 1, episode: 2, status: 'declined', resolvedAt: RESOLVED_AT }),
        ],
      }),
      FORMAT_OPTS,
    );
    expect(partialWithoutAvailable.map((e) => e.kind)).toEqual(['requested', 'updated']);
    expect(partialWithoutAvailable[1]!.label).toBe('Updated');
    expect(partialWithoutAvailable[1]!.epochMs).toBe(UPDATED_AT);
  });

  it('builds lifecycle timelines for declined, cancelled, and failed requests', () => {
    const declined = buildRequestTimeline(
      makeRequest({
        status: 'declined',
        items: [makeItem({ status: 'declined', resolvedAt: RESOLVED_AT })],
      }),
      FORMAT_OPTS,
    );
    expect(declined.map((e) => e.kind)).toEqual(['requested', 'declined']);
    expect(declined[1]!.label).toBe('Declined');
    expect(declined[1]!.epochMs).toBe(RESOLVED_AT);
    expect(declined[1]!.tone).toBe('destructive');

    const declinedFallback = buildRequestTimeline(
      makeRequest({
        status: 'declined',
        items: [makeItem({ status: 'declined', resolvedAt: null })],
      }),
      FORMAT_OPTS,
    );
    expect(declinedFallback[1]!.epochMs).toBe(UPDATED_AT);

    const cancelled = buildRequestTimeline(
      makeRequest({ status: 'cancelled', updatedAt: UPDATED_AT }),
      FORMAT_OPTS,
    );
    expect(cancelled.map((e) => e.kind)).toEqual(['requested', 'cancelled']);
    expect(cancelled[1]!.label).toBe('Cancelled');
    expect(cancelled[1]!.epochMs).toBe(UPDATED_AT);

    const failed = buildRequestTimeline(
      makeRequest({ status: 'failed', updatedAt: UPDATED_AT }),
      FORMAT_OPTS,
    );
    expect(failed.map((e) => e.kind)).toEqual(['requested', 'failed']);
    expect(failed[1]!.label).toBe('Failed');
    expect(failed[1]!.epochMs).toBe(UPDATED_AT);
    expect(failed[1]!.tone).toBe('destructive');
  });

  it('builds per-episode timestamps only for terminal/resolved states', () => {
    expect(buildEpisodeTimestamp(makeItem({ status: 'pending' }), FORMAT_OPTS)).toBeNull();
    expect(buildEpisodeTimestamp(makeItem({ status: 'queued' }), FORMAT_OPTS)).toBeNull();
    expect(buildEpisodeTimestamp(makeItem({ status: 'downloading' }), FORMAT_OPTS)).toBeNull();

    const avail = buildEpisodeTimestamp(
      makeItem({ status: 'available', resolvedAt: RESOLVED_AT }),
      FORMAT_OPTS,
    );
    expect(avail?.label).toBe('Fulfilled');
    expect(avail?.epochMs).toBe(RESOLVED_AT);
    expect(avail?.tone).toBe('success');

    const declined = buildEpisodeTimestamp(
      makeItem({ status: 'declined', resolvedAt: RESOLVED_AT }),
      FORMAT_OPTS,
    );
    expect(declined?.label).toBe('Declined');
    expect(declined?.epochMs).toBe(RESOLVED_AT);
    expect(declined?.tone).toBe('destructive');

    const cancelled = buildEpisodeTimestamp(
      makeItem({ status: 'cancelled', updatedAt: UPDATED_AT }),
      FORMAT_OPTS,
    );
    expect(cancelled?.label).toBe('Cancelled');
    expect(cancelled?.epochMs).toBe(UPDATED_AT);

    const failed = buildEpisodeTimestamp(
      makeItem({ status: 'failed', updatedAt: UPDATED_AT }),
      FORMAT_OPTS,
    );
    expect(failed?.label).toBe('Failed');
    expect(failed?.epochMs).toBe(UPDATED_AT);
    expect(failed?.tone).toBe('destructive');
  });

  it('maps request tabs to backend status query filters and global statusCounts', () => {
    expect(getRequestTabStatusQuery('all')).toBeNull();
    expect(getRequestTabStatusQuery('pending')).toBe('pending');
    expect(getRequestTabStatusQuery('active')).toBe('downloading');
    expect(getRequestTabStatusQuery('partial_failed')).toBe('partial,failed');
    expect(getRequestTabStatusQuery('completed')).toBe('available');
    expect(getRequestTabStatusQuery('declined')).toBe('declined,cancelled');

    const counts = {
      all: 25,
      pending: 6,
      active: 2,
      partialFailed: 4,
      completed: 10,
      declined: 3,
    };
    expect(getRequestTabCount(counts, 'all')).toBe(25);
    expect(getRequestTabCount(counts, 'pending')).toBe(6);
    expect(getRequestTabCount(counts, 'active')).toBe(2);
    expect(getRequestTabCount(counts, 'partial_failed')).toBe(4);
    expect(getRequestTabCount(counts, 'completed')).toBe(10);
    expect(getRequestTabCount(counts, 'declined')).toBe(3);
    expect(getRequestTabCount(null, 'pending')).toBe(0);
  });

  it('enforces D01 hide eligibility strictly on counts.pending === 0 && counts.downloading === 0', () => {
    expect(
      canHideRequest(
        makeRequest({
          status: 'pending',
          counts: { total: 1, available: 0, downloading: 0, pending: 1, failed: 0, declined: 0, cancelled: 0 },
        }),
      ),
    ).toBe(false);

    expect(
      canHideRequest(
        makeRequest({
          status: 'downloading',
          counts: { total: 1, available: 0, downloading: 1, pending: 0, failed: 0, declined: 0, cancelled: 0 },
        }),
      ),
    ).toBe(false);

    // Partial series with pending item cannot be hidden (D01)
    expect(
      canHideRequest(
        makeRequest({
          mediaType: 'series',
          status: 'partial',
          counts: { total: 3, available: 1, downloading: 0, pending: 1, failed: 0, declined: 1, cancelled: 0 },
        }),
      ),
    ).toBe(false);

    // Partial series with downloading item cannot be hidden (D01)
    expect(
      canHideRequest(
        makeRequest({
          mediaType: 'series',
          status: 'partial',
          counts: { total: 3, available: 1, downloading: 1, pending: 0, failed: 0, declined: 1, cancelled: 0 },
        }),
      ),
    ).toBe(false);

    // Finished partial (available + declined, zero pending/downloading) IS hideable
    expect(
      canHideRequest(
        makeRequest({
          mediaType: 'series',
          status: 'partial',
          counts: { total: 2, available: 1, downloading: 0, pending: 0, failed: 0, declined: 1, cancelled: 0 },
        }),
      ),
    ).toBe(true);

    // Terminal states: available, declined, failed, cancelled are all hideable
    for (const status of ['available', 'declined', 'failed', 'cancelled'] as const) {
      expect(
        canHideRequest(
          makeRequest({
            status,
            counts: { total: 1, available: status === 'available' ? 1 : 0, downloading: 0, pending: 0, failed: status === 'failed' ? 1 : 0, declined: status === 'declined' ? 1 : 0, cancelled: status === 'cancelled' ? 1 : 0 },
          }),
        ),
      ).toBe(true);
    }
  });

  it('builds requests query params bypassing status tabs in hidden mode and detects return-to-active condition', () => {
    expect(
      buildRequestsListParams({
        visibility: 'active',
        activeTab: 'pending',
        page: 2,
        pageSize: 20,
      }),
    ).toEqual({
      page: 2,
      pageSize: 20,
      visibility: 'active',
      status: 'pending',
    });

    expect(
      buildRequestsListParams({
        visibility: 'hidden',
        activeTab: 'pending',
        page: 1,
        pageSize: 20,
      }),
    ).toEqual({
      page: 1,
      pageSize: 20,
      visibility: 'hidden',
    });

    expect(shouldReturnToActiveAfterHiddenLoad('hidden', 0, 0)).toBe(true);
    expect(shouldReturnToActiveAfterHiddenLoad('hidden', 1, 0)).toBe(false);
    expect(shouldReturnToActiveAfterHiddenLoad('active', 0, 0)).toBe(false);
  });
});
