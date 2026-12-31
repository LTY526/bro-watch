import type {
  DigestScheduleConfig,
  EmailProviderId,
  LibraryRootSetting,
  OpenListDownloadMode,
  TestEmailPayload,
  TestOpenListPayload,
  TestOpenSubtitlesPayload,
  UpdateSettingsPayload,
} from './models';

export const MAX_ADMIN_EMAIL_RECIPIENTS = 50;
export const MAX_SUBTITLE_PREFERRED_LANGUAGES = 20;
export const MIN_DOWNLOADER_CONCURRENCY = 1;
export const MAX_DOWNLOADER_CONCURRENCY = 16;
export const DEFAULT_SUBTITLE_PREFERRED_LANGUAGES: readonly string[] = ['en', 'zh-cn', 'zh-tw'];
export const SUBTITLE_LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;
export const DAILY_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_ADMIN_DIGEST: DigestScheduleConfig = {
  mode: 'debounce',
  debounceMinutes: 10,
  maxWaitMinutes: 60,
  intervalHours: 4,
  dailyTime: '09:00',
};

export const DEFAULT_USER_DIGEST: DigestScheduleConfig = {
  mode: 'debounce',
  debounceMinutes: 5,
  maxWaitMinutes: 30,
  intervalHours: 4,
  dailyTime: '09:00',
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

export function clampDownloaderConcurrency(raw: number | string, fallback: number): number {
  const safeFallback = Number.isFinite(fallback)
    ? Math.max(
        MIN_DOWNLOADER_CONCURRENCY,
        Math.min(MAX_DOWNLOADER_CONCURRENCY, Math.trunc(fallback)),
      )
    : MIN_DOWNLOADER_CONCURRENCY;
  const parsed =
    typeof raw === 'number'
      ? raw
      : raw.trim().length > 0
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return safeFallback;
  }
  return Math.max(
    MIN_DOWNLOADER_CONCURRENCY,
    Math.min(MAX_DOWNLOADER_CONCURRENCY, Math.trunc(parsed)),
  );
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

export interface NotificationsSettingsDraft {
  emailEnabled: boolean;
  emailProvider: EmailProviderId;
  emailFromAddress: string;
  emailFromName: string;
  resendApiKeyInput: string;
  clearResendApiKey: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPassInput: string;
  clearSmtpPassword: boolean;
  adminEmailRecipients: readonly string[];
  adminDigest: DigestScheduleConfig;
  userDigest: DigestScheduleConfig;
  suppressEmailIfReadInApp: boolean;
  notifyAdminOnDownloadFailed: boolean;
}

export interface TestEmailDraft {
  to: string;
  emailProvider: EmailProviderId;
  emailFromAddress: string;
  emailFromName: string;
  resendApiKeyInput: string;
  clearResendApiKey: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPassInput: string;
  clearSmtpPassword: boolean;
}

export function isValidEmailAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 254) return false;
  if (/[\r\n\s]/.test(trimmed)) return false;
  if (!EMAIL_PATTERN.test(trimmed)) return false;
  const parts = trimmed.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return true;
}

export function isValidDailyTime(raw: string): boolean {
  return DAILY_TIME_PATTERN.test(raw.trim());
}

export function normalizeAdminEmailRecipients(recipients: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawEmail of recipients) {
    const cleaned = rawEmail.trim().toLowerCase();
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

export function parseAdminEmailRecipientsInput(rawInput: string): {
  valid: string[];
  invalid: string[];
} {
  const tokens = rawInput
    .split(/[\n,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!isValidEmailAddress(token)) {
      invalid.push(token);
      continue;
    }
    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    valid.push(lower);
  }
  return { valid, invalid };
}

export function validateDigestSchedule(config: DigestScheduleConfig, label: string): string | null {
  if (config.mode !== 'debounce' && config.mode !== 'interval' && config.mode !== 'daily') {
    return `${label}: select a valid digest mode.`;
  }
  if (
    !Number.isInteger(config.debounceMinutes) ||
    config.debounceMinutes < 0 ||
    config.debounceMinutes > 1440
  ) {
    return `${label}: quiet window must be a whole number between 0 and 1440 minutes.`;
  }
  if (
    !Number.isInteger(config.maxWaitMinutes) ||
    config.maxWaitMinutes < 0 ||
    config.maxWaitMinutes > 1440
  ) {
    return `${label}: max wait must be a whole number between 0 and 1440 minutes.`;
  }
  if (config.maxWaitMinutes < config.debounceMinutes) {
    return `${label}: max wait (${config.maxWaitMinutes}m) must be greater than or equal to the quiet window (${config.debounceMinutes}m).`;
  }
  if (
    !Number.isInteger(config.intervalHours) ||
    config.intervalHours < 1 ||
    config.intervalHours > 24
  ) {
    return `${label}: interval must be a whole number between 1 and 24 hours.`;
  }
  if (!isValidDailyTime(config.dailyTime)) {
    return `${label}: daily send time must use 24-hour HH:MM format (for example 09:00 or 21:30).`;
  }
  return null;
}

export function validateNotificationsSettingsDraft(
  draft: NotificationsSettingsDraft,
): string | null {
  const trimmedFromAddress = draft.emailFromAddress.trim();
  if (draft.emailEnabled && trimmedFromAddress.length === 0) {
    return 'From Address is required when outbound email delivery is enabled.';
  }
  if (trimmedFromAddress.length > 0 && !isValidEmailAddress(trimmedFromAddress)) {
    return 'From Address must be a valid email address (for example noreply@yourdomain.com).';
  }

  const trimmedFromName = draft.emailFromName.trim();
  if (trimmedFromName.length > 120 || /[\r\n]/.test(trimmedFromName)) {
    return 'From Name must be at most 120 characters without line breaks.';
  }

  if (draft.resendApiKeyInput.length > 512) {
    return 'Resend API key must be at most 512 characters.';
  }

  const trimmedHost = draft.smtpHost.trim();
  if (trimmedHost.length > 255 || /[\r\n\s]/.test(trimmedHost)) {
    return 'SMTP Host must be a valid hostname without spaces.';
  }

  if (!Number.isInteger(draft.smtpPort) || draft.smtpPort < 1 || draft.smtpPort > 65535) {
    return 'SMTP Port must be a whole number between 1 and 65535.';
  }

  const trimmedUser = draft.smtpUser.trim();
  if (trimmedUser.length > 255 || /[\r\n]/.test(trimmedUser)) {
    return 'SMTP Username must be at most 255 characters without line breaks.';
  }

  if (draft.smtpPassInput.length > 512) {
    return 'SMTP Password must be at most 512 characters.';
  }

  const normalizedRecipients = normalizeAdminEmailRecipients(draft.adminEmailRecipients);
  if (normalizedRecipients.length > MAX_ADMIN_EMAIL_RECIPIENTS) {
    return `At most ${MAX_ADMIN_EMAIL_RECIPIENTS} static admin email recipients are allowed.`;
  }
  const invalidRecipient = normalizedRecipients.find((email) => !isValidEmailAddress(email));
  if (invalidRecipient) {
    return `Invalid static admin recipient email address: "${invalidRecipient}".`;
  }

  const adminDigestError = validateDigestSchedule(draft.adminDigest, 'Admin digest schedule');
  if (adminDigestError) return adminDigestError;

  const userDigestError = validateDigestSchedule(draft.userDigest, 'User digest schedule');
  if (userDigestError) return userDigestError;

  return null;
}

export function buildNotificationsSettingsUpdatePayload(
  draft: NotificationsSettingsDraft,
): UpdateSettingsPayload {
  const trimmedFromAddress = draft.emailFromAddress.trim();
  const trimmedFromName = draft.emailFromName.trim();
  const trimmedHost = draft.smtpHost.trim();
  const trimmedUser = draft.smtpUser.trim();

  const payload: UpdateSettingsPayload = {
    emailEnabled: Boolean(draft.emailEnabled),
    emailProvider: draft.emailProvider,
    emailFromAddress: trimmedFromAddress.length > 0 ? trimmedFromAddress : null,
    emailFromName: trimmedFromName.length > 0 ? trimmedFromName : 'bro-watch',
    smtpHost: trimmedHost.length > 0 ? trimmedHost : null,
    smtpPort: Math.trunc(draft.smtpPort),
    smtpSecure: Boolean(draft.smtpSecure),
    smtpUser: trimmedUser.length > 0 ? trimmedUser : null,
    adminEmailRecipients: normalizeAdminEmailRecipients(draft.adminEmailRecipients),
    adminDigest: {
      mode: draft.adminDigest.mode,
      debounceMinutes: Math.trunc(draft.adminDigest.debounceMinutes),
      maxWaitMinutes: Math.trunc(draft.adminDigest.maxWaitMinutes),
      intervalHours: Math.trunc(draft.adminDigest.intervalHours),
      dailyTime: draft.adminDigest.dailyTime.trim(),
    },
    userDigest: {
      mode: draft.userDigest.mode,
      debounceMinutes: Math.trunc(draft.userDigest.debounceMinutes),
      maxWaitMinutes: Math.trunc(draft.userDigest.maxWaitMinutes),
      intervalHours: Math.trunc(draft.userDigest.intervalHours),
      dailyTime: draft.userDigest.dailyTime.trim(),
    },
    suppressEmailIfReadInApp: Boolean(draft.suppressEmailIfReadInApp),
    notifyAdminOnDownloadFailed: Boolean(draft.notifyAdminOnDownloadFailed),
  };

  const trimmedResendKey = draft.resendApiKeyInput.trim();
  if (draft.clearResendApiKey) {
    payload.clearResendApiKey = true;
  } else if (trimmedResendKey.length > 0) {
    payload.resendApiKey = trimmedResendKey;
  }

  const trimmedSmtpPass = draft.smtpPassInput.trim();
  if (draft.clearSmtpPassword) {
    payload.clearSmtpPassword = true;
  } else if (trimmedSmtpPass.length > 0) {
    payload.smtpPass = trimmedSmtpPass;
  }

  return payload;
}

export function validateTestEmailDraft(draft: TestEmailDraft): string | null {
  const trimmedTo = draft.to.trim();
  if (!isValidEmailAddress(trimmedTo)) {
    return 'Enter a valid recipient email address for the test email.';
  }

  const trimmedFromAddress = draft.emailFromAddress.trim();
  if (trimmedFromAddress.length === 0 || !isValidEmailAddress(trimmedFromAddress)) {
    return 'Enter a valid From Address before sending a test email.';
  }

  const trimmedFromName = draft.emailFromName.trim();
  if (trimmedFromName.length > 120 || /[\r\n]/.test(trimmedFromName)) {
    return 'From Name must be at most 120 characters without line breaks.';
  }

  if (draft.emailProvider === 'smtp') {
    const trimmedHost = draft.smtpHost.trim();
    if (trimmedHost.length === 0) {
      return 'Enter an SMTP Host before sending a test email via SMTP.';
    }
    if (trimmedHost.length > 255 || /[\r\n\s]/.test(trimmedHost)) {
      return 'SMTP Host must be a valid hostname without spaces.';
    }
    if (!Number.isInteger(draft.smtpPort) || draft.smtpPort < 1 || draft.smtpPort > 65535) {
      return 'SMTP Port must be a whole number between 1 and 65535.';
    }
    const trimmedUser = draft.smtpUser.trim();
    if (trimmedUser.length > 255 || /[\r\n]/.test(trimmedUser)) {
      return 'SMTP Username must be at most 255 characters without line breaks.';
    }
  }

  return null;
}

export function buildTestEmailPayload(draft: TestEmailDraft): TestEmailPayload {
  const trimmedFromAddress = draft.emailFromAddress.trim();
  const trimmedFromName = draft.emailFromName.trim();

  const payload: TestEmailPayload = {
    to: draft.to.trim(),
    emailProvider: draft.emailProvider,
    emailFromAddress: trimmedFromAddress.length > 0 ? trimmedFromAddress : null,
    emailFromName: trimmedFromName.length > 0 ? trimmedFromName : 'bro-watch',
  };

  if (draft.emailProvider === 'resend') {
    const trimmedKey = draft.resendApiKeyInput.trim();
    if (draft.clearResendApiKey) {
      payload.clearResendApiKey = true;
    } else if (trimmedKey.length > 0) {
      payload.resendApiKey = trimmedKey;
    }
  } else {
    const trimmedHost = draft.smtpHost.trim();
    const trimmedUser = draft.smtpUser.trim();
    const trimmedPass = draft.smtpPassInput.trim();
    payload.smtpHost = trimmedHost.length > 0 ? trimmedHost : null;
    payload.smtpPort = Math.trunc(draft.smtpPort);
    payload.smtpSecure = Boolean(draft.smtpSecure);
    payload.smtpUser = trimmedUser.length > 0 ? trimmedUser : null;
    if (draft.clearSmtpPassword) {
      payload.clearSmtpPassword = true;
    } else if (trimmedPass.length > 0) {
      payload.smtpPass = trimmedPass;
    }
  }

  return payload;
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
  const base =
    labelOrPath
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

export type LibraryRootFolderTarget = { kind: 'add' } | { kind: 'row'; index: number };

export function deriveLibraryRootLabelFromPath(containerPath: string): string {
  const segment = containerPath.split('/').filter(Boolean).at(-1) ?? 'Media';
  return segment.charAt(0).toUpperCase() + segment.slice(1);
}

export function applyPickedLibraryRootPath(
  roots: readonly LibraryRootDraft[],
  target: LibraryRootFolderTarget,
  pickedPath: string,
): LibraryRootDraft[] {
  const trimmedPath = pickedPath.trim();
  if (!trimmedPath) {
    return [...roots];
  }

  if (target.kind === 'add') {
    const label = deriveLibraryRootLabelFromPath(trimmedPath);
    const id = slugifyRootId(
      label,
      roots.map((r) => r.id.trim()).filter((idValue) => idValue.length > 0),
    );
    return [
      ...roots,
      {
        id,
        label,
        containerPath: trimmedPath,
        jellyfinPath: '',
      },
    ];
  }

  if (target.index < 0 || target.index >= roots.length) {
    return [...roots];
  }

  return roots.map((row, i) => {
    if (i !== target.index) return row;
    const labelWasBlank = row.label.trim().length === 0;
    const nextLabel = labelWasBlank ? deriveLibraryRootLabelFromPath(trimmedPath) : row.label;
    const otherIds = roots
      .filter((_, otherIndex) => otherIndex !== target.index)
      .map((other) => other.id.trim())
      .filter((idValue) => idValue.length > 0);
    const trimmedId = row.id.trim();
    const idIsAutoPlaceholder =
      labelWasBlank &&
      row.containerPath.trim().length === 0 &&
      /^library(?:-\d+)?$/.test(trimmedId);
    const nextId =
      trimmedId.length === 0 || idIsAutoPlaceholder ? slugifyRootId(nextLabel, otherIds) : row.id;

    return {
      ...row,
      id: nextId,
      label: nextLabel,
      containerPath: trimmedPath,
    };
  });
}

export interface OpenSubtitlesDraft {
  apiKeyInput: string;
  clearApiKey: boolean;
  username: string;
  passwordInput: string;
  clearPassword: boolean;
  preferredLanguages: readonly string[];
}

export type TestOpenSubtitlesDraft = Omit<OpenSubtitlesDraft, 'preferredLanguages'>;

export function isValidSubtitleLanguageCode(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length < 2 || cleaned.length > 12) return false;
  return SUBTITLE_LANGUAGE_PATTERN.test(cleaned);
}

export function normalizeSubtitlePreferredLanguages(languages: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of languages) {
    const cleaned = raw.trim().toLowerCase();
    if (!SUBTITLE_LANGUAGE_PATTERN.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
  }
  return normalized;
}

export function parseSubtitleLanguagesInput(rawInput: string): {
  valid: string[];
  invalid: string[];
} {
  const tokens = rawInput
    .split(/[\n,;\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!isValidSubtitleLanguageCode(token)) {
      invalid.push(token);
      continue;
    }
    if (seen.has(token)) continue;
    seen.add(token);
    valid.push(token);
  }
  return { valid, invalid };
}

export function validateOpenSubtitlesDraft(draft: OpenSubtitlesDraft): string | null {
  if (draft.apiKeyInput.length > 512) {
    return 'OpenSubtitles API key must be at most 512 characters.';
  }

  const trimmedUsername = draft.username.trim();
  if (trimmedUsername.length > 255 || /[\r\n]/.test(trimmedUsername)) {
    return 'OpenSubtitles username must be at most 255 characters without line breaks.';
  }

  if (draft.passwordInput.length > 512) {
    return 'OpenSubtitles password must be at most 512 characters.';
  }

  const trimmedLangs = draft.preferredLanguages
    .map((lang) => lang.trim().toLowerCase())
    .filter((lang) => lang.length > 0);

  const invalidLang = trimmedLangs.find((lang) => !isValidSubtitleLanguageCode(lang));
  if (invalidLang) {
    return `Invalid subtitle language code "${invalidLang}". Use ISO codes such as en, zh-cn, zh-tw, es, or ja.`;
  }

  const uniqueLangs = normalizeSubtitlePreferredLanguages(trimmedLangs);
  if (uniqueLangs.length > MAX_SUBTITLE_PREFERRED_LANGUAGES) {
    return `At most ${MAX_SUBTITLE_PREFERRED_LANGUAGES} preferred subtitle languages are allowed.`;
  }

  return null;
}

export function buildOpenSubtitlesUpdatePayload(draft: OpenSubtitlesDraft): UpdateSettingsPayload {
  const trimmedUsername = draft.username.trim();
  const payload: UpdateSettingsPayload = {
    opensubtitlesUsername: trimmedUsername.length > 0 ? trimmedUsername : null,
    subtitlePreferredLanguages: normalizeSubtitlePreferredLanguages(draft.preferredLanguages),
  };

  const trimmedApiKey = draft.apiKeyInput.trim();
  if (draft.clearApiKey) {
    payload.clearOpensubtitlesApiKey = true;
  } else if (trimmedApiKey.length > 0) {
    payload.opensubtitlesApiKey = trimmedApiKey;
  }

  const trimmedPassword = draft.passwordInput.trim();
  if (draft.clearPassword) {
    payload.clearOpensubtitlesPassword = true;
  } else if (trimmedPassword.length > 0) {
    payload.opensubtitlesPassword = trimmedPassword;
  }

  return payload;
}

export function buildTestOpenSubtitlesPayload(
  draft: TestOpenSubtitlesDraft,
): TestOpenSubtitlesPayload {
  const trimmedUsername = draft.username.trim();
  const payload: TestOpenSubtitlesPayload = {
    opensubtitlesUsername: trimmedUsername.length > 0 ? trimmedUsername : null,
  };

  const trimmedApiKey = draft.apiKeyInput.trim();
  if (draft.clearApiKey) {
    payload.clearOpensubtitlesApiKey = true;
  } else if (trimmedApiKey.length > 0) {
    payload.opensubtitlesApiKey = trimmedApiKey;
  }

  const trimmedPassword = draft.passwordInput.trim();
  if (draft.clearPassword) {
    payload.clearOpensubtitlesPassword = true;
  } else if (trimmedPassword.length > 0) {
    payload.opensubtitlesPassword = trimmedPassword;
  }

  return payload;
}

export interface OpenListDraft {
  openlistEnabled: boolean;
  openlistUrl: string;
  tokenInput: string;
  clearToken: boolean;
  openlistDownloadMode: OpenListDownloadMode;
}

export type TestOpenListDraft = Pick<OpenListDraft, 'openlistUrl' | 'tokenInput' | 'clearToken'>;

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function normalizeOpenListBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return null;
  return trimmed;
}

export function validateOpenListDraft(draft: OpenListDraft): string | null {
  const trimmedUrl = draft.openlistUrl.trim();
  if (draft.openlistEnabled && trimmedUrl.length === 0) {
    return 'OpenList Base URL is required when OpenList integration is enabled.';
  }
  if (trimmedUrl.length > 0 && !isValidHttpUrl(trimmedUrl)) {
    return 'OpenList Base URL must be a valid http:// or https:// address.';
  }

  if (!draft.clearToken && draft.tokenInput.length > 512) {
    return 'OpenList Admin Token must be at most 512 characters.';
  }

  if (draft.openlistDownloadMode !== 'proxy' && draft.openlistDownloadMode !== 'direct') {
    return 'Select a valid OpenList download mode (proxy or direct).';
  }

  return null;
}

export function validateTestOpenListDraft(draft: TestOpenListDraft): string | null {
  const trimmedUrl = draft.openlistUrl.trim();
  if (trimmedUrl.length === 0) {
    return 'Enter an OpenList Base URL before testing the connection.';
  }
  if (!isValidHttpUrl(trimmedUrl)) {
    return 'OpenList Base URL must be a valid http:// or https:// address.';
  }
  if (!draft.clearToken && draft.tokenInput.length > 512) {
    return 'OpenList Admin Token must be at most 512 characters.';
  }
  return null;
}

export function buildOpenListUpdatePayload(draft: OpenListDraft): UpdateSettingsPayload {
  const payload: UpdateSettingsPayload = {
    openlistEnabled: Boolean(draft.openlistEnabled),
    openlistUrl: normalizeOpenListBaseUrl(draft.openlistUrl),
    openlistDownloadMode: draft.openlistDownloadMode === 'direct' ? 'direct' : 'proxy',
  };

  const trimmedToken = draft.tokenInput.trim();
  if (draft.clearToken) {
    payload.clearOpenlistToken = true;
  } else if (trimmedToken.length > 0) {
    payload.openlistToken = trimmedToken;
  }

  return payload;
}

export function buildTestOpenListPayload(draft: TestOpenListDraft): TestOpenListPayload {
  const payload: TestOpenListPayload = {
    openlistUrl: normalizeOpenListBaseUrl(draft.openlistUrl),
  };

  const trimmedToken = draft.tokenInput.trim();
  if (draft.clearToken) {
    payload.clearOpenlistToken = true;
  } else if (trimmedToken.length > 0) {
    payload.openlistToken = trimmedToken;
  }

  return payload;
}
