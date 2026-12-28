import type { Database } from 'bun:sqlite';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { AppConfig } from '../config';
import { withImmediateTx, type SettingRow } from '../db';
import { maskManifestHost } from '../security/redact';
import {
  FilesystemError,
  canonicalizePathPreservingMissingSuffix,
  isWithinRoot,
  validateLibraryRootPath,
} from '../services/filesystem';
import {
  PROVIDER_SECRETS_KEY_PREFIX,
  providerConfigSettingKey,
  providerSecretsSettingKey,
  readStoredProviderConfigRecord,
  readStoredProviderSecrets,
} from '../services/providers/registry';
import {
  SUBTITLE_LANGUAGE_PATTERN,
  normalizeSubtitlePreferredLanguages,
} from '../services/subtitles/naming';
import { DAILY_TIME_PATTERN, isValidIanaTimeZone } from '../services/timezone';

export type EmailProviderId = 'resend' | 'smtp';
export type DigestMode = 'debounce' | 'interval' | 'daily';
export type OpenListDownloadMode = 'proxy' | 'direct';

export interface DigestScheduleConfig {
  mode: DigestMode;
  debounceMinutes: number;
  maxWaitMinutes: number;
  intervalHours: number;
  dailyTime: string;
}

export interface LibraryRootSetting {
  id: string;
  label: string;
  containerPath: string;
  jellyfinPath?: string;
}

export interface RawSettings {
  aiostreamsManifestUrl: string | null;
  jellyfinEnabled: boolean;
  jellyfinUrl: string | null;
  jellyfinApiKey: string | null;
  jellyfinNamingEnabled: boolean;
  jellyfinExcludedLibraryIds: string[];
  jellyfinExcludedTags: string[];
  libraryRoots: LibraryRootSetting[];
  maxConcurrentDownloads: number;
  downloadSplit: number;
  downloadSpeedLimit: string;
  downloadPerFileSpeedLimit: string;
  cachedOnlyDefault: boolean;
  creditsEnabled: boolean;
  defaultDailyCredits: number;
  serverTimezone: string;
  emailEnabled: boolean;
  emailProvider: EmailProviderId;
  emailFromAddress: string | null;
  emailFromName: string;
  resendApiKey: string | null;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  smtpPass: string | null;
  adminEmailRecipients: string[];
  adminDigest: DigestScheduleConfig;
  userDigest: DigestScheduleConfig;
  suppressEmailIfReadInApp: boolean;
  notifyAdminOnDownloadFailed: boolean;
  opensubtitlesApiKey: string | null;
  opensubtitlesUsername: string | null;
  opensubtitlesPassword: string | null;
  subtitlePreferredLanguages: string[];
  openlistEnabled: boolean;
  openlistUrl: string | null;
  openlistToken: string | null;
  openlistDownloadMode: OpenListDownloadMode;
}

export interface PublicSettings {
  hasAIOStreamsUrl: boolean;
  aiostreamsHostHint: string | null;
  jellyfinEnabled: boolean;
  jellyfinUrl: string | null;
  hasJellyfinApiKey: boolean;
  jellyfinNamingEnabled: boolean;
  jellyfinExcludedLibraryIds: string[];
  jellyfinExcludedTags: string[];
  libraryRoots: LibraryRootSetting[];
  maxConcurrentDownloads: number;
  downloadSplit: number;
  downloadSpeedLimit: string;
  downloadPerFileSpeedLimit: string;
  cachedOnlyDefault: boolean;
  creditsEnabled: boolean;
  defaultDailyCredits: number;
  serverTimezone: string;
  emailEnabled: boolean;
  emailProvider: EmailProviderId;
  emailFromAddress: string | null;
  emailFromName: string;
  hasResendApiKey: boolean;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  hasSmtpPassword: boolean;
  adminEmailRecipients: string[];
  adminDigest: DigestScheduleConfig;
  userDigest: DigestScheduleConfig;
  suppressEmailIfReadInApp: boolean;
  notifyAdminOnDownloadFailed: boolean;
  hasOpensubtitlesApiKey: boolean;
  opensubtitlesUsername: string | null;
  hasOpensubtitlesPassword: boolean;
  subtitlePreferredLanguages: string[];
  openlistEnabled: boolean;
  openlistUrl: string | null;
  hasOpenlistToken: boolean;
  openlistDownloadMode: OpenListDownloadMode;
}

export interface DigestSettingsChangeSet {
  admin: boolean;
  user: boolean;
  timezone: boolean;
}

export interface SettingsRouterDeps {
  db: Database;
  config?: AppConfig;
  denylistedSystemRoots?: readonly string[];
  onJellyfinSettingsChanged?: () => void;
  onDownloaderSettingsChanged?: () => void | Promise<void>;
  onCreditsConfigChanged?: (enabled: boolean) => void;
  onEmailConfigChanged?: (enabled: boolean) => void;
  onDigestSettingsChanged?: (changed: DigestSettingsChangeSet) => void;
  onOpensubtitlesSettingsChanged?: () => void;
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

const DEFAULT_RAW_SETTINGS: RawSettings = {
  aiostreamsManifestUrl: null,
  jellyfinEnabled: false,
  jellyfinUrl: null,
  jellyfinApiKey: null,
  jellyfinNamingEnabled: true,
  jellyfinExcludedLibraryIds: [],
  jellyfinExcludedTags: [],
  libraryRoots: [],
  maxConcurrentDownloads: 3,
  downloadSplit: 16,
  downloadSpeedLimit: '0',
  downloadPerFileSpeedLimit: '0',
  cachedOnlyDefault: true,
  creditsEnabled: true,
  defaultDailyCredits: 5,
  serverTimezone: 'UTC',
  emailEnabled: false,
  emailProvider: 'resend',
  emailFromAddress: null,
  emailFromName: 'bro-watch',
  resendApiKey: null,
  smtpHost: null,
  smtpPort: 587,
  smtpSecure: false,
  smtpUser: null,
  smtpPass: null,
  adminEmailRecipients: [],
  adminDigest: { ...DEFAULT_ADMIN_DIGEST },
  userDigest: { ...DEFAULT_USER_DIGEST },
  suppressEmailIfReadInApp: true,
  notifyAdminOnDownloadFailed: false,
  opensubtitlesApiKey: null,
  opensubtitlesUsername: null,
  opensubtitlesPassword: null,
  subtitlePreferredLanguages: ['en', 'zh-cn', 'zh-tw'],
  openlistEnabled: false,
  openlistUrl: null,
  openlistToken: null,
  openlistDownloadMode: 'proxy',
};

const emailAddressSchema = z
  .string()
  .trim()
  .min(3, 'Must be a valid email address')
  .max(254, 'Email address is too long')
  .email('Must be a valid email address')
  .refine((value) => !/[\r\n]/.test(value), 'Invalid email address');

const digestSchedulePatchSchema = z
  .object({
    mode: z.enum(['debounce', 'interval', 'daily']).optional(),
    debounceMinutes: z.number().int().min(0).max(1440).optional(),
    maxWaitMinutes: z.number().int().min(0).max(1440).optional(),
    intervalHours: z.number().int().min(1).max(24).optional(),
    dailyTime: z
      .string()
      .trim()
      .regex(DAILY_TIME_PATTERN, 'dailyTime must be in HH:MM 24-hour format')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.debounceMinutes !== undefined &&
      data.maxWaitMinutes !== undefined &&
      data.maxWaitMinutes < data.debounceMinutes
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'maxWaitMinutes must be greater than or equal to debounceMinutes',
      });
    }
  });

const httpUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must be a valid http:// or https:// address' },
  );

const libraryRootSchema = z.object({
  id: z.string().trim().min(1, 'Library root id is required').max(64),
  label: z.string().trim().min(1, 'Library root label is required').max(120),
  containerPath: z.string().trim().min(1, 'Library root containerPath is required').max(512),
  jellyfinPath: z
    .string()
    .trim()
    .max(512)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

const putSettingsSchema = z
  .object({
    aiostreamsManifestUrl: z.union([z.literal(''), httpUrlSchema]).optional(),
    clearAIOStreamsUrl: z.boolean().optional(),
    jellyfinEnabled: z.boolean().optional(),
    jellyfinUrl: z
      .union([z.literal(''), httpUrlSchema])
      .nullable()
      .optional(),
    jellyfinApiKey: z.string().max(512).optional(),
    clearJellyfinApiKey: z.boolean().optional(),
    jellyfinNamingEnabled: z.boolean().optional(),
    jellyfinExcludedLibraryIds: z
      .array(z.string().trim().min(1, 'Excluded library ID cannot be empty').max(128))
      .max(200)
      .transform((ids) => normalizeExcludedLibraryIds(ids))
      .optional(),
    jellyfinExcludedTags: z
      .array(z.string().trim().min(1, 'Excluded tag cannot be empty').max(128))
      .max(200)
      .transform((tags) => normalizeExcludedTags(tags))
      .optional(),
    libraryRoots: z
      .array(libraryRootSchema)
      .max(64)
      .refine(
        (roots) => {
          const ids = new Set(roots.map((r) => r.id));
          return ids.size === roots.length;
        },
        { message: 'Library root ids must be unique' },
      )
      .optional(),
    maxConcurrentDownloads: z.number().int().min(1).max(16).optional(),
    downloadSplit: z.number().int().min(1).max(16).optional(),
    downloadSpeedLimit: z
      .string()
      .trim()
      .regex(/^(0|[1-9]\d*[KMG]?)$/i, 'downloadSpeedLimit must be "0" or a rate such as "10M" or "500K"')
      .optional(),
    downloadPerFileSpeedLimit: z
      .string()
      .trim()
      .regex(
        /^(0|[1-9]\d*[KMG]?)$/i,
        'downloadPerFileSpeedLimit must be "0" or a rate such as "10M" or "500K"',
      )
      .optional(),
    cachedOnlyDefault: z.boolean().optional(),
    creditsEnabled: z.boolean().optional(),
    defaultDailyCredits: z.number().int().min(0).max(1000).optional(),
    serverTimezone: z
      .string()
      .trim()
      .min(1, 'serverTimezone must be a valid IANA timezone')
      .max(100, 'serverTimezone must be at most 100 characters')
      .refine((tz) => isValidIanaTimeZone(tz), {
        message: 'serverTimezone must be a valid IANA timezone',
      })
      .optional(),
    emailEnabled: z.boolean().optional(),
    emailProvider: z.enum(['resend', 'smtp']).optional(),
    emailFromAddress: z
      .union([z.literal(''), emailAddressSchema])
      .nullable()
      .optional(),
    emailFromName: z
      .string()
      .trim()
      .max(120, 'emailFromName must be at most 120 characters')
      .refine((value) => !/[\r\n]/.test(value), 'Invalid emailFromName')
      .optional(),
    resendApiKey: z.string().max(512).optional(),
    clearResendApiKey: z.boolean().optional(),
    smtpHost: z
      .union([
        z.literal(''),
        z
          .string()
          .trim()
          .min(1)
          .max(255)
          .refine((value) => !/[\r\n\s]/.test(value), 'Invalid smtpHost'),
      ])
      .nullable()
      .optional(),
    smtpPort: z.number().int().min(1).max(65535).optional(),
    smtpSecure: z.boolean().optional(),
    smtpUser: z
      .string()
      .trim()
      .max(255)
      .refine((value) => !/[\r\n]/.test(value), 'Invalid smtpUser')
      .nullable()
      .optional(),
    smtpPass: z.string().max(512).optional(),
    clearSmtpPassword: z.boolean().optional(),
    adminEmailRecipients: z
      .array(emailAddressSchema)
      .max(50, 'At most 50 admin email recipients are allowed')
      .transform((recipients) => normalizeAdminEmailRecipients(recipients))
      .optional(),
    adminDigest: digestSchedulePatchSchema.optional(),
    userDigest: digestSchedulePatchSchema.optional(),
    suppressEmailIfReadInApp: z.boolean().optional(),
    notifyAdminOnDownloadFailed: z.boolean().optional(),
    opensubtitlesApiKey: z.string().max(512).optional(),
    clearOpensubtitlesApiKey: z.boolean().optional(),
    opensubtitlesUsername: z
      .string()
      .trim()
      .max(255)
      .refine((value) => !/[\r\n]/.test(value), 'Invalid opensubtitlesUsername')
      .nullable()
      .optional(),
    opensubtitlesPassword: z.string().max(512).optional(),
    clearOpensubtitlesPassword: z.boolean().optional(),
    subtitlePreferredLanguages: z
      .array(
        z
          .string()
          .trim()
          .min(2, 'Subtitle language code is too short')
          .max(12, 'Subtitle language code is too long')
          .transform((value) => value.toLowerCase())
          .refine(
            (value) => SUBTITLE_LANGUAGE_PATTERN.test(value),
            'Invalid subtitle language code',
          ),
      )
      .max(20, 'At most 20 preferred subtitle languages are allowed')
      .transform((langs) => normalizeSubtitlePreferredLanguages(langs))
      .optional(),
    openlistEnabled: z.boolean().optional(),
    openlistUrl: z
      .union([z.literal(''), httpUrlSchema])
      .nullable()
      .optional(),
    openlistToken: z.string().max(512).optional(),
    clearOpenlistToken: z.boolean().optional(),
    openlistDownloadMode: z.enum(['proxy', 'direct']).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.clearAIOStreamsUrl &&
      typeof data.aiostreamsManifestUrl === 'string' &&
      data.aiostreamsManifestUrl.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set aiostreamsManifestUrl and clearAIOStreamsUrl at the same time',
      });
    }
    if (
      data.clearJellyfinApiKey &&
      typeof data.jellyfinApiKey === 'string' &&
      data.jellyfinApiKey.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set jellyfinApiKey and clearJellyfinApiKey at the same time',
      });
    }
    if (
      data.clearResendApiKey &&
      typeof data.resendApiKey === 'string' &&
      data.resendApiKey.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set resendApiKey and clearResendApiKey at the same time',
      });
    }
    if (
      data.clearSmtpPassword &&
      typeof data.smtpPass === 'string' &&
      data.smtpPass.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set smtpPass and clearSmtpPassword at the same time',
      });
    }
    if (
      data.clearOpensubtitlesApiKey &&
      typeof data.opensubtitlesApiKey === 'string' &&
      data.opensubtitlesApiKey.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set opensubtitlesApiKey and clearOpensubtitlesApiKey at the same time',
      });
    }
    if (
      data.clearOpensubtitlesPassword &&
      typeof data.opensubtitlesPassword === 'string' &&
      data.opensubtitlesPassword.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set opensubtitlesPassword and clearOpensubtitlesPassword at the same time',
      });
    }
    if (
      data.clearOpenlistToken &&
      typeof data.openlistToken === 'string' &&
      data.openlistToken.trim().length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot set openlistToken and clearOpenlistToken at the same time',
      });
    }
  });

export function normalizeOpenListUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function parseStoredDigestConfig(
  rawValue: unknown,
  fallback: DigestScheduleConfig,
): DigestScheduleConfig {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return { ...fallback };
  }
  const obj = rawValue as Record<string, unknown>;
  const mode: DigestMode =
    obj.mode === 'debounce' || obj.mode === 'interval' || obj.mode === 'daily'
      ? obj.mode
      : fallback.mode;
  const debounceMinutes =
    typeof obj.debounceMinutes === 'number' &&
    Number.isInteger(obj.debounceMinutes) &&
    obj.debounceMinutes >= 0 &&
    obj.debounceMinutes <= 1440
      ? obj.debounceMinutes
      : fallback.debounceMinutes;
  const rawMaxWait =
    typeof obj.maxWaitMinutes === 'number' &&
    Number.isInteger(obj.maxWaitMinutes) &&
    obj.maxWaitMinutes >= 0 &&
    obj.maxWaitMinutes <= 1440
      ? obj.maxWaitMinutes
      : fallback.maxWaitMinutes;
  const maxWaitMinutes = Math.max(debounceMinutes, rawMaxWait);
  const intervalHours =
    typeof obj.intervalHours === 'number' &&
    Number.isInteger(obj.intervalHours) &&
    obj.intervalHours >= 1 &&
    obj.intervalHours <= 24
      ? obj.intervalHours
      : fallback.intervalHours;
  const dailyTime =
    typeof obj.dailyTime === 'string' && DAILY_TIME_PATTERN.test(obj.dailyTime.trim())
      ? obj.dailyTime.trim()
      : fallback.dailyTime;

  return {
    mode,
    debounceMinutes,
    maxWaitMinutes,
    intervalHours,
    dailyTime,
  };
}

function digestConfigsEqual(a: DigestScheduleConfig, b: DigestScheduleConfig): boolean {
  return (
    a.mode === b.mode &&
    a.debounceMinutes === b.debounceMinutes &&
    a.maxWaitMinutes === b.maxWaitMinutes &&
    a.intervalHours === b.intervalHours &&
    a.dailyTime === b.dailyTime
  );
}

function readStoredMap(db: Database): Map<string, unknown> {
  const rows = db.query<SettingRow, []>('SELECT key, value_json, updated_at FROM settings').all();
  const map = new Map<string, unknown>();
  for (const row of rows) {
    try {
      map.set(row.key, JSON.parse(row.value_json));
    } catch {
      // Ignore corrupted JSON and fall back to default
    }
  }
  return map;
}

export function getRawSettings(db: Database): RawSettings {
  const stored = readStoredMap(db);

  const aiostreamsManifestUrl =
    typeof stored.get('aiostreamsManifestUrl') === 'string'
      ? (stored.get('aiostreamsManifestUrl') as string)
      : DEFAULT_RAW_SETTINGS.aiostreamsManifestUrl;

  const jellyfinEnabled =
    typeof stored.get('jellyfinEnabled') === 'boolean'
      ? (stored.get('jellyfinEnabled') as boolean)
      : DEFAULT_RAW_SETTINGS.jellyfinEnabled;

  const jellyfinUrl =
    typeof stored.get('jellyfinUrl') === 'string'
      ? (stored.get('jellyfinUrl') as string)
      : DEFAULT_RAW_SETTINGS.jellyfinUrl;

  const jellyfinApiKey =
    typeof stored.get('jellyfinApiKey') === 'string'
      ? (stored.get('jellyfinApiKey') as string)
      : DEFAULT_RAW_SETTINGS.jellyfinApiKey;

  const jellyfinNamingEnabled =
    typeof stored.get('jellyfinNamingEnabled') === 'boolean'
      ? (stored.get('jellyfinNamingEnabled') as boolean)
      : DEFAULT_RAW_SETTINGS.jellyfinNamingEnabled;

  const rawExcludedLibraryIds = stored.get('jellyfinExcludedLibraryIds');
  const jellyfinExcludedLibraryIds = Array.isArray(rawExcludedLibraryIds)
    ? normalizeExcludedLibraryIds(
        rawExcludedLibraryIds.filter((item): item is string => typeof item === 'string'),
      )
    : DEFAULT_RAW_SETTINGS.jellyfinExcludedLibraryIds;

  const rawExcludedTags = stored.get('jellyfinExcludedTags');
  const jellyfinExcludedTags = Array.isArray(rawExcludedTags)
    ? normalizeExcludedTags(
        rawExcludedTags.filter((item): item is string => typeof item === 'string'),
      )
    : DEFAULT_RAW_SETTINGS.jellyfinExcludedTags;

  const rawRoots = stored.get('libraryRoots');
  const parsedRoots = z.array(libraryRootSchema).safeParse(rawRoots);
  const libraryRoots = parsedRoots.success ? parsedRoots.data : DEFAULT_RAW_SETTINGS.libraryRoots;

  const maxConcurrentDownloads =
    typeof stored.get('maxConcurrentDownloads') === 'number'
      ? (stored.get('maxConcurrentDownloads') as number)
      : DEFAULT_RAW_SETTINGS.maxConcurrentDownloads;

  const downloadSplit =
    typeof stored.get('downloadSplit') === 'number'
      ? (stored.get('downloadSplit') as number)
      : DEFAULT_RAW_SETTINGS.downloadSplit;

  const downloadSpeedLimit =
    typeof stored.get('downloadSpeedLimit') === 'string'
      ? (stored.get('downloadSpeedLimit') as string)
      : DEFAULT_RAW_SETTINGS.downloadSpeedLimit;

  const downloadPerFileSpeedLimit =
    typeof stored.get('downloadPerFileSpeedLimit') === 'string'
      ? (stored.get('downloadPerFileSpeedLimit') as string)
      : DEFAULT_RAW_SETTINGS.downloadPerFileSpeedLimit;

  const cachedOnlyDefault =
    typeof stored.get('cachedOnlyDefault') === 'boolean'
      ? (stored.get('cachedOnlyDefault') as boolean)
      : DEFAULT_RAW_SETTINGS.cachedOnlyDefault;

  const creditsEnabled =
    typeof stored.get('creditsEnabled') === 'boolean'
      ? (stored.get('creditsEnabled') as boolean)
      : DEFAULT_RAW_SETTINGS.creditsEnabled;

  const storedDefaultDailyCredits = stored.get('defaultDailyCredits');
  const defaultDailyCredits =
    typeof storedDefaultDailyCredits === 'number' &&
    Number.isInteger(storedDefaultDailyCredits) &&
    storedDefaultDailyCredits >= 0 &&
    storedDefaultDailyCredits <= 1000
      ? storedDefaultDailyCredits
      : DEFAULT_RAW_SETTINGS.defaultDailyCredits;

  const storedServerTimezone = stored.get('serverTimezone');
  const serverTimezone =
    typeof storedServerTimezone === 'string' && isValidIanaTimeZone(storedServerTimezone)
      ? storedServerTimezone.trim()
      : DEFAULT_RAW_SETTINGS.serverTimezone;

  const emailEnabled =
    typeof stored.get('emailEnabled') === 'boolean'
      ? (stored.get('emailEnabled') as boolean)
      : DEFAULT_RAW_SETTINGS.emailEnabled;

  const storedEmailProvider = stored.get('emailProvider');
  const emailProvider: EmailProviderId =
    storedEmailProvider === 'resend' || storedEmailProvider === 'smtp'
      ? storedEmailProvider
      : DEFAULT_RAW_SETTINGS.emailProvider;

  const storedEmailFromAddress = stored.get('emailFromAddress');
  const emailFromAddress =
    typeof storedEmailFromAddress === 'string' && storedEmailFromAddress.trim().length > 0
      ? storedEmailFromAddress.trim()
      : DEFAULT_RAW_SETTINGS.emailFromAddress;

  const storedEmailFromName = stored.get('emailFromName');
  const emailFromName =
    typeof storedEmailFromName === 'string' && storedEmailFromName.trim().length > 0
      ? storedEmailFromName.trim()
      : DEFAULT_RAW_SETTINGS.emailFromName;

  const storedResendApiKey = stored.get('resendApiKey');
  const resendApiKey =
    typeof storedResendApiKey === 'string' && storedResendApiKey.trim().length > 0
      ? storedResendApiKey.trim()
      : DEFAULT_RAW_SETTINGS.resendApiKey;

  const storedSmtpHost = stored.get('smtpHost');
  const smtpHost =
    typeof storedSmtpHost === 'string' && storedSmtpHost.trim().length > 0
      ? storedSmtpHost.trim()
      : DEFAULT_RAW_SETTINGS.smtpHost;

  const storedSmtpPort = stored.get('smtpPort');
  const smtpPort =
    typeof storedSmtpPort === 'number' &&
    Number.isInteger(storedSmtpPort) &&
    storedSmtpPort >= 1 &&
    storedSmtpPort <= 65535
      ? storedSmtpPort
      : DEFAULT_RAW_SETTINGS.smtpPort;

  const smtpSecure =
    typeof stored.get('smtpSecure') === 'boolean'
      ? (stored.get('smtpSecure') as boolean)
      : DEFAULT_RAW_SETTINGS.smtpSecure;

  const storedSmtpUser = stored.get('smtpUser');
  const smtpUser =
    typeof storedSmtpUser === 'string' && storedSmtpUser.trim().length > 0
      ? storedSmtpUser.trim()
      : DEFAULT_RAW_SETTINGS.smtpUser;

  const storedSmtpPass = stored.get('smtpPass');
  const smtpPass =
    typeof storedSmtpPass === 'string' && storedSmtpPass.trim().length > 0
      ? storedSmtpPass.trim()
      : DEFAULT_RAW_SETTINGS.smtpPass;

  const rawAdminEmailRecipients = stored.get('adminEmailRecipients');
  const adminEmailRecipients = Array.isArray(rawAdminEmailRecipients)
    ? normalizeAdminEmailRecipients(
        rawAdminEmailRecipients.filter((item): item is string => typeof item === 'string'),
      )
    : DEFAULT_RAW_SETTINGS.adminEmailRecipients;

  const adminDigest = parseStoredDigestConfig(stored.get('adminDigest'), DEFAULT_ADMIN_DIGEST);
  const userDigest = parseStoredDigestConfig(stored.get('userDigest'), DEFAULT_USER_DIGEST);

  const suppressEmailIfReadInApp =
    typeof stored.get('suppressEmailIfReadInApp') === 'boolean'
      ? (stored.get('suppressEmailIfReadInApp') as boolean)
      : DEFAULT_RAW_SETTINGS.suppressEmailIfReadInApp;

  const notifyAdminOnDownloadFailed =
    typeof stored.get('notifyAdminOnDownloadFailed') === 'boolean'
      ? (stored.get('notifyAdminOnDownloadFailed') as boolean)
      : DEFAULT_RAW_SETTINGS.notifyAdminOnDownloadFailed;

  const storedOpensubtitlesApiKey = stored.get('opensubtitlesApiKey');
  const opensubtitlesApiKey =
    typeof storedOpensubtitlesApiKey === 'string' && storedOpensubtitlesApiKey.trim().length > 0
      ? storedOpensubtitlesApiKey.trim()
      : DEFAULT_RAW_SETTINGS.opensubtitlesApiKey;

  const storedOpensubtitlesUsername = stored.get('opensubtitlesUsername');
  const opensubtitlesUsername =
    typeof storedOpensubtitlesUsername === 'string' && storedOpensubtitlesUsername.trim().length > 0
      ? storedOpensubtitlesUsername.trim()
      : DEFAULT_RAW_SETTINGS.opensubtitlesUsername;

  const storedOpensubtitlesPassword = stored.get('opensubtitlesPassword');
  const opensubtitlesPassword =
    typeof storedOpensubtitlesPassword === 'string' && storedOpensubtitlesPassword.trim().length > 0
      ? storedOpensubtitlesPassword.trim()
      : DEFAULT_RAW_SETTINGS.opensubtitlesPassword;

  const rawSubtitlePreferredLanguages = stored.get('subtitlePreferredLanguages');
  const subtitlePreferredLanguages = Array.isArray(rawSubtitlePreferredLanguages)
    ? normalizeSubtitlePreferredLanguages(
        rawSubtitlePreferredLanguages.filter((item): item is string => typeof item === 'string'),
      )
    : [...DEFAULT_RAW_SETTINGS.subtitlePreferredLanguages];

  const openlistEnabled =
    typeof stored.get('openlistEnabled') === 'boolean'
      ? (stored.get('openlistEnabled') as boolean)
      : DEFAULT_RAW_SETTINGS.openlistEnabled;

  const storedOpenlistUrl = stored.get('openlistUrl');
  const openlistUrl =
    typeof storedOpenlistUrl === 'string'
      ? normalizeOpenListUrl(storedOpenlistUrl)
      : DEFAULT_RAW_SETTINGS.openlistUrl;

  const storedOpenlistToken = stored.get('openlistToken');
  const openlistToken =
    typeof storedOpenlistToken === 'string' && storedOpenlistToken.trim().length > 0
      ? storedOpenlistToken.trim()
      : DEFAULT_RAW_SETTINGS.openlistToken;

  const storedOpenlistDownloadMode = stored.get('openlistDownloadMode');
  const openlistDownloadMode: OpenListDownloadMode =
    storedOpenlistDownloadMode === 'proxy' || storedOpenlistDownloadMode === 'direct'
      ? storedOpenlistDownloadMode
      : DEFAULT_RAW_SETTINGS.openlistDownloadMode;

  return {
    aiostreamsManifestUrl,
    jellyfinEnabled,
    jellyfinUrl,
    jellyfinApiKey,
    jellyfinNamingEnabled,
    jellyfinExcludedLibraryIds,
    jellyfinExcludedTags,
    libraryRoots,
    maxConcurrentDownloads,
    downloadSplit,
    downloadSpeedLimit,
    downloadPerFileSpeedLimit,
    cachedOnlyDefault,
    creditsEnabled,
    defaultDailyCredits,
    serverTimezone,
    emailEnabled,
    emailProvider,
    emailFromAddress,
    emailFromName,
    resendApiKey,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpPass,
    adminEmailRecipients,
    adminDigest,
    userDigest,
    suppressEmailIfReadInApp,
    notifyAdminOnDownloadFailed,
    opensubtitlesApiKey,
    opensubtitlesUsername,
    opensubtitlesPassword,
    subtitlePreferredLanguages,
    openlistEnabled,
    openlistUrl,
    openlistToken,
    openlistDownloadMode,
  };
}

export function toPublicSettings(raw: RawSettings): PublicSettings {
  return {
    hasAIOStreamsUrl: Boolean(raw.aiostreamsManifestUrl),
    aiostreamsHostHint: maskManifestHost(raw.aiostreamsManifestUrl),
    jellyfinEnabled: raw.jellyfinEnabled,
    jellyfinUrl: raw.jellyfinUrl,
    hasJellyfinApiKey: Boolean(raw.jellyfinApiKey),
    jellyfinNamingEnabled: raw.jellyfinNamingEnabled,
    jellyfinExcludedLibraryIds: raw.jellyfinExcludedLibraryIds,
    jellyfinExcludedTags: raw.jellyfinExcludedTags,
    libraryRoots: raw.libraryRoots,
    maxConcurrentDownloads: raw.maxConcurrentDownloads,
    downloadSplit: raw.downloadSplit,
    downloadSpeedLimit: raw.downloadSpeedLimit,
    downloadPerFileSpeedLimit: raw.downloadPerFileSpeedLimit,
    cachedOnlyDefault: raw.cachedOnlyDefault,
    creditsEnabled: raw.creditsEnabled,
    defaultDailyCredits: raw.defaultDailyCredits,
    serverTimezone: raw.serverTimezone,
    emailEnabled: raw.emailEnabled,
    emailProvider: raw.emailProvider,
    emailFromAddress: raw.emailFromAddress,
    emailFromName: raw.emailFromName,
    hasResendApiKey: Boolean(raw.resendApiKey),
    smtpHost: raw.smtpHost,
    smtpPort: raw.smtpPort,
    smtpSecure: raw.smtpSecure,
    smtpUser: raw.smtpUser,
    hasSmtpPassword: Boolean(raw.smtpPass),
    adminEmailRecipients: raw.adminEmailRecipients,
    adminDigest: raw.adminDigest,
    userDigest: raw.userDigest,
    suppressEmailIfReadInApp: raw.suppressEmailIfReadInApp,
    notifyAdminOnDownloadFailed: raw.notifyAdminOnDownloadFailed,
    hasOpensubtitlesApiKey: Boolean(raw.opensubtitlesApiKey),
    opensubtitlesUsername: raw.opensubtitlesUsername,
    hasOpensubtitlesPassword: Boolean(raw.opensubtitlesPassword),
    subtitlePreferredLanguages: raw.subtitlePreferredLanguages,
    openlistEnabled: raw.openlistEnabled,
    openlistUrl: raw.openlistUrl,
    hasOpenlistToken: Boolean(raw.openlistToken),
    openlistDownloadMode: raw.openlistDownloadMode,
  };
}

export function getKnownSecrets(db: Database, config?: AppConfig): string[] {
  const seen = new Set<string>();
  const secrets: string[] = [];
  const pushSecret = (value: unknown): void => {
    if (typeof value !== 'string') return;
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    secrets.push(value);
  };

  try {
    const raw = getRawSettings(db);
    pushSecret(raw.aiostreamsManifestUrl);
    pushSecret(raw.jellyfinApiKey);
    pushSecret(raw.resendApiKey);
    pushSecret(raw.smtpPass);
    pushSecret(raw.opensubtitlesApiKey);
    pushSecret(raw.opensubtitlesPassword);
    pushSecret(raw.openlistToken);

    const providerSecretRows = db
      .query<Pick<SettingRow, 'value_json'>, [string]>(
        'SELECT value_json FROM settings WHERE key LIKE ?',
      )
      .all(`${PROVIDER_SECRETS_KEY_PREFIX}%`);

    for (const row of providerSecretRows) {
      try {
        const parsed = JSON.parse(row.value_json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const val of Object.values(parsed as Record<string, unknown>)) {
            if (typeof val === 'string' && val.trim().length > 0) {
              pushSecret(val.trim());
            }
          }
        }
      } catch {
        // Ignore malformed JSON
      }
    }
  } catch {
    // Database may be closed during shutdown
  }
  pushSecret(config?.adminPassword);
  pushSecret(config?.aria2RpcSecret);
  return secrets;
}

function upsertSetting(db: Database, key: string, value: unknown, now: number): void {
  db.query(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now);
}

export function createSettingsRouter(
  deps: SettingsRouterDeps,
): Hono<{ Variables: AuthVariables }> {
  const {
    db,
    config,
    denylistedSystemRoots,
    onJellyfinSettingsChanged,
    onDownloaderSettingsChanged,
    onCreditsConfigChanged,
    onEmailConfigChanged,
    onDigestSettingsChanged,
    onOpensubtitlesSettingsChanged,
  } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/', (c) => {
    const raw = getRawSettings(db);
    return c.json({ settings: toPublicSettings(raw) }, 200);
  });

  router.put('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    const parsed = putSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid settings payload' },
        400,
      );
    }

    const input = parsed.data;
    const now = Date.now();

    const outcome = withImmediateTx(db, () => {
      const current = getRawSettings(db);

      let nextManifestUrl = current.aiostreamsManifestUrl;
      if (input.clearAIOStreamsUrl) {
        nextManifestUrl = null;
      } else if (
        typeof input.aiostreamsManifestUrl === 'string' &&
        input.aiostreamsManifestUrl.trim().length > 0
      ) {
        nextManifestUrl = input.aiostreamsManifestUrl.trim();
      }

      let nextJellyfinApiKey = current.jellyfinApiKey;
      if (input.clearJellyfinApiKey) {
        nextJellyfinApiKey = null;
      } else if (
        typeof input.jellyfinApiKey === 'string' &&
        input.jellyfinApiKey.trim().length > 0
      ) {
        nextJellyfinApiKey = input.jellyfinApiKey.trim();
      }

      let nextJellyfinUrl = current.jellyfinUrl;
      if (input.jellyfinUrl !== undefined) {
        if (input.jellyfinUrl === null || input.jellyfinUrl.trim() === '') {
          nextJellyfinUrl = null;
        } else {
          nextJellyfinUrl = input.jellyfinUrl.trim();
        }
      }

      let nextResendApiKey = current.resendApiKey;
      if (input.clearResendApiKey) {
        nextResendApiKey = null;
      } else if (
        typeof input.resendApiKey === 'string' &&
        input.resendApiKey.trim().length > 0
      ) {
        nextResendApiKey = input.resendApiKey.trim();
      }

      let nextSmtpPass = current.smtpPass;
      if (input.clearSmtpPassword) {
        nextSmtpPass = null;
      } else if (
        typeof input.smtpPass === 'string' &&
        input.smtpPass.trim().length > 0
      ) {
        nextSmtpPass = input.smtpPass.trim();
      }

      let nextEmailFromAddress = current.emailFromAddress;
      if (input.emailFromAddress !== undefined) {
        if (input.emailFromAddress === null || input.emailFromAddress.trim() === '') {
          nextEmailFromAddress = null;
        } else {
          nextEmailFromAddress = input.emailFromAddress.trim();
        }
      }

      let nextEmailFromName = current.emailFromName;
      if (input.emailFromName !== undefined) {
        const trimmed = input.emailFromName.trim();
        nextEmailFromName = trimmed.length > 0 ? trimmed : DEFAULT_RAW_SETTINGS.emailFromName;
      }

      let nextSmtpHost = current.smtpHost;
      if (input.smtpHost !== undefined) {
        if (input.smtpHost === null || input.smtpHost.trim() === '') {
          nextSmtpHost = null;
        } else {
          nextSmtpHost = input.smtpHost.trim();
        }
      }

      let nextSmtpUser = current.smtpUser;
      if (input.smtpUser !== undefined) {
        if (input.smtpUser === null || input.smtpUser.trim() === '') {
          nextSmtpUser = null;
        } else {
          nextSmtpUser = input.smtpUser.trim();
        }
      }

      let nextOpensubtitlesApiKey = current.opensubtitlesApiKey;
      if (input.clearOpensubtitlesApiKey) {
        nextOpensubtitlesApiKey = null;
      } else if (
        typeof input.opensubtitlesApiKey === 'string' &&
        input.opensubtitlesApiKey.trim().length > 0
      ) {
        nextOpensubtitlesApiKey = input.opensubtitlesApiKey.trim();
      }

      let nextOpensubtitlesUsername = current.opensubtitlesUsername;
      if (input.opensubtitlesUsername !== undefined) {
        if (input.opensubtitlesUsername === null || input.opensubtitlesUsername.trim() === '') {
          nextOpensubtitlesUsername = null;
        } else {
          nextOpensubtitlesUsername = input.opensubtitlesUsername.trim();
        }
      }

      let nextOpensubtitlesPassword = current.opensubtitlesPassword;
      if (input.clearOpensubtitlesPassword) {
        nextOpensubtitlesPassword = null;
      } else if (
        typeof input.opensubtitlesPassword === 'string' &&
        input.opensubtitlesPassword.trim().length > 0
      ) {
        nextOpensubtitlesPassword = input.opensubtitlesPassword.trim();
      }

      let nextOpenlistUrl = current.openlistUrl;
      if (input.openlistUrl !== undefined) {
        if (input.openlistUrl === null || input.openlistUrl.trim() === '') {
          nextOpenlistUrl = null;
        } else {
          nextOpenlistUrl = normalizeOpenListUrl(input.openlistUrl);
        }
      }

      let nextOpenlistToken = current.openlistToken;
      if (input.clearOpenlistToken) {
        nextOpenlistToken = null;
      } else if (
        typeof input.openlistToken === 'string' &&
        input.openlistToken.trim().length > 0
      ) {
        nextOpenlistToken = input.openlistToken.trim();
      }

      const nextAdminDigest: DigestScheduleConfig = {
        ...current.adminDigest,
        ...(input.adminDigest ?? {}),
      };
      const nextUserDigest: DigestScheduleConfig = {
        ...current.userDigest,
        ...(input.userDigest ?? {}),
      };

      const nextEmailEnabled = input.emailEnabled ?? current.emailEnabled;
      if (nextEmailEnabled && !nextEmailFromAddress) {
        return {
          ok: false as const,
          error:
            'emailFromAddress must be a valid email address when emailEnabled is true',
          code: undefined,
          status: 400 as const,
        };
      }
      if (nextAdminDigest.maxWaitMinutes < nextAdminDigest.debounceMinutes) {
        return {
          ok: false as const,
          error:
            'adminDigest.maxWaitMinutes must be greater than or equal to debounceMinutes',
          code: undefined,
          status: 400 as const,
        };
      }
      if (nextUserDigest.maxWaitMinutes < nextUserDigest.debounceMinutes) {
        return {
          ok: false as const,
          error:
            'userDigest.maxWaitMinutes must be greater than or equal to debounceMinutes',
          code: undefined,
          status: 400 as const,
        };
      }

      if (input.libraryRoots !== undefined) {
        const nextCanonicalRoots: string[] = [];
        for (const root of input.libraryRoots) {
          try {
            const canonical = validateLibraryRootPath({
              containerPath: root.containerPath,
              config,
              denylistedSystemRoots,
            });
            nextCanonicalRoots.push(canonical);
          } catch (err) {
            if (err instanceof FilesystemError) {
              return {
                ok: false as const,
                error: err.message,
                code: err.code,
                status: 400 as const,
              };
            }
            throw err;
          }
        }

        const nextCanonicalSet = new Set(nextCanonicalRoots);
        const removedCanonicalRoots: string[] = [];
        for (const prevRoot of current.libraryRoots) {
          const prevCanonical = canonicalizePathPreservingMissingSuffix(
            path.resolve(prevRoot.containerPath),
          ).canonicalPath;
          if (!nextCanonicalSet.has(prevCanonical)) {
            removedCanonicalRoots.push(prevCanonical);
          }
        }

        const activeDownloads = db
          .query<{ id: number; destination_root: string; destination_path: string }, []>(
            `SELECT id, destination_root, destination_path
             FROM downloads
             WHERE status IN ('queued', 'downloading', 'paused', 'validating', 'moving')`,
          )
          .all();

        for (const active of activeDownloads) {
          const activeRoot = canonicalizePathPreservingMissingSuffix(
            path.resolve(active.destination_root),
          ).canonicalPath;
          const activePath = canonicalizePathPreservingMissingSuffix(
            path.resolve(active.destination_path),
          ).canonicalPath;

          const matchesRemovedRoot = removedCanonicalRoots.some(
            (removed) => activeRoot === removed || isWithinRoot(activePath, removed),
          );
          const dropsDynamicActiveRoot =
            !config?.mediaRootsExplicit &&
            nextCanonicalSet.size > 0 &&
            !nextCanonicalSet.has(activeRoot);

          if (matchesRemovedRoot || dropsDynamicActiveRoot) {
            return {
              ok: false as const,
              error:
                'Cannot remove or replace a library root while active downloads are using it',
              code: 'LIBRARY_ROOT_IN_USE',
              status: 409 as const,
            };
          }
        }
      }

      const next: RawSettings = {
        aiostreamsManifestUrl: nextManifestUrl,
        jellyfinEnabled: input.jellyfinEnabled ?? current.jellyfinEnabled,
        jellyfinUrl: nextJellyfinUrl,
        jellyfinApiKey: nextJellyfinApiKey,
        jellyfinNamingEnabled: input.jellyfinNamingEnabled ?? current.jellyfinNamingEnabled,
        jellyfinExcludedLibraryIds:
          input.jellyfinExcludedLibraryIds ?? current.jellyfinExcludedLibraryIds,
        jellyfinExcludedTags: input.jellyfinExcludedTags ?? current.jellyfinExcludedTags,
        libraryRoots: input.libraryRoots ?? current.libraryRoots,
        maxConcurrentDownloads: input.maxConcurrentDownloads ?? current.maxConcurrentDownloads,
        downloadSplit: input.downloadSplit ?? current.downloadSplit,
        downloadSpeedLimit: input.downloadSpeedLimit ?? current.downloadSpeedLimit,
        downloadPerFileSpeedLimit:
          input.downloadPerFileSpeedLimit ?? current.downloadPerFileSpeedLimit,
        cachedOnlyDefault: input.cachedOnlyDefault ?? current.cachedOnlyDefault,
        creditsEnabled: input.creditsEnabled ?? current.creditsEnabled,
        defaultDailyCredits: input.defaultDailyCredits ?? current.defaultDailyCredits,
        serverTimezone: input.serverTimezone ?? current.serverTimezone,
        emailEnabled: nextEmailEnabled,
        emailProvider: input.emailProvider ?? current.emailProvider,
        emailFromAddress: nextEmailFromAddress,
        emailFromName: nextEmailFromName,
        resendApiKey: nextResendApiKey,
        smtpHost: nextSmtpHost,
        smtpPort: input.smtpPort ?? current.smtpPort,
        smtpSecure: input.smtpSecure ?? current.smtpSecure,
        smtpUser: nextSmtpUser,
        smtpPass: nextSmtpPass,
        adminEmailRecipients: input.adminEmailRecipients ?? current.adminEmailRecipients,
        adminDigest: nextAdminDigest,
        userDigest: nextUserDigest,
        suppressEmailIfReadInApp:
          input.suppressEmailIfReadInApp ?? current.suppressEmailIfReadInApp,
        notifyAdminOnDownloadFailed:
          input.notifyAdminOnDownloadFailed ?? current.notifyAdminOnDownloadFailed,
        opensubtitlesApiKey: nextOpensubtitlesApiKey,
        opensubtitlesUsername: nextOpensubtitlesUsername,
        opensubtitlesPassword: nextOpensubtitlesPassword,
        subtitlePreferredLanguages:
          input.subtitlePreferredLanguages ?? current.subtitlePreferredLanguages,
        openlistEnabled: input.openlistEnabled ?? current.openlistEnabled,
        openlistUrl: nextOpenlistUrl,
        openlistToken: nextOpenlistToken,
        openlistDownloadMode: input.openlistDownloadMode ?? current.openlistDownloadMode,
      };

      for (const [key, value] of Object.entries(next)) {
        upsertSetting(db, key, value, now);
      }

      // Bidirectional sync into dynamic provider store (`R03`, `V08`)
      const setNonEmptyManifestUrl =
        typeof input.aiostreamsManifestUrl === 'string' &&
        input.aiostreamsManifestUrl.trim().length > 0;
      const touchedAioStreams =
        setNonEmptyManifestUrl ||
        input.clearAIOStreamsUrl === true ||
        input.cachedOnlyDefault !== undefined;

      if (touchedAioStreams) {
        const storedAio = readStoredProviderConfigRecord(db, 'aiostreams');
        const nextAioEnabled = setNonEmptyManifestUrl
          ? true
          : storedAio.hasExplicitEnabled
            ? Boolean(storedAio.enabled)
            : true;
        upsertSetting(
          db,
          providerConfigSettingKey('aiostreams'),
          {
            enabled: nextAioEnabled,
            config: {
              ...storedAio.config,
              cachedOnlyDefault: next.cachedOnlyDefault,
            },
          },
          now,
        );
        const existingAioSecrets = readStoredProviderSecrets(db, 'aiostreams');
        const nextAioSecrets: Record<string, string> = {};
        for (const [k, v] of Object.entries(existingAioSecrets)) {
          if (v) nextAioSecrets[k] = v;
        }
        if (next.aiostreamsManifestUrl) {
          nextAioSecrets.manifestUrl = next.aiostreamsManifestUrl;
        } else {
          delete nextAioSecrets.manifestUrl;
        }
        upsertSetting(db, providerSecretsSettingKey('aiostreams'), nextAioSecrets, now);
      }

      const touchedOpenList =
        input.openlistEnabled !== undefined ||
        input.openlistUrl !== undefined ||
        input.openlistToken !== undefined ||
        input.clearOpenlistToken === true ||
        input.openlistDownloadMode !== undefined;

      if (touchedOpenList) {
        const storedOpenlist = readStoredProviderConfigRecord(db, 'openlist');
        upsertSetting(
          db,
          providerConfigSettingKey('openlist'),
          {
            enabled: next.openlistEnabled,
            config: {
              ...storedOpenlist.config,
              url: next.openlistUrl,
              downloadMode: next.openlistDownloadMode,
            },
          },
          now,
        );
        const existingOpenlistSecrets = readStoredProviderSecrets(db, 'openlist');
        const nextOpenlistSecrets: Record<string, string> = {};
        for (const [k, v] of Object.entries(existingOpenlistSecrets)) {
          if (v) nextOpenlistSecrets[k] = v;
        }
        if (next.openlistToken) {
          nextOpenlistSecrets.token = next.openlistToken;
        } else {
          delete nextOpenlistSecrets.token;
        }
        upsertSetting(db, providerSecretsSettingKey('openlist'), nextOpenlistSecrets, now);
      }

      return {
        ok: true as const,
        updatedRaw: next,
        creditsEnabledChanged: next.creditsEnabled !== current.creditsEnabled,
        emailEnabledChanged: next.emailEnabled !== current.emailEnabled,
        digestChangeSet: {
          admin: !digestConfigsEqual(current.adminDigest, next.adminDigest),
          user: !digestConfigsEqual(current.userDigest, next.userDigest),
          timezone: current.serverTimezone !== next.serverTimezone,
        },
      };
    });

    if (!outcome.ok) {
      return c.json(
        {
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
        },
        outcome.status,
      );
    }

    const { updatedRaw, creditsEnabledChanged, emailEnabledChanged, digestChangeSet } = outcome;

    if (creditsEnabledChanged) {
      onCreditsConfigChanged?.(updatedRaw.creditsEnabled);
    }

    if (emailEnabledChanged) {
      onEmailConfigChanged?.(updatedRaw.emailEnabled);
    }

    if (digestChangeSet.admin || digestChangeSet.user || digestChangeSet.timezone) {
      onDigestSettingsChanged?.(digestChangeSet);
    }

    const touchedJellyfinSettings =
      input.jellyfinEnabled !== undefined ||
      input.jellyfinUrl !== undefined ||
      input.jellyfinApiKey !== undefined ||
      input.clearJellyfinApiKey !== undefined ||
      input.jellyfinExcludedLibraryIds !== undefined ||
      input.jellyfinExcludedTags !== undefined;

    if (touchedJellyfinSettings) {
      onJellyfinSettingsChanged?.();
    }

    const touchedDownloaderSettings =
      input.maxConcurrentDownloads !== undefined ||
      input.downloadSplit !== undefined ||
      input.downloadSpeedLimit !== undefined ||
      input.downloadPerFileSpeedLimit !== undefined;

    if (touchedDownloaderSettings) {
      await onDownloaderSettingsChanged?.();
    }

    const touchedOpensubtitlesSettings =
      input.opensubtitlesApiKey !== undefined ||
      input.clearOpensubtitlesApiKey !== undefined ||
      input.opensubtitlesUsername !== undefined ||
      input.opensubtitlesPassword !== undefined ||
      input.clearOpensubtitlesPassword !== undefined;

    if (touchedOpensubtitlesSettings) {
      onOpensubtitlesSettingsChanged?.();
    }

    return c.json({ settings: toPublicSettings(updatedRaw) }, 200);
  });

  return router;
}
