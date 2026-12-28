import type { Database } from 'bun:sqlite';
import { withImmediateTx, type SettingRow } from '../../db';
import {
  ProviderError,
  type FulfillmentProviderDTO,
  type FulfillmentProviderDefinition,
  type ProviderConfigFieldSchema,
  type ProviderDownloadLimitsDTO,
  type ProviderSecretFieldState,
  type ProviderStoredState,
  type ProviderTestDraftInput,
  type ProviderTestResult,
  type ProviderUpdateInput,
} from './types';

export const PROVIDER_CONFIG_KEY_PREFIX = 'providerConfig.';
export const PROVIDER_SECRETS_KEY_PREFIX = 'providerSecrets.';
export const PROVIDER_LIMITS_KEY_PREFIX = 'providerLimits.';
export const SPEED_LIMIT_PATTERN = /^(0|[1-9]\d*[KMG]?)$/i;
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export const DEFAULT_PROVIDER_DOWNLOAD_LIMITS: ProviderDownloadLimitsDTO = {
  maxConcurrentDownloads: null,
  maxSpeedLimit: null,
  perFileSpeedLimit: null,
  split: null,
};

export function providerConfigSettingKey(providerId: string): string {
  return `${PROVIDER_CONFIG_KEY_PREFIX}${providerId}`;
}

export function providerSecretsSettingKey(providerId: string): string {
  return `${PROVIDER_SECRETS_KEY_PREFIX}${providerId}`;
}

export function providerLimitsSettingKey(providerId: string): string {
  return `${PROVIDER_LIMITS_KEY_PREFIX}${providerId}`;
}

export function parseSpeedLimitToBytesPerSec(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0') return 0;
  const match = /^([1-9]\d*)([KMG])?$/i.exec(trimmed);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const unit = (match[2] ?? '').toUpperCase();
  const multiplier =
    unit === 'G'
      ? 1024 * 1024 * 1024
      : unit === 'M'
        ? 1024 * 1024
        : unit === 'K'
          ? 1024
          : 1;
  const bytes = Math.floor(amount * multiplier);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
}

export function formatBytesForAria2SpeedLimit(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0';
  const rounded = Math.floor(bytes);
  if (rounded % (1024 * 1024) === 0) {
    return `${rounded / (1024 * 1024)}M`;
  }
  if (rounded % 1024 === 0) {
    return `${rounded / 1024}K`;
  }
  return String(rounded);
}

export function normalizeStoredSpeedLimitString(
  raw: unknown,
  fieldName: string,
): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new ProviderError(
      'INVALID_DOWNLOAD_LIMITS',
      `${fieldName} must be a speed string like "10M", "500K", "0", or null`,
      400,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!SPEED_LIMIT_PATTERN.test(trimmed)) {
    throw new ProviderError(
      'INVALID_DOWNLOAD_LIMITS',
      `${fieldName} must be "0" or a rate such as "10M" or "500K"`,
      400,
    );
  }
  if (trimmed === '0') return '0';
  const match = /^([1-9]\d*)([KMG])?$/i.exec(trimmed)!;
  return `${match[1]}${(match[2] ?? '').toUpperCase()}`;
}

export function computeTaskSpeedLimitBytes(input: {
  providerMaxSpeedBytes: number;
  providerPerFileLimit: string | null;
  globalPerFileBytes: number;
  activeCountForProvider: number;
}): { limitBytes: number; explicitUnlimited: boolean } {
  const hasExplicitPerFileOverride = input.providerPerFileLimit !== null;
  const effectivePerFile = hasExplicitPerFileOverride
    ? parseSpeedLimitToBytesPerSec(input.providerPerFileLimit)
    : input.globalPerFileBytes;
  const providerShare =
    input.providerMaxSpeedBytes > 0
      ? Math.max(
          1024,
          Math.floor(input.providerMaxSpeedBytes / Math.max(1, input.activeCountForProvider)),
        )
      : 0;

  let limitBytes = 0;
  if (providerShare > 0 && effectivePerFile > 0) {
    limitBytes = Math.min(providerShare, effectivePerFile);
  } else {
    limitBytes = providerShare > 0 ? providerShare : effectivePerFile;
  }

  return {
    limitBytes,
    explicitUnlimited:
      limitBytes === 0 && hasExplicitPerFileOverride && input.globalPerFileBytes > 0,
  };
}

function readJsonSetting(db: Database, key: string): unknown {
  const row = db
    .query<Pick<SettingRow, 'value_json'>, [string]>('SELECT value_json FROM settings WHERE key = ?')
    .get(key);
  if (!row) return undefined;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return undefined;
  }
}

export function upsertJsonSetting(db: Database, key: string, value: unknown, now: number): void {
  db.query(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now);
}

export function readStoredProviderSecrets(
  db: Database,
  providerId: string,
): Record<string, string | null> {
  const raw = readJsonSetting(db, providerSecretsSettingKey(providerId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const secrets: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim().length > 0) {
      secrets[k] = v.trim();
    }
  }
  return secrets;
}

export function readStoredProviderConfigRecord(
  db: Database,
  providerId: string,
): { hasExplicitEnabled: boolean; enabled?: boolean; config: Record<string, unknown> } {
  const raw = readJsonSetting(db, providerConfigSettingKey(providerId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hasExplicitEnabled: false, config: {} };
  }
  const obj = raw as Record<string, unknown>;
  const hasExplicitEnabled = typeof obj.enabled === 'boolean';
  const config =
    obj.config && typeof obj.config === 'object' && !Array.isArray(obj.config)
      ? (obj.config as Record<string, unknown>)
      : {};
  return {
    hasExplicitEnabled,
    ...(hasExplicitEnabled ? { enabled: obj.enabled as boolean } : {}),
    config,
  };
}

export function readStoredProviderLimits(
  db: Database,
  providerId: string,
): ProviderDownloadLimitsDTO {
  const raw = readJsonSetting(db, providerLimitsSettingKey(providerId));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PROVIDER_DOWNLOAD_LIMITS };
  }
  const obj = raw as Record<string, unknown>;
  const maxConcurrentDownloads =
    typeof obj.maxConcurrentDownloads === 'number' &&
    Number.isInteger(obj.maxConcurrentDownloads) &&
    obj.maxConcurrentDownloads >= 1 &&
    obj.maxConcurrentDownloads <= 16
      ? obj.maxConcurrentDownloads
      : null;

  const split =
    typeof obj.split === 'number' &&
    Number.isInteger(obj.split) &&
    obj.split >= 1 &&
    obj.split <= 16
      ? obj.split
      : null;

  let maxSpeedLimit: string | null = null;
  if (typeof obj.maxSpeedLimit === 'string' && SPEED_LIMIT_PATTERN.test(obj.maxSpeedLimit.trim())) {
    const trimmed = obj.maxSpeedLimit.trim();
    if (trimmed === '0') {
      maxSpeedLimit = '0';
    } else {
      const m = /^([1-9]\d*)([KMG])?$/i.exec(trimmed)!;
      maxSpeedLimit = `${m[1]}${(m[2] ?? '').toUpperCase()}`;
    }
  }

  let perFileSpeedLimit: string | null = null;
  if (
    typeof obj.perFileSpeedLimit === 'string' &&
    SPEED_LIMIT_PATTERN.test(obj.perFileSpeedLimit.trim())
  ) {
    const trimmed = obj.perFileSpeedLimit.trim();
    if (trimmed === '0') {
      perFileSpeedLimit = '0';
    } else {
      const m = /^([1-9]\d*)([KMG])?$/i.exec(trimmed)!;
      perFileSpeedLimit = `${m[1]}${(m[2] ?? '').toUpperCase()}`;
    }
  }

  return {
    maxConcurrentDownloads,
    maxSpeedLimit,
    perFileSpeedLimit,
    split,
  };
}

function isFieldSensitive(field: ProviderConfigFieldSchema): boolean {
  return field.sensitive === true || field.type === 'secret';
}

function validateHttpUrlValue(raw: string, label: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProviderError(
      'INVALID_PROVIDER_CONFIG',
      `${label} must be a valid http:// or https:// address`,
      400,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError(
      'INVALID_PROVIDER_CONFIG',
      `${label} must be a valid http:// or https:// address`,
      400,
    );
  }
  return trimmed;
}

function validateConfigFieldValue(
  field: ProviderConfigFieldSchema,
  rawValue: unknown,
  normalizer?: FulfillmentProviderDefinition['normalizeFieldValue'],
): string | number | boolean | null {
  const sensitive = isFieldSensitive(field);

  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  switch (field.type) {
    case 'url': {
      if (typeof rawValue !== 'string') {
        throw new ProviderError('INVALID_PROVIDER_CONFIG', `${field.label} must be a string`, 400);
      }
      const trimmed = rawValue.trim();
      if (trimmed.length === 0) {
        return null;
      }
      if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
        throw new ProviderError(
          'INVALID_PROVIDER_CONFIG',
          `${field.label} must be at most ${field.maxLength} characters`,
          400,
        );
      }
      const validated = validateHttpUrlValue(trimmed, field.label);
      return normalizer ? normalizer(field.key, validated) : validated;
    }
    case 'secret':
    case 'text': {
      if (typeof rawValue !== 'string') {
        throw new ProviderError('INVALID_PROVIDER_CONFIG', `${field.label} must be a string`, 400);
      }
      const trimmed = rawValue.trim();
      if (trimmed.length === 0) {
        return null;
      }
      if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
        throw new ProviderError(
          'INVALID_PROVIDER_CONFIG',
          `${field.label} must be at most ${field.maxLength} characters`,
          400,
        );
      }
      if (!sensitive && /[\r\n\0]/.test(trimmed)) {
        throw new ProviderError(
          'INVALID_PROVIDER_CONFIG',
          `${field.label} contains invalid control characters`,
          400,
        );
      }
      return normalizer ? normalizer(field.key, trimmed) : trimmed;
    }
    case 'boolean': {
      if (typeof rawValue !== 'boolean') {
        throw new ProviderError('INVALID_PROVIDER_CONFIG', `${field.label} must be a boolean`, 400);
      }
      return normalizer ? normalizer(field.key, rawValue) : rawValue;
    }
    case 'select': {
      if (typeof rawValue !== 'string') {
        throw new ProviderError('INVALID_PROVIDER_CONFIG', `${field.label} must be a string`, 400);
      }
      const allowed = new Set((field.options ?? []).map((opt) => opt.value));
      if (!allowed.has(rawValue)) {
        throw new ProviderError(
          'INVALID_PROVIDER_CONFIG',
          `${field.label} has an unsupported value "${rawValue}"`,
          400,
        );
      }
      return normalizer ? normalizer(field.key, rawValue) : rawValue;
    }
    case 'number': {
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
        throw new ProviderError('INVALID_PROVIDER_CONFIG', `${field.label} must be a number`, 400);
      }
      return normalizer ? normalizer(field.key, rawValue) : rawValue;
    }
  }
}

export class FulfillmentProviderRegistry {
  private readonly providers = new Map<string, FulfillmentProviderDefinition>();

  register(definition: FulfillmentProviderDefinition): void {
    const id = definition.id.trim();
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new Error(`Invalid fulfillment provider ID "${definition.id}"`);
    }
    this.providers.set(id, definition);
  }

  get(id: string): FulfillmentProviderDefinition | undefined {
    return this.providers.get(id);
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  listDefinitions(): FulfillmentProviderDefinition[] {
    return Array.from(this.providers.values()).sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
  }

  readProviderState(db: Database, id: string): ProviderStoredState {
    const def = this.providers.get(id);
    if (!def) {
      throw new ProviderError('PROVIDER_NOT_FOUND', `Unknown provider "${id}"`, 404);
    }

    const storedRecord = readStoredProviderConfigRecord(db, id);
    const storedSecrets = readStoredProviderSecrets(db, id);

    const config: Record<string, string | number | boolean | null> = {};
    const secrets: Record<string, string | null> = {};

    for (const field of def.configSchema) {
      if (isFieldSensitive(field)) {
        const s = storedSecrets[field.key];
        secrets[field.key] = typeof s === 'string' && s.trim().length > 0 ? s.trim() : null;
      } else {
        const rawVal = storedRecord.config[field.key];
        if (rawVal !== undefined) {
          config[field.key] = rawVal as string | number | boolean | null;
        } else {
          config[field.key] = field.defaultValue !== undefined ? field.defaultValue : null;
        }
      }
    }

    const baseState: ProviderStoredState = {
      enabled: storedRecord.hasExplicitEnabled ? Boolean(storedRecord.enabled) : def.defaultEnabled,
      config,
      secrets,
    };

    return def.readState ? def.readState(db, baseState) : baseState;
  }

  isEnabled(db: Database, id: string): boolean {
    const def = this.providers.get(id);
    if (!def) return false;
    return this.readProviderState(db, id).enabled;
  }

  isConfigured(db: Database, id: string): boolean {
    const def = this.providers.get(id);
    if (!def) return false;
    const state = this.readProviderState(db, id);
    return this.computeConfigured(def, state);
  }

  private computeConfigured(
    def: FulfillmentProviderDefinition,
    state: ProviderStoredState,
  ): boolean {
    if (!state.enabled) return false;
    for (const field of def.configSchema) {
      const mustHave = field.required === true || field.requiredWhenEnabled === true;
      if (!mustHave) continue;
      if (isFieldSensitive(field)) {
        const val = state.secrets[field.key];
        if (typeof val !== 'string' || val.trim().length === 0) return false;
      } else {
        const val = state.config[field.key];
        if (val === null || val === undefined) return false;
        if (typeof val === 'string' && val.trim().length === 0) return false;
      }
    }
    return true;
  }

  getDownloadLimits(db: Database, id: string): ProviderDownloadLimitsDTO {
    return readStoredProviderLimits(db, id);
  }

  toDTO(db: Database, id: string): FulfillmentProviderDTO {
    const def = this.providers.get(id);
    if (!def) {
      throw new ProviderError('PROVIDER_NOT_FOUND', `Unknown provider "${id}"`, 404);
    }

    const state = this.readProviderState(db, id);
    const limits = readStoredProviderLimits(db, id);

    const publicConfig: Record<string, string | number | boolean | null> = {};
    const secretFields: Record<string, ProviderSecretFieldState> = {};

    for (const field of def.configSchema) {
      if (isFieldSensitive(field)) {
        const secretVal = state.secrets[field.key] ?? null;
        const hint =
          state.secretHints && field.key in state.secretHints
            ? state.secretHints[field.key] ?? null
            : def.formatSecretHint
              ? def.formatSecretHint(field.key, secretVal)
              : null;
        secretFields[field.key] = {
          hasValue: Boolean(secretVal && secretVal.trim().length > 0),
          hint,
        };
      } else {
        publicConfig[field.key] =
          state.config[field.key] !== undefined
            ? state.config[field.key]!
            : field.defaultValue !== undefined
              ? field.defaultValue
              : null;
      }
    }

    return {
      id: def.id,
      displayName: def.displayName,
      shortLabel: def.shortLabel,
      description: def.description,
      icon: def.icon,
      accentToken: def.accentToken,
      showBadge: def.showBadge ?? true,
      order: def.order,
      enabled: state.enabled,
      configured: this.computeConfigured(def, state),
      uiKind: def.uiKind,
      retryStrategy: def.retryStrategy,
      supportsTest: def.supportsTest,
      endpoints: {
        browse: def.endpoints.browse ?? null,
        probe: def.endpoints.probe ?? null,
        test: def.endpoints.test ?? null,
      },
      configSchema: def.configSchema.map((f) => ({
        ...f,
        ...(f.options ? { options: f.options.map((o) => ({ ...o })) } : {}),
      })),
      config: publicConfig,
      secretFields,
      downloadLimits: limits,
    };
  }

  listDTOs(db: Database): FulfillmentProviderDTO[] {
    return this.listDefinitions().map((def) => this.toDTO(db, def.id));
  }

  updateProvider(
    db: Database,
    id: string,
    input: ProviderUpdateInput,
    now: number = Date.now(),
  ): { provider: FulfillmentProviderDTO; limitsChanged: boolean } {
    const def = this.providers.get(id);
    if (!def) {
      throw new ProviderError('PROVIDER_NOT_FOUND', `Unknown provider "${id}"`, 404);
    }

    const fieldMap = new Map<string, ProviderConfigFieldSchema>();
    for (const field of def.configSchema) {
      fieldMap.set(field.key, field);
    }

    const clearSet = new Set<string>();
    if (input.clearSecrets !== undefined) {
      for (const rawKey of input.clearSecrets) {
        const field = fieldMap.get(rawKey);
        if (!field || !isFieldSensitive(field)) {
          throw new ProviderError(
            'INVALID_PROVIDER_CONFIG',
            `clearSecrets contains unknown or non-sensitive field "${rawKey}"`,
            400,
          );
        }
        clearSet.add(rawKey);
      }
    }

    if (input.config !== undefined) {
      for (const [key, rawVal] of Object.entries(input.config)) {
        const field = fieldMap.get(key);
        if (!field) {
          throw new ProviderError(
            'INVALID_PROVIDER_CONFIG',
            `Unknown config field "${key}" for provider "${id}"`,
            400,
          );
        }
        if (
          clearSet.has(key) &&
          typeof rawVal === 'string' &&
          rawVal.trim().length > 0
        ) {
          throw new ProviderError(
            'INVALID_PROVIDER_CONFIG',
            `Cannot set ${key} and clear it in clearSecrets at the same time`,
            400,
          );
        }
      }
    }

    const outcome = withImmediateTx(db, () => {
      const currentState = this.readProviderState(db, id);
      const currentLimits = readStoredProviderLimits(db, id);

      const nextConfig: Record<string, string | number | boolean | null> = {
        ...currentState.config,
      };
      const nextSecrets: Record<string, string | null> = {
        ...currentState.secrets,
      };

      for (const key of clearSet) {
        nextSecrets[key] = null;
      }

      if (input.config !== undefined) {
        for (const [key, rawVal] of Object.entries(input.config)) {
          const field = fieldMap.get(key)!;
          const validated = validateConfigFieldValue(field, rawVal, def.normalizeFieldValue);
          if (isFieldSensitive(field)) {
            if (typeof validated === 'string' && validated.trim().length > 0) {
              nextSecrets[key] = validated;
            }
          } else {
            nextConfig[key] = validated;
          }
        }
      }

      const nextEnabled = input.enabled !== undefined ? input.enabled : currentState.enabled;

      const nextLimits: ProviderDownloadLimitsDTO = { ...currentLimits };
      if (input.downloadLimits !== undefined) {
        if (input.downloadLimits.maxConcurrentDownloads !== undefined) {
          const val = input.downloadLimits.maxConcurrentDownloads;
          if (val !== null && (!Number.isInteger(val) || val < 1 || val > 16)) {
            throw new ProviderError(
              'INVALID_DOWNLOAD_LIMITS',
              'maxConcurrentDownloads must be an integer between 1 and 16, or null',
              400,
            );
          }
          nextLimits.maxConcurrentDownloads = val;
        }
        if (input.downloadLimits.split !== undefined) {
          const val = input.downloadLimits.split;
          if (val !== null && (!Number.isInteger(val) || val < 1 || val > 16)) {
            throw new ProviderError(
              'INVALID_DOWNLOAD_LIMITS',
              'split must be an integer between 1 and 16, or null',
              400,
            );
          }
          nextLimits.split = val;
        }
        if (input.downloadLimits.maxSpeedLimit !== undefined) {
          nextLimits.maxSpeedLimit = normalizeStoredSpeedLimitString(
            input.downloadLimits.maxSpeedLimit,
            'maxSpeedLimit',
          );
        }
        if (input.downloadLimits.perFileSpeedLimit !== undefined) {
          nextLimits.perFileSpeedLimit = normalizeStoredSpeedLimitString(
            input.downloadLimits.perFileSpeedLimit,
            'perFileSpeedLimit',
          );
        }
      }

      const nextState: ProviderStoredState = {
        enabled: nextEnabled,
        config: nextConfig,
        secrets: nextSecrets,
      };

      const persistedSecretsObj: Record<string, string> = {};
      for (const [k, v] of Object.entries(nextSecrets)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          persistedSecretsObj[k] = v.trim();
        }
      }

      upsertJsonSetting(
        db,
        providerConfigSettingKey(id),
        { enabled: nextEnabled, config: nextConfig },
        now,
      );
      upsertJsonSetting(db, providerSecretsSettingKey(id), persistedSecretsObj, now);
      upsertJsonSetting(db, providerLimitsSettingKey(id), nextLimits, now);

      def.syncLegacySettingsInTx?.(db, nextState, now);

      const limitsChanged =
        nextLimits.maxConcurrentDownloads !== currentLimits.maxConcurrentDownloads ||
        nextLimits.maxSpeedLimit !== currentLimits.maxSpeedLimit ||
        nextLimits.perFileSpeedLimit !== currentLimits.perFileSpeedLimit ||
        nextLimits.split !== currentLimits.split;

      return { limitsChanged };
    });

    return {
      provider: this.toDTO(db, id),
      limitsChanged: outcome.limitsChanged,
    };
  }

  async testProvider(
    db: Database,
    id: string,
    draft?: ProviderTestDraftInput,
  ): Promise<ProviderTestResult> {
    const def = this.providers.get(id);
    if (!def) {
      throw new ProviderError('PROVIDER_NOT_FOUND', `Unknown provider "${id}"`, 404);
    }
    if (!def.supportsTest || !def.testConnection) {
      return {
        ok: false,
        error: `Provider "${def.displayName}" does not support connection testing`,
      };
    }

    const fieldMap = new Map<string, ProviderConfigFieldSchema>();
    for (const field of def.configSchema) {
      fieldMap.set(field.key, field);
    }

    const clearSet = new Set<string>();
    if (draft?.clearSecrets) {
      for (const key of draft.clearSecrets) {
        const field = fieldMap.get(key);
        if (!field || !isFieldSensitive(field)) {
          return {
            ok: false,
            error: `clearSecrets contains unknown or non-sensitive field "${key}"`,
          };
        }
        clearSet.add(key);
      }
    }

    const normalizedDraftConfig: Record<string, string | number | boolean | null> = {};
    if (draft?.config) {
      for (const [key, rawVal] of Object.entries(draft.config)) {
        const field = fieldMap.get(key);
        if (!field) {
          return {
            ok: false,
            error: `Unknown config field "${key}" for provider "${id}"`,
          };
        }
        if (clearSet.has(key) && typeof rawVal === 'string' && rawVal.trim().length > 0) {
          return {
            ok: false,
            error: `Cannot set ${key} and clear it in clearSecrets at the same time`,
          };
        }
        try {
          normalizedDraftConfig[key] = validateConfigFieldValue(
            field,
            rawVal,
            def.normalizeFieldValue,
          );
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : `Invalid value for ${field.label}`,
          };
        }
      }
    }

    return def.testConnection(db, {
      config: normalizedDraftConfig,
      clearSecrets: Array.from(clearSet),
    });
  }
}
