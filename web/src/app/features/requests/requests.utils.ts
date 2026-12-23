import type {
  CreateRequestResponse,
  RequestCounts,
  RequestDTO,
  RequestItemStatus,
  RequestStatus,
} from '../../core/models';

export type RequestFilterTab =
  | 'all'
  | 'pending'
  | 'active'
  | 'partial_failed'
  | 'completed'
  | 'declined';

export interface DedupeToastSummary {
  message: string;
  variant: 'success' | 'default';
}

export function formatDedupeRequestSummary(
  res: Pick<CreateRequestResponse, 'addedCount' | 'skippedDuplicateCount' | 'skippedLibraryCount'>,
): DedupeToastSummary {
  const { addedCount, skippedDuplicateCount, skippedLibraryCount } = res;

  if (addedCount > 0) {
    const noun = addedCount === 1 ? 'request' : 'requests';
    const skippedParts: string[] = [];
    if (skippedDuplicateCount > 0) {
      skippedParts.push(`${skippedDuplicateCount} already requested`);
    }
    if (skippedLibraryCount > 0) {
      skippedParts.push(`${skippedLibraryCount} already in Jellyfin`);
    }
    const suffix = skippedParts.length > 0 ? ` (${skippedParts.join(', ')})` : '';
    return {
      message: `Added ${addedCount} ${noun}${suffix}`,
      variant: 'success',
    };
  }

  if (skippedDuplicateCount > 0 && skippedLibraryCount > 0) {
    return {
      message: `Added 0 new requests (${skippedDuplicateCount} already requested, ${skippedLibraryCount} already in Jellyfin)`,
      variant: 'default',
    };
  }
  if (skippedDuplicateCount > 0) {
    return {
      message: 'Added 0 new requests (all already requested)',
      variant: 'default',
    };
  }
  if (skippedLibraryCount > 0) {
    return {
      message: 'Added 0 new requests (all already in Jellyfin)',
      variant: 'default',
    };
  }

  return {
    message: 'No new items were added to your requests',
    variant: 'default',
  };
}

export function formatRequestSummaryCounts(counts: RequestCounts, progress?: number): string {
  const parts: string[] = [];
  if (counts.available > 0) {
    parts.push(`${counts.available}/${counts.total} Available`);
  }
  if (counts.downloading > 0) {
    const pctText =
      typeof progress === 'number' && Number.isFinite(progress) && progress > 0
        ? ` (${Math.round(progress)}%)`
        : '';
    parts.push(`${counts.downloading} Downloading${pctText}`);
  }
  if (counts.pending > 0) {
    parts.push(`${counts.pending} Pending`);
  }
  if (counts.declined > 0) {
    parts.push(`${counts.declined} Rejected`);
  }
  if (counts.failed > 0) {
    parts.push(`${counts.failed} Failed`);
  }
  if (counts.cancelled > 0) {
    parts.push(`${counts.cancelled} Cancelled`);
  }
  return parts.length > 0 ? parts.join(' · ') : `${counts.total} item(s)`;
}

export function matchesRequestTab(request: Pick<RequestDTO, 'status'>, tab: RequestFilterTab): boolean {
  switch (tab) {
    case 'all':
      return true;
    case 'pending':
      return request.status === 'pending';
    case 'active':
      return request.status === 'downloading';
    case 'partial_failed':
      return request.status === 'partial' || request.status === 'failed';
    case 'completed':
      return request.status === 'available';
    case 'declined':
      return request.status === 'declined' || request.status === 'cancelled';
  }
}

export function formatStatusLabel(status: RequestStatus | RequestItemStatus): string {
  if (status === 'declined') return 'REJECTED';
  return status.toUpperCase();
}

export function formatEpisodeCode(season: number, episode: number): string {
  if (season < 0 || episode < 0) return 'Movie';
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const decimals = unitIdx >= 3 ? 2 : unitIdx >= 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${units[unitIdx]}`;
}

export function formatEta(etaSeconds: number | null | undefined): string {
  if (etaSeconds === null || etaSeconds === undefined || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return '';
  }
  const total = Math.round(etaSeconds);
  if (total < 60) return `${total}s left`;
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins < 60) return `${mins}m ${secs}s left`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m left`;
}
