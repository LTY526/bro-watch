import type { LibraryRootSetting, UpdateSettingsPayload } from './models';

export interface LibraryRootDraft {
  id: string;
  label: string;
  containerPath: string;
  jellyfinPath: string;
}

export interface StreamAddonDraft {
  manifestUrlInput: string;
  clearManifestUrl: boolean;
  cachedOnlyDefault: boolean;
}

export interface StorageDraft {
  jellyfinNamingEnabled: boolean;
  libraryRoots: LibraryRootDraft[];
}

export interface JellyfinDraft {
  jellyfinEnabled: boolean;
  jellyfinUrl: string;
  apiKeyInput: string;
  clearApiKey: boolean;
  jellyfinExcludedLibraryIds?: string[];
  jellyfinExcludedTags?: string[];
}

export function normalizeExcludedLibraryIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawId of ids) {
    const trimmed = rawId.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function normalizeExcludedTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawTag of tags) {
    const cleaned = rawTag.trim().toLowerCase();
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

export function parseExcludedTagInput(rawInput: string): string[] {
  return normalizeExcludedTags(rawInput.split(','));
}

export type SpeedLimitUnit = 'M' | 'K';

export interface ParsedSpeedLimit {
  value: number;
  unit: SpeedLimitUnit;
}

export function parseSpeedLimit(raw: string | null | undefined): ParsedSpeedLimit {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '0') {
    return { value: 0, unit: 'M' };
  }
  const match = /^([1-9]\d*)([KMG])?$/i.exec(trimmed);
  if (!match) {
    return { value: 0, unit: 'M' };
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? '').toUpperCase();
  if (unit === 'G') {
    return { value: amount * 1024, unit: 'M' };
  }
  if (unit === 'M') {
    return { value: amount, unit: 'M' };
  }
  if (unit === 'K') {
    return { value: amount, unit: 'K' };
  }
  // Plain bytes -> approximate into KB/s or MB/s
  if (amount >= 1024 * 1024) {
    return { value: Math.max(1, Math.round(amount / (1024 * 1024))), unit: 'M' };
  }
  return { value: Math.max(1, Math.round(amount / 1024)), unit: 'K' };
}

export function formatSpeedLimitSetting(value: number, unit: SpeedLimitUnit): string {
  const clean = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  if (clean <= 0) return '0';
  return `${clean}${unit}`;
}

export function speedLimitToKbps(value: number, unit: SpeedLimitUnit): number {
  const clean = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  if (clean <= 0) return 0;
  return unit === 'M' ? clean * 1024 : clean;
}

export interface DownloaderDraft {
  maxConcurrentDownloads: number;
  downloadSplit: number;
  downloadSpeedLimit: string;
  downloadPerFileSpeedLimit?: string;
}

export interface CreditsSettingsDraft {
  creditsEnabled: boolean;
  defaultDailyCredits: number;
  serverTimezone: string;
}

export function buildStreamAddonUpdatePayload(draft: StreamAddonDraft): UpdateSettingsPayload {
  const payload: UpdateSettingsPayload = {
    cachedOnlyDefault: draft.cachedOnlyDefault,
  };

  const trimmedUrl = draft.manifestUrlInput.trim();
  if (draft.clearManifestUrl) {
    payload.clearAIOStreamsUrl = true;
  } else if (trimmedUrl.length > 0) {
    payload.aiostreamsManifestUrl = trimmedUrl;
  }

  return payload;
}

export function buildStorageUpdatePayload(draft: StorageDraft): UpdateSettingsPayload {
  const libraryRoots: LibraryRootSetting[] = draft.libraryRoots.map((root) => {
    const id = root.id.trim();
    const label = root.label.trim();
    const containerPath = root.containerPath.trim();
    const jellyfinPath = root.jellyfinPath.trim();
    return jellyfinPath.length > 0
      ? { id, label, containerPath, jellyfinPath }
      : { id, label, containerPath };
  });

  return {
    jellyfinNamingEnabled: draft.jellyfinNamingEnabled,
    libraryRoots,
  };
}

export function buildJellyfinUpdatePayload(draft: JellyfinDraft): UpdateSettingsPayload {
  const trimmedUrl = draft.jellyfinUrl.trim();
  const payload: UpdateSettingsPayload = {
    jellyfinEnabled: draft.jellyfinEnabled,
    jellyfinUrl: trimmedUrl.length > 0 ? trimmedUrl : null,
  };

  const trimmedKey = draft.apiKeyInput.trim();
  if (draft.clearApiKey) {
    payload.clearJellyfinApiKey = true;
  } else if (trimmedKey.length > 0) {
    payload.jellyfinApiKey = trimmedKey;
  }

  if (draft.jellyfinExcludedLibraryIds !== undefined) {
    payload.jellyfinExcludedLibraryIds = normalizeExcludedLibraryIds(
      draft.jellyfinExcludedLibraryIds,
    );
  }

  if (draft.jellyfinExcludedTags !== undefined) {
    payload.jellyfinExcludedTags = normalizeExcludedTags(draft.jellyfinExcludedTags);
  }

  return payload;
}

export function buildDownloaderUpdatePayload(draft: DownloaderDraft): UpdateSettingsPayload {
  const speed = draft.downloadSpeedLimit.trim();
  const payload: UpdateSettingsPayload = {
    maxConcurrentDownloads: Math.trunc(draft.maxConcurrentDownloads),
    downloadSplit: Math.trunc(draft.downloadSplit),
    downloadSpeedLimit: speed.length > 0 ? speed : '0',
  };
  if (draft.downloadPerFileSpeedLimit !== undefined) {
    const perFile = draft.downloadPerFileSpeedLimit.trim();
    payload.downloadPerFileSpeedLimit = perFile.length > 0 ? perFile : '0';
  }
  return payload;
}

export function buildCreditsSettingsUpdatePayload(
  draft: CreditsSettingsDraft,
): UpdateSettingsPayload {
  const normalizedDaily = Number.isFinite(draft.defaultDailyCredits)
    ? Math.max(0, Math.min(1000, Math.trunc(draft.defaultDailyCredits)))
    : 5;
  const trimmedTz = draft.serverTimezone.trim();
  return {
    creditsEnabled: Boolean(draft.creditsEnabled),
    defaultDailyCredits: normalizedDaily,
    serverTimezone: trimmedTz.length > 0 ? trimmedTz : 'UTC',
  };
}

export function buildTestManifestPayload(candidateUrl: string): { manifestUrl?: string } {
  const trimmed = candidateUrl.trim();
  return trimmed.length > 0 ? { manifestUrl: trimmed } : {};
}

export function buildTestJellyfinPayload(
  jellyfinUrl: string,
  candidateApiKey: string,
): { jellyfinUrl?: string; jellyfinApiKey?: string } {
  const payload: { jellyfinUrl?: string; jellyfinApiKey?: string } = {};
  const trimmedUrl = jellyfinUrl.trim();
  const trimmedKey = candidateApiKey.trim();
  if (trimmedUrl.length > 0) {
    payload.jellyfinUrl = trimmedUrl;
  }
  if (trimmedKey.length > 0) {
    payload.jellyfinApiKey = trimmedKey;
  }
  return payload;
}

export function slugifyRootId(labelOrPath: string, existingIds: readonly string[]): string {
  const base = labelOrPath
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'library';

  const used = new Set(existingIds);
  if (!used.has(base)) {
    return base;
  }

  let index = 2;
  while (used.has(`${base}-${index}`)) {
    index += 1;
  }
  return `${base}-${index}`;
}
