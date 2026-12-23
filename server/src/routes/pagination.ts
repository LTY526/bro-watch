export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const MAX_LEGACY_LIMIT = 500;
export const MAX_PAGE = 1_000_000;
export const MAX_OFFSET = 100_000_000;

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface ParsedPaginationQuery {
  page: number;
  pageSize: number;
  offset: number;
}

function parseNonNegativeIntParam(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };

  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `${name} must be an integer between ${min} and ${max}` };
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, error: `${name} must be an integer between ${min} and ${max}` };
  }

  return { ok: true, value: parsed };
}

export function parsePaginationQuery(
  getQuery: (name: string) => string | undefined,
): { ok: true; value: ParsedPaginationQuery } | { ok: false; error: string } {
  const pageRes = parseNonNegativeIntParam(getQuery('page'), 'page', 1, MAX_PAGE);
  if (!pageRes.ok) return pageRes;

  const pageSizeRes = parseNonNegativeIntParam(
    getQuery('pageSize'),
    'pageSize',
    1,
    MAX_PAGE_SIZE,
  );
  if (!pageSizeRes.ok) return pageSizeRes;

  const limitRes = parseNonNegativeIntParam(
    getQuery('limit'),
    'limit',
    1,
    MAX_LEGACY_LIMIT,
  );
  if (!limitRes.ok) return limitRes;

  const offsetRes = parseNonNegativeIntParam(
    getQuery('offset'),
    'offset',
    0,
    MAX_OFFSET,
  );
  if (!offsetRes.ok) return offsetRes;

  const effectivePageSize = pageSizeRes.value ?? limitRes.value ?? DEFAULT_PAGE_SIZE;

  let effectivePage: number;
  let effectiveOffset: number;
  if (pageRes.value !== undefined) {
    effectivePage = pageRes.value;
    effectiveOffset = (effectivePage - 1) * effectivePageSize;
  } else if (offsetRes.value !== undefined) {
    effectiveOffset = offsetRes.value;
    effectivePage = Math.floor(effectiveOffset / effectivePageSize) + 1;
  } else {
    effectivePage = 1;
    effectiveOffset = 0;
  }

  return {
    ok: true,
    value: {
      page: effectivePage,
      pageSize: effectivePageSize,
      offset: effectiveOffset,
    },
  };
}

export function buildPaginationMeta(
  page: number,
  pageSize: number,
  total: number,
): PaginationMeta {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const safeTotal = Math.max(0, Math.floor(total));
  const safePage = Math.max(1, Math.floor(page));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize));

  return {
    page: safePage,
    pageSize: safePageSize,
    total: safeTotal,
    totalPages,
  };
}
