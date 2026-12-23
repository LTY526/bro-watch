export type PaginationToken =
  | { kind: 'page'; page: number; key: string }
  | { kind: 'ellipsis'; key: string };

export interface PaginationRangeSummary {
  start: number;
  end: number;
  total: number;
  label: string;
}

export function buildPaginationTokens(
  currentPage: number,
  totalPages: number,
  siblingCount = 1,
): PaginationToken[] {
  const safeTotalPages = Math.floor(totalPages);
  if (!Number.isFinite(safeTotalPages) || safeTotalPages <= 0) {
    return [];
  }
  if (safeTotalPages === 1) {
    return [{ kind: 'page', page: 1, key: 'page-1' }];
  }

  const safeSiblings = Math.max(0, Math.floor(siblingCount));
  const safePage = Math.min(
    safeTotalPages,
    Math.max(1, Math.floor(Number.isFinite(currentPage) ? currentPage : 1)),
  );

  const visiblePages = new Set<number>([1, safeTotalPages]);
  const windowStart = Math.max(1, safePage - safeSiblings);
  const windowEnd = Math.min(safeTotalPages, safePage + safeSiblings);
  for (let p = windowStart; p <= windowEnd; p += 1) {
    visiblePages.add(p);
  }

  const edgeSpan = safeSiblings * 2 + 1;
  if (safePage <= safeSiblings + 1) {
    for (let p = 1; p <= Math.min(safeTotalPages, edgeSpan); p += 1) {
      visiblePages.add(p);
    }
  }
  if (safePage >= safeTotalPages - safeSiblings) {
    for (let p = Math.max(1, safeTotalPages - edgeSpan + 1); p <= safeTotalPages; p += 1) {
      visiblePages.add(p);
    }
  }

  const sorted = [...visiblePages].sort((a, b) => a - b);
  const tokens: PaginationToken[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const page = sorted[i]!;
    if (i > 0) {
      const prev = sorted[i - 1]!;
      const gap = page - prev;
      if (gap === 2) {
        const middle = prev + 1;
        tokens.push({ kind: 'page', page: middle, key: `page-${middle}` });
      } else if (gap > 2) {
        tokens.push({ kind: 'ellipsis', key: `ellipsis-${prev}-${page}` });
      }
    }
    tokens.push({ kind: 'page', page, key: `page-${page}` });
  }

  return tokens;
}

export function computePaginationRange(
  page: number,
  pageSize: number,
  total: number,
): PaginationRangeSummary {
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(total) ? total : 0));
  if (safeTotal === 0) {
    return { start: 0, end: 0, total: 0, label: 'Showing 0 of 0' };
  }

  const safePageSize = Math.max(1, Math.floor(Number.isFinite(pageSize) ? pageSize : 1));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const safePage = Math.min(
    totalPages,
    Math.max(1, Math.floor(Number.isFinite(page) ? page : 1)),
  );
  const start = (safePage - 1) * safePageSize + 1;
  const end = Math.min(safePage * safePageSize, safeTotal);

  return {
    start,
    end,
    total: safeTotal,
    label: `Showing ${start}–${end} of ${safeTotal}`,
  };
}
