import { describe, expect, it } from 'bun:test';
import {
  buildPaginationTokens,
  computePaginationRange,
  type PaginationToken,
} from './pagination.utils';

function compactTokens(tokens: readonly PaginationToken[]): Array<number | '…'> {
  return tokens.map((token) => (token.kind === 'page' ? token.page : '…'));
}

describe('pagination.utils', () => {
  it('handles empty, single-page, and small page counts without ellipses', () => {
    expect(compactTokens(buildPaginationTokens(1, 0))).toEqual([]);
    expect(compactTokens(buildPaginationTokens(1, -2))).toEqual([]);
    expect(compactTokens(buildPaginationTokens(1, 1))).toEqual([1]);
    expect(compactTokens(buildPaginationTokens(1, 3))).toEqual([1, 2, 3]);
    expect(compactTokens(buildPaginationTokens(3, 5))).toEqual([1, 2, 3, 4, 5]);
  });

  it('computes smart page windows with ellipses across start, middle, and end pages', () => {
    expect(compactTokens(buildPaginationTokens(1, 10))).toEqual([1, 2, 3, '…', 10]);
    expect(compactTokens(buildPaginationTokens(2, 10))).toEqual([1, 2, 3, '…', 10]);
    expect(compactTokens(buildPaginationTokens(3, 10))).toEqual([1, 2, 3, 4, '…', 10]);
    // Never replaces a single missing page (page 2) with an ellipsis
    expect(compactTokens(buildPaginationTokens(4, 10))).toEqual([1, 2, 3, 4, 5, '…', 10]);
    expect(compactTokens(buildPaginationTokens(5, 10))).toEqual([1, '…', 4, 5, 6, '…', 10]);
    expect(compactTokens(buildPaginationTokens(6, 10))).toEqual([1, '…', 5, 6, 7, '…', 10]);
    // Never replaces a single missing page (page 9) with an ellipsis
    expect(compactTokens(buildPaginationTokens(7, 10))).toEqual([1, '…', 6, 7, 8, 9, 10]);
    expect(compactTokens(buildPaginationTokens(8, 10))).toEqual([1, '…', 7, 8, 9, 10]);
    expect(compactTokens(buildPaginationTokens(9, 10))).toEqual([1, '…', 8, 9, 10]);
    expect(compactTokens(buildPaginationTokens(10, 10))).toEqual([1, '…', 8, 9, 10]);
  });

  it('clamps out-of-bounds currentPage values safely and generates unique token keys', () => {
    expect(compactTokens(buildPaginationTokens(0, 10))).toEqual([1, 2, 3, '…', 10]);
    expect(compactTokens(buildPaginationTokens(99, 10))).toEqual([1, '…', 8, 9, 10]);

    const middle = buildPaginationTokens(5, 12);
    const keys = middle.map((t) => t.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('computes accurate Showing X–Y of Z ranges including empty and partial last pages', () => {
    expect(computePaginationRange(1, 20, 0)).toEqual({
      start: 0,
      end: 0,
      total: 0,
      label: 'Showing 0 of 0',
    });

    expect(computePaginationRange(1, 20, 55)).toEqual({
      start: 1,
      end: 20,
      total: 55,
      label: 'Showing 1–20 of 55',
    });

    expect(computePaginationRange(2, 20, 55)).toEqual({
      start: 21,
      end: 40,
      total: 55,
      label: 'Showing 21–40 of 55',
    });

    expect(computePaginationRange(3, 20, 55)).toEqual({
      start: 41,
      end: 55,
      total: 55,
      label: 'Showing 41–55 of 55',
    });

    // Clamps out-of-range page to final valid page
    expect(computePaginationRange(9, 20, 55)).toEqual({
      start: 41,
      end: 55,
      total: 55,
      label: 'Showing 41–55 of 55',
    });
  });
});
