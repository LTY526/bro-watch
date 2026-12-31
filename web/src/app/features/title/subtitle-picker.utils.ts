import type { CompletedDownloadSignal } from '../../core/downloads-store.service';
import type {
  BatchSubtitleEpisodeInput,
  BatchSubtitleMatchRequestPayload,
  BatchSubtitleMatchResponse,
  CatalogMediaType,
  DownloadSubtitleItemPayload,
  SubtitleCandidateDTO,
  SubtitleQuotaInfo,
  SubtitleSearchRequestPayload,
  SubtitleSelectionInput,
  SubtitleTargetDTO,
  SubtitleTargetsResponse,
  SubtitleWarningDTO,
} from '../../core/models';
import {
  DEFAULT_SUBTITLE_PREFERRED_LANGUAGES,
  normalizeSubtitlePreferredLanguages,
} from '../../core/settings-payload';
import { formatEpisodeCode } from '../requests/requests.utils';

export const MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD = 20;
export const MAX_BATCH_SUBTITLE_ITEMS = 50;

export const COMMON_SUBTITLE_LANGUAGES: readonly string[] = [
  'en',
  'zh-cn',
  'zh-tw',
  'es',
  'fr',
  'de',
  'ja',
  'ko',
  'pt-br',
];

export const SUBTITLE_LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  'zh-cn': 'Chinese (Simplified)',
  'zh-tw': 'Chinese (Traditional)',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  ja: 'Japanese',
  ko: 'Korean',
  'pt-br': 'Portuguese (BR)',
  pt: 'Portuguese',
  it: 'Italian',
  ru: 'Russian',
  ar: 'Arabic',
  nl: 'Dutch',
  pl: 'Polish',
  sv: 'Swedish',
  tr: 'Turkish',
  vi: 'Vietnamese',
  th: 'Thai',
  id: 'Indonesian',
  hi: 'Hindi',
};

export interface SubtitleSeasonGroup {
  season: number;
  label: string;
  isSpecials: boolean;
  targets: SubtitleTargetDTO[];
  actionableCount: number;
}

export interface SubtitleExistingBadge {
  kind: 'existing' | 'staged' | 'failed';
  code: string;
  label: string;
  title: string;
}

export interface SubtitleTargetsEligibilitySummary {
  hasAnyTargets: boolean;
  actionableCount: number;
  unmappedCount: number;
  downloadingCount: number;
  onDiskCount: number;
  canOpen: boolean;
  disabledHint: string | null;
}

export interface SubtitleQuotaGuardState {
  selectedCount: number;
  remaining: number | null;
  resetTimeUtc: string | null;
  exceedsQuota: boolean;
  isLow: boolean;
  severity: 'ok' | 'warning' | 'danger' | 'unknown';
  summaryText: string;
}

export interface BatchSubtitleEpisodeDescriptor {
  season: number;
  episode: number;
  episodeTitle?: string | null;
  targetKey?: string;
  downloadId?: number | null;
  videoPath?: string | null;
  videoFilename?: string | null;
}

export interface BatchSubtitleRow {
  rowKey: string;
  season: number;
  episode: number;
  episodeTitle: string;
  targetKey?: string;
  downloadId: number | null;
  videoPath: string | null;
  videoFilename: string | null;
  selectedByLanguage: Record<string, SubtitleCandidateDTO | null>;
  alternatives: SubtitleCandidateDTO[];
  error?: string;
}

export function formatSubtitleLanguageCode(code: string | null | undefined): string {
  const cleaned = (code ?? '').trim().toLowerCase();
  return cleaned ? cleaned.toUpperCase() : 'SUB';
}

export function getSubtitleLanguageName(code: string | null | undefined): string {
  const cleaned = (code ?? '').trim().toLowerCase();
  if (!cleaned) return 'Unknown';
  return SUBTITLE_LANGUAGE_LABELS[cleaned] ?? cleaned.toUpperCase();
}

export function resolveAvailableLanguageChoices(
  preferredLanguages: readonly string[] | null | undefined,
  selectedLanguages: readonly string[] = [],
): string[] {
  const pref = normalizeSubtitlePreferredLanguages(
    preferredLanguages && preferredLanguages.length > 0
      ? preferredLanguages
      : DEFAULT_SUBTITLE_PREFERRED_LANGUAGES,
  );
  const sel = normalizeSubtitlePreferredLanguages(selectedLanguages);
  return normalizeSubtitlePreferredLanguages([...pref, ...sel, ...COMMON_SUBTITLE_LANGUAGES]);
}

export function resolveInitialSubtitleLanguages(
  preferredLanguages: readonly string[] | null | undefined,
): string[] {
  const normalized = normalizeSubtitlePreferredLanguages(preferredLanguages ?? []);
  if (normalized.length > 0) return normalized;
  return [...DEFAULT_SUBTITLE_PREFERRED_LANGUAGES];
}

export function toggleSubtitleLanguageSelection(
  current: readonly string[],
  code: string,
): string[] {
  const normalizedCode = code.trim().toLowerCase();
  if (!normalizedCode) return [...current];
  const normalizedCurrent = normalizeSubtitlePreferredLanguages(current);
  if (normalizedCurrent.includes(normalizedCode)) {
    // Keep at least one active language so search/batch-match requests always stay valid
    if (normalizedCurrent.length <= 1) {
      return normalizedCurrent;
    }
    return normalizedCurrent.filter((item) => item !== normalizedCode);
  }
  return normalizeSubtitlePreferredLanguages([...normalizedCurrent, normalizedCode]);
}

export function isSubtitleTargetActionable(target: SubtitleTargetDTO): boolean {
  if (target.source === 'downloading') {
    return typeof target.downloadId === 'number' && target.downloadId > 0;
  }
  return Boolean(target.pathResolved && target.videoPath && target.videoPath.trim().length > 0);
}

export function formatSubtitleTargetSourceBadge(
  target: Pick<SubtitleTargetDTO, 'source' | 'downloadStatus'>,
): string {
  if (target.source === 'downloading') {
    switch (target.downloadStatus) {
      case 'queued':
        return 'QUEUING';
      case 'paused':
        return 'PAUSED';
      case 'validating':
        return 'VALIDATING';
      case 'moving':
        return 'MOVING';
      default:
        return 'DOWNLOADING';
    }
  }
  if (target.source === 'jellyfin') return 'IN JELLYFIN';
  return 'LOCAL';
}

export function isSubtitleTargetActivelyDownloading(
  target: Pick<SubtitleTargetDTO, 'source' | 'downloadStatus'>,
): boolean {
  return (
    target.source === 'downloading' &&
    target.downloadStatus !== 'queued' &&
    target.downloadStatus !== 'paused'
  );
}

export function summarizeSubtitleTargetsEligibility(
  response: SubtitleTargetsResponse | null,
  mediaType: CatalogMediaType,
  loading = false,
): SubtitleTargetsEligibilitySummary {
  if (!response) {
    return {
      hasAnyTargets: false,
      actionableCount: 0,
      unmappedCount: 0,
      downloadingCount: 0,
      onDiskCount: 0,
      canOpen: false,
      disabledHint: loading
        ? 'Checking library and active downloads…'
        : mediaType === 'movie'
          ? 'Download this movie or add it to Jellyfin first to find subtitles.'
          : 'Download at least one episode or add it to Jellyfin first to find subtitles.',
    };
  }

  let actionableCount = 0;
  let unmappedCount = 0;
  let downloadingCount = 0;
  let onDiskCount = 0;

  for (const target of response.targets) {
    if (isSubtitleTargetActionable(target)) {
      actionableCount += 1;
    } else if (!target.pathResolved) {
      unmappedCount += 1;
    }
    if (target.source === 'downloading') {
      downloadingCount += 1;
    } else {
      onDiskCount += 1;
    }
  }

  const hasAnyTargets = response.targets.length > 0;
  const canOpen = hasAnyTargets;
  const disabledHint = hasAnyTargets
    ? null
    : mediaType === 'movie'
      ? 'Download this movie or add it to Jellyfin first to find subtitles.'
      : 'Download at least one episode or add it to Jellyfin first to find subtitles.';

  return {
    hasAnyTargets,
    actionableCount,
    unmappedCount,
    downloadingCount,
    onDiskCount,
    canOpen,
    disabledHint,
  };
}

export function groupSubtitleTargetsBySeason(
  targets: readonly SubtitleTargetDTO[],
): SubtitleSeasonGroup[] {
  const bySeason = new Map<number, SubtitleTargetDTO[]>();

  for (const target of targets) {
    const season = target.season ?? 0;
    const list = bySeason.get(season) ?? [];
    list.push(target);
    bySeason.set(season, list);
  }

  const sortedSeasons = [...bySeason.keys()].sort((a, b) => {
    if (a === 0 && b !== 0) return 1;
    if (b === 0 && a !== 0) return -1;
    return a - b;
  });

  return sortedSeasons.map((season) => {
    const seasonTargets = [...(bySeason.get(season) ?? [])].sort((a, b) => {
      const epDiff = (a.episode ?? 0) - (b.episode ?? 0);
      if (epDiff !== 0) return epDiff;
      return a.targetKey.localeCompare(b.targetKey);
    });

    return {
      season,
      label: season === 0 ? 'Season 00 · Specials' : `Season ${season}`,
      isSpecials: season === 0,
      targets: seasonTargets,
      actionableCount: seasonTargets.filter(isSubtitleTargetActionable).length,
    };
  });
}

export function getTargetSubtitleBadges(target: SubtitleTargetDTO): SubtitleExistingBadge[] {
  const badges: SubtitleExistingBadge[] = [];
  const seen = new Set<string>();

  for (const existing of target.existingSubtitles) {
    const code = (
      existing.language ??
      existing.extension.replace(/^\./, '') ??
      'sub'
    ).toLowerCase();
    const key = `existing:${code}:${existing.filename}`;
    if (seen.has(key)) continue;
    seen.add(key);
    badges.push({
      kind: 'existing',
      code,
      label: formatSubtitleLanguageCode(existing.language ?? existing.extension.replace(/^\./, '')),
      title: existing.filename,
    });
  }

  for (const staged of target.stagedSubtitles) {
    if (staged.status === 'moved') continue;
    const code = staged.language.toLowerCase();
    const kind = staged.status === 'failed' ? 'failed' : 'staged';
    const key = `${kind}:${staged.id}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    badges.push({
      kind,
      code,
      label:
        kind === 'failed'
          ? `${formatSubtitleLanguageCode(code)} FAILED`
          : `${formatSubtitleLanguageCode(code)} STAGED`,
      title:
        kind === 'failed'
          ? staged.errorMessage || 'Subtitle staging failed'
          : staged.releaseName || `Staged ${code} subtitle`,
    });
  }

  return badges;
}

export function targetHasAnySubtitleLanguage(
  target: SubtitleTargetDTO,
  languages: readonly string[],
): boolean {
  const normalized = new Set(normalizeSubtitlePreferredLanguages(languages));
  if (normalized.size === 0) {
    return (
      target.existingSubtitles.length > 0 ||
      target.stagedSubtitles.some((item) => item.status === 'staged')
    );
  }

  for (const existing of target.existingSubtitles) {
    if (existing.language && normalized.has(existing.language.trim().toLowerCase())) {
      return true;
    }
  }
  for (const staged of target.stagedSubtitles) {
    if (staged.status === 'staged' && normalized.has(staged.language.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function formatSubtitleTargetLabel(target: SubtitleTargetDTO): string {
  if (target.mediaType === 'series' && target.season !== null && target.episode !== null) {
    const base = formatEpisodeCode(target.season, target.episode);
    if (target.multiEpisodeRange && target.multiEpisodeRange.end > target.multiEpisodeRange.start) {
      return `${base}-E${String(target.multiEpisodeRange.end).padStart(2, '0')}`;
    }
    return base;
  }
  return target.videoFilename || 'Movie File';
}

export function formatPathResolutionReason(reason: string | null | undefined): string {
  switch (reason) {
    case 'UNMAPPED_JELLYFIN_PATH':
      return 'Jellyfin file path does not match any Library Root mapping. Set the Jellyfin Path in Settings → Storage & Naming.';
    case 'FILE_NOT_FOUND':
      return 'Mapped video file was not found on disk at the configured container path.';
    default:
      return reason
        ? `Unable to resolve local video file (${reason}).`
        : 'Unable to resolve local video file path.';
  }
}

export function shouldRefreshTargetsOnDownloadCompleted(
  event: CompletedDownloadSignal | null,
  activeImdbId: string | null,
  currentTargets: readonly SubtitleTargetDTO[],
): boolean {
  if (!event || !activeImdbId) return false;
  if (event.imdbId === null) {
    return true;
  }
  if (event.imdbId.trim().toLowerCase() === activeImdbId.trim().toLowerCase()) {
    return true;
  }
  if (event.downloadId !== null) {
    return currentTargets.some((target) => target.downloadId === event.downloadId);
  }
  return false;
}

export function validateSubtitleSearchInput(options: {
  matchImdb: boolean;
  imdbId?: string | null;
  query: string;
  languages: readonly string[];
}): string | null {
  const normalizedLangs = normalizeSubtitlePreferredLanguages(options.languages);
  if (normalizedLangs.length === 0) {
    return 'Select at least one subtitle language.';
  }
  const hasQuery = options.query.trim().length > 0;
  const hasImdb = Boolean(options.imdbId && /^tt\d+$/i.test(options.imdbId.trim()));
  if (!options.matchImdb && !hasQuery) {
    return 'Enter a search term when "Match IMDb ID" is turned off.';
  }
  if (options.matchImdb && !hasImdb && !hasQuery) {
    return 'Enter a search term or IMDb ID to search subtitles.';
  }
  return null;
}

export function buildSubtitleSearchPayload(options: {
  mediaType: CatalogMediaType;
  imdbId?: string | null;
  season?: number | null;
  episode?: number | null;
  query: string;
  matchImdb: boolean;
  languages: readonly string[];
  videoFilename?: string | null;
}): SubtitleSearchRequestPayload {
  const languages = normalizeSubtitlePreferredLanguages(options.languages);
  const trimmedQuery = options.query.trim();
  const trimmedImdb = options.imdbId?.trim();
  const trimmedVideo = options.videoFilename?.trim();

  const payload: SubtitleSearchRequestPayload = {
    mediaType: options.mediaType,
    matchImdb: options.matchImdb,
  };

  if (options.matchImdb && trimmedImdb && /^tt\d+$/i.test(trimmedImdb)) {
    payload.imdbId = trimmedImdb;
  }
  if (options.mediaType === 'series') {
    if (
      typeof options.season === 'number' &&
      Number.isInteger(options.season) &&
      options.season >= 0
    ) {
      payload.season = options.season;
    }
    if (
      typeof options.episode === 'number' &&
      Number.isInteger(options.episode) &&
      options.episode >= 0
    ) {
      payload.episode = options.episode;
    }
  }
  if (trimmedQuery.length > 0) {
    payload.query = trimmedQuery;
  }
  if (languages.length > 0) {
    payload.languages = languages;
  }
  if (trimmedVideo && trimmedVideo.length > 0) {
    payload.videoFilename = trimmedVideo;
  }

  return payload;
}

export function candidateSelectionKey(
  candidate: Pick<SubtitleCandidateDTO, 'provider' | 'providerFileId'>,
): string {
  return `${candidate.provider}:${candidate.providerFileId}`;
}

export function toggleSubtitleCandidateSelection(
  current: readonly SubtitleCandidateDTO[],
  candidate: SubtitleCandidateDTO,
  maxItems = MAX_ATTACHED_SUBTITLES_PER_DOWNLOAD,
): SubtitleCandidateDTO[] {
  const key = candidateSelectionKey(candidate);
  const exists = current.some((item) => candidateSelectionKey(item) === key);
  if (exists) {
    return current.filter((item) => candidateSelectionKey(item) !== key);
  }
  if (current.length >= maxItems) {
    return [...current];
  }
  return [...current, candidate];
}

export function toSubtitleSelectionInputs(
  candidates: readonly SubtitleCandidateDTO[],
): SubtitleSelectionInput[] {
  const seen = new Set<string>();
  const items: SubtitleSelectionInput[] = [];
  for (const candidate of candidates) {
    const key = candidateSelectionKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      provider: 'opensubtitles',
      providerFileId: String(candidate.providerFileId),
      language: candidate.language.trim().toLowerCase(),
      releaseName: candidate.release || candidate.fileName || null,
    });
  }
  return items;
}

export function buildStandaloneDownloadItems(
  target: SubtitleTargetDTO,
  candidates: readonly SubtitleCandidateDTO[],
): DownloadSubtitleItemPayload[] {
  if (!isSubtitleTargetActionable(target)) {
    return [];
  }
  const seen = new Set<string>();
  const items: DownloadSubtitleItemPayload[] = [];
  for (const candidate of candidates) {
    const key = candidateSelectionKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    const base: DownloadSubtitleItemPayload = {
      provider: 'opensubtitles',
      providerFileId: String(candidate.providerFileId),
      language: candidate.language.trim().toLowerCase(),
      releaseName: candidate.release || candidate.fileName || null,
    };
    if (target.source === 'downloading' && target.downloadId !== null) {
      base.downloadId = target.downloadId;
    } else if (target.videoPath) {
      base.videoPath = target.videoPath;
    }
    items.push(base);
  }
  return items;
}

export function validateBatchSubtitleMatchInput(options: {
  imdbId: string;
  languages: readonly string[];
  matchImdb: boolean;
  releaseHint: string;
  episodesCount: number;
}): string | null {
  if (!/^tt\d+$/i.test(options.imdbId.trim())) {
    return 'A valid IMDb ID is required for batch subtitle matching.';
  }
  if (normalizeSubtitlePreferredLanguages(options.languages).length === 0) {
    return 'Select at least one subtitle language.';
  }
  if (options.episodesCount <= 0) {
    return 'Select at least one eligible episode to match subtitles.';
  }
  if (options.episodesCount > MAX_BATCH_SUBTITLE_ITEMS) {
    return `At most ${MAX_BATCH_SUBTITLE_ITEMS} episodes can be batch-matched at once.`;
  }
  if (!options.matchImdb && options.releaseHint.trim().length === 0) {
    return 'Enter a release hint when "Match IMDb ID" is turned off.';
  }
  return null;
}

export function buildBatchSubtitleMatchPayload(options: {
  imdbId: string;
  season: number;
  languages: readonly string[];
  releaseHint: string;
  matchImdb: boolean;
  episodes: readonly BatchSubtitleEpisodeDescriptor[];
}): BatchSubtitleMatchRequestPayload {
  const languages = normalizeSubtitlePreferredLanguages(options.languages);
  const trimmedHint = options.releaseHint.trim();

  const episodes: BatchSubtitleEpisodeInput[] = options.episodes
    .slice(0, MAX_BATCH_SUBTITLE_ITEMS)
    .map((ep) => {
      const item: BatchSubtitleEpisodeInput = { episode: ep.episode };
      if (ep.videoFilename && ep.videoFilename.trim().length > 0) {
        item.videoFilename = ep.videoFilename.trim();
      }
      if (ep.targetKey && ep.targetKey.trim().length > 0) {
        item.targetKey = ep.targetKey.trim();
      }
      if (typeof ep.downloadId === 'number' && ep.downloadId > 0) {
        item.downloadId = ep.downloadId;
      }
      if (ep.videoPath && ep.videoPath.trim().length > 0) {
        item.videoPath = ep.videoPath.trim();
      }
      return item;
    });

  return {
    imdbId: options.imdbId.trim(),
    season: options.season,
    ...(languages.length > 0 ? { languages } : {}),
    ...(trimmedHint.length > 0 ? { releaseHint: trimmedHint } : {}),
    matchImdb: options.matchImdb,
    episodes,
  };
}

export function batchSubtitleRowKey(season: number, episode: number, targetKey?: string): string {
  return targetKey ? `${season}:${episode}:${targetKey}` : `${season}:${episode}`;
}

export function createBatchSubtitleRows(
  descriptors: readonly BatchSubtitleEpisodeDescriptor[],
  response: BatchSubtitleMatchResponse,
): BatchSubtitleRow[] {
  const languages = normalizeSubtitlePreferredLanguages(response.languages);
  const byTargetKey = new Map<string, BatchSubtitleMatchResponse['results'][number]>();
  const byEpisode = new Map<number, BatchSubtitleMatchResponse['results'][number]>();

  for (const result of response.results) {
    if (result.targetKey) {
      byTargetKey.set(result.targetKey, result);
    }
    if (!byEpisode.has(result.episode)) {
      byEpisode.set(result.episode, result);
    }
  }

  return descriptors.map((desc) => {
    const matched =
      (desc.targetKey ? byTargetKey.get(desc.targetKey) : undefined) ?? byEpisode.get(desc.episode);
    const alternatives: SubtitleCandidateDTO[] = [...(matched?.alternatives ?? [])];
    const selectedByLanguage: Record<string, SubtitleCandidateDTO | null> = {};

    for (const lang of languages) {
      const picked =
        matched?.matchedByLanguage?.[lang] ??
        (languages.length === 1 && matched?.matchedSubtitle?.language.toLowerCase() === lang
          ? matched.matchedSubtitle
          : null);
      selectedByLanguage[lang] = picked;
      if (
        picked &&
        !alternatives.some((alt) => candidateSelectionKey(alt) === candidateSelectionKey(picked))
      ) {
        alternatives.unshift(picked);
      }
    }

    return {
      rowKey: batchSubtitleRowKey(desc.season, desc.episode, desc.targetKey),
      season: desc.season,
      episode: desc.episode,
      episodeTitle: desc.episodeTitle?.trim() || `Episode ${desc.episode}`,
      ...(desc.targetKey ? { targetKey: desc.targetKey } : {}),
      downloadId: desc.downloadId ?? null,
      videoPath: desc.videoPath ?? null,
      videoFilename: desc.videoFilename ?? null,
      selectedByLanguage,
      alternatives,
      ...(matched?.error ? { error: matched.error } : {}),
    };
  });
}

export function getAlternativesForLanguage(
  row: Pick<BatchSubtitleRow, 'alternatives' | 'selectedByLanguage'>,
  language: string,
): SubtitleCandidateDTO[] {
  const lang = language.trim().toLowerCase();
  const filtered = row.alternatives.filter(
    (candidate) => candidate.language.trim().toLowerCase() === lang,
  );
  const selected = row.selectedByLanguage[lang];
  if (
    selected &&
    !filtered.some((item) => candidateSelectionKey(item) === candidateSelectionKey(selected))
  ) {
    return [selected, ...filtered];
  }
  return filtered;
}

export function swapBatchSubtitleSelection(
  rows: readonly BatchSubtitleRow[],
  rowKey: string,
  language: string,
  providerFileId: string,
): BatchSubtitleRow[] {
  const lang = language.trim().toLowerCase();
  return rows.map((row) => {
    if (row.rowKey !== rowKey) return row;
    if (!providerFileId) {
      return {
        ...row,
        selectedByLanguage: {
          ...row.selectedByLanguage,
          [lang]: null,
        },
      };
    }
    const candidate =
      getAlternativesForLanguage(row, lang).find(
        (alt) => String(alt.providerFileId) === String(providerFileId),
      ) ?? null;
    return {
      ...row,
      selectedByLanguage: {
        ...row.selectedByLanguage,
        [lang]: candidate,
      },
    };
  });
}

export function getSelectedCandidatesForBatchRow(
  row: Pick<BatchSubtitleRow, 'selectedByLanguage'>,
  languages: readonly string[],
): SubtitleCandidateDTO[] {
  const normalizedLangs = normalizeSubtitlePreferredLanguages(languages);
  const seen = new Set<string>();
  const picked: SubtitleCandidateDTO[] = [];
  for (const lang of normalizedLangs) {
    const candidate = row.selectedByLanguage[lang];
    if (!candidate) continue;
    const key = candidateSelectionKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(candidate);
  }
  return picked;
}

export function countBatchSelectedSubtitles(
  rows: readonly BatchSubtitleRow[],
  languages: readonly string[],
): number {
  let total = 0;
  for (const row of rows) {
    total += getSelectedCandidatesForBatchRow(row, languages).length;
  }
  return total;
}

export function buildBatchSubtitleDownloadItems(
  rows: readonly BatchSubtitleRow[],
  languages: readonly string[],
): DownloadSubtitleItemPayload[] {
  const items: DownloadSubtitleItemPayload[] = [];
  for (const row of rows) {
    const candidates = getSelectedCandidatesForBatchRow(row, languages);
    for (const candidate of candidates) {
      const payload: DownloadSubtitleItemPayload = {
        provider: 'opensubtitles',
        providerFileId: String(candidate.providerFileId),
        language: candidate.language.trim().toLowerCase(),
        releaseName: candidate.release || candidate.fileName || null,
      };
      if (row.downloadId !== null && row.downloadId > 0) {
        payload.downloadId = row.downloadId;
      } else if (row.videoPath && row.videoPath.trim().length > 0) {
        payload.videoPath = row.videoPath;
      } else {
        continue;
      }
      items.push(payload);
    }
  }
  return items;
}

export function buildBatchSubtitleSelectionsMap(
  rows: readonly BatchSubtitleRow[],
  languages: readonly string[],
): Map<string, SubtitleSelectionInput[]> {
  const map = new Map<string, SubtitleSelectionInput[]>();
  for (const row of rows) {
    const candidates = getSelectedCandidatesForBatchRow(row, languages);
    if (candidates.length === 0) continue;
    const key = `${row.season}:${row.episode}`;
    const existing = map.get(key) ?? [];
    map.set(key, [...existing, ...toSubtitleSelectionInputs(candidates)]);
  }
  return map;
}

export function evaluateSubtitleQuotaGuard(
  selectedCount: number,
  quota: SubtitleQuotaInfo | null | undefined,
): SubtitleQuotaGuardState {
  const safeSelected = Math.max(0, Math.floor(Number.isFinite(selectedCount) ? selectedCount : 0));
  const remaining =
    typeof quota?.remaining === 'number' && Number.isFinite(quota.remaining)
      ? Math.max(0, Math.floor(quota.remaining))
      : null;
  const resetTimeUtc = quota?.resetTimeUtc ?? null;

  if (remaining === null) {
    return {
      selectedCount: safeSelected,
      remaining: null,
      resetTimeUtc,
      exceedsQuota: false,
      isLow: false,
      severity: 'unknown',
      summaryText:
        safeSelected > 0
          ? `${safeSelected} subtitle${safeSelected === 1 ? '' : 's'} selected · OpenSubtitles daily quota will update after download.`
          : 'OpenSubtitles daily quota will update after download.',
    };
  }

  const exceedsQuota = safeSelected > remaining;
  const remainingAfter = remaining - safeSelected;
  const isLow = !exceedsQuota && (remaining === 0 || remainingAfter <= 3);

  let summaryText: string;
  if (exceedsQuota) {
    summaryText = `Selected ${safeSelected} subtitle${safeSelected === 1 ? '' : 's'}, exceeding remaining daily quota (${remaining} left). Reduce selection or upgrade OpenSubtitles account.`;
  } else if (remaining === 0) {
    summaryText = 'Daily OpenSubtitles download quota is exhausted (0 remaining).';
  } else if (safeSelected > 0) {
    summaryText = `${safeSelected} selected · ${remaining} daily download${remaining === 1 ? '' : 's'} remaining (${remainingAfter} left after).`;
  } else {
    summaryText = `${remaining} daily OpenSubtitles download${remaining === 1 ? '' : 's'} remaining.`;
  }

  return {
    selectedCount: safeSelected,
    remaining,
    resetTimeUtc,
    exceedsQuota,
    isLow,
    severity: exceedsQuota || remaining === 0 ? 'danger' : isLow ? 'warning' : 'ok',
    summaryText,
  };
}

export function formatSubtitleWarningsSummary(
  warnings: readonly SubtitleWarningDTO[] | null | undefined,
): string | null {
  if (!warnings || warnings.length === 0) return null;
  if (warnings.length === 1) {
    const w = warnings[0];
    return `Subtitle (${formatSubtitleLanguageCode(w.language)}) failed: ${w.message}`;
  }
  const first = warnings[0];
  return `${warnings.length} subtitles failed to stage (${formatSubtitleLanguageCode(first.language)}: ${first.message}). You can retry via Find Subtitles.`;
}
