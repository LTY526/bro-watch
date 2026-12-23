import { describe, expect, it } from 'bun:test';
import {
  formatBytes,
  formatDedupeRequestSummary,
  formatEpisodeCode,
  formatEta,
  formatRequestSummaryCounts,
  matchesRequestTab,
} from './requests.utils';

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

  it('formats itemized request counts like "4/5 Available · 1 Rejected"', () => {
    const text = formatRequestSummaryCounts({
      total: 5,
      available: 4,
      downloading: 0,
      pending: 0,
      failed: 0,
      declined: 1,
      cancelled: 0,
    });
    expect(text).toBe('4/5 Available · 1 Rejected');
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
});
