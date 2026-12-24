import type { Database } from 'bun:sqlite';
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
import { isValidIanaTimeZone } from '../services/timezone';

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
}

export interface SettingsRouterDeps {
  db: Database;
  onJellyfinSettingsChanged?: () => void;
  onDownloaderSettingsChanged?: () => void | Promise<void>;
  onCreditsConfigChanged?: (enabled: boolean) => void;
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
};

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
  });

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
  };
}

export function getKnownSecrets(db: Database, config?: AppConfig): string[] {
  const secrets: string[] = [];
  try {
    const raw = getRawSettings(db);
    if (raw.aiostreamsManifestUrl) secrets.push(raw.aiostreamsManifestUrl);
    if (raw.jellyfinApiKey) secrets.push(raw.jellyfinApiKey);
  } catch {
    // Database may be closed during shutdown
  }
  if (config?.adminPassword) secrets.push(config.adminPassword);
  if (config?.aria2RpcSecret) secrets.push(config.aria2RpcSecret);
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
    onJellyfinSettingsChanged,
    onDownloaderSettingsChanged,
    onCreditsConfigChanged,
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

    const { updatedRaw, creditsEnabledChanged } = withImmediateTx(db, () => {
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
      };

      for (const [key, value] of Object.entries(next)) {
        upsertSetting(db, key, value, now);
      }

      return {
        updatedRaw: next,
        creditsEnabledChanged: next.creditsEnabled !== current.creditsEnabled,
      };
    });

    if (creditsEnabledChanged) {
      onCreditsConfigChanged?.(updatedRaw.creditsEnabled);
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

    return c.json({ settings: toPublicSettings(updatedRaw) }, 200);
  });

  return router;
}
