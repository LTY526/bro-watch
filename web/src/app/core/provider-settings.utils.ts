import type {
  FulfillmentProviderDTO,
  ProviderConfigFieldSchema,
  ProviderDownloadLimitsDTO,
  TestProviderPayload,
  UpdateProviderPayload,
} from './models';
import {
  MAX_DOWNLOADER_CONCURRENCY,
  MIN_DOWNLOADER_CONCURRENCY,
  type SpeedLimitUnit,
  formatSpeedLimitSetting,
  isValidHttpUrl,
  parseSpeedLimit,
} from './settings-payload';

export const MAX_PROVIDER_SPEED_INPUT = 100_000;

export type ProviderPerFileSpeedMode = 'inherit' | 'unlimited' | 'custom';

export interface ProviderLimitsDraft {
  maxConcurrentDownloadsInput: string;
  maxSpeedValue: number;
  maxSpeedUnit: SpeedLimitUnit;
  perFileSpeedMode: ProviderPerFileSpeedMode;
  perFileSpeedValue: number;
  perFileSpeedUnit: SpeedLimitUnit;
  splitInput: string;
}

export interface ProviderFormDraft {
  enabled: boolean;
  values: Record<string, string | boolean>;
  clearSecrets: Record<string, boolean>;
  limits: ProviderLimitsDraft;
}

export type ProviderStatusTone = 'configured' | 'disabled' | 'needs_setup';

export interface ProviderStatusBadge {
  label: 'CONFIGURED' | 'DISABLED' | 'NEEDS SETUP';
  tone: ProviderStatusTone;
}

export interface ProviderOverrideSummaryItem {
  id: string;
  displayName: string;
  shortLabel: string;
  icon: string;
  accentToken: string;
  enabled: boolean;
  configured: boolean;
  chips: string[];
}

export function isProviderFieldSensitive(field: ProviderConfigFieldSchema): boolean {
  return field.sensitive === true || field.type === 'secret';
}

export function sortProvidersByOrder(
  providers: readonly FulfillmentProviderDTO[],
): FulfillmentProviderDTO[] {
  return [...providers].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function getProviderStatusBadge(provider: FulfillmentProviderDTO): ProviderStatusBadge {
  if (!provider.enabled) {
    return { label: 'DISABLED', tone: 'disabled' };
  }
  if (provider.configured) {
    return { label: 'CONFIGURED', tone: 'configured' };
  }
  return { label: 'NEEDS SETUP', tone: 'needs_setup' };
}

export function createProviderLimitsDraft(limits: ProviderDownloadLimitsDTO): ProviderLimitsDraft {
  const parsedMaxSpeed = parseSpeedLimit(limits.maxSpeedLimit);

  let perFileSpeedMode: ProviderPerFileSpeedMode = 'inherit';
  let perFileSpeedValue = 0;
  let perFileSpeedUnit: SpeedLimitUnit = 'M';

  if (limits.perFileSpeedLimit !== null && limits.perFileSpeedLimit !== undefined) {
    const trimmed = limits.perFileSpeedLimit.trim();
    if (trimmed === '0') {
      perFileSpeedMode = 'unlimited';
    } else if (trimmed.length > 0) {
      const parsedPerFile = parseSpeedLimit(trimmed);
      if (parsedPerFile.value > 0) {
        perFileSpeedMode = 'custom';
        perFileSpeedValue = parsedPerFile.value;
        perFileSpeedUnit = parsedPerFile.unit;
      } else {
        perFileSpeedMode = 'unlimited';
      }
    }
  }

  return {
    maxConcurrentDownloadsInput:
      limits.maxConcurrentDownloads !== null ? String(limits.maxConcurrentDownloads) : '',
    maxSpeedValue: parsedMaxSpeed.value,
    maxSpeedUnit: parsedMaxSpeed.unit,
    perFileSpeedMode,
    perFileSpeedValue,
    perFileSpeedUnit,
    splitInput: limits.split !== null ? String(limits.split) : '',
  };
}

export function createProviderFormDraft(provider: FulfillmentProviderDTO): ProviderFormDraft {
  const values: Record<string, string | boolean> = {};
  const clearSecrets: Record<string, boolean> = {};

  for (const field of provider.configSchema) {
    if (isProviderFieldSensitive(field)) {
      values[field.key] = '';
      clearSecrets[field.key] = false;
      continue;
    }

    const stored = provider.config[field.key];
    if (field.type === 'boolean') {
      values[field.key] =
        typeof stored === 'boolean'
          ? stored
          : typeof field.defaultValue === 'boolean'
            ? field.defaultValue
            : false;
      continue;
    }

    if (field.type === 'select') {
      if (typeof stored === 'string' && stored.length > 0) {
        values[field.key] = stored;
      } else if (typeof field.defaultValue === 'string' && field.defaultValue.length > 0) {
        values[field.key] = field.defaultValue;
      } else {
        values[field.key] = field.options?.[0]?.value ?? '';
      }
      continue;
    }

    if (field.type === 'number') {
      if (typeof stored === 'number' && Number.isFinite(stored)) {
        values[field.key] = String(stored);
      } else if (typeof field.defaultValue === 'number' && Number.isFinite(field.defaultValue)) {
        values[field.key] = String(field.defaultValue);
      } else {
        values[field.key] = '';
      }
      continue;
    }

    if (typeof stored === 'string') {
      values[field.key] = stored;
    } else if (typeof field.defaultValue === 'string') {
      values[field.key] = field.defaultValue;
    } else {
      values[field.key] = '';
    }
  }

  return {
    enabled: provider.enabled,
    values,
    clearSecrets,
    limits: createProviderLimitsDraft(provider.downloadLimits),
  };
}

export function hasEffectiveProviderFieldValue(
  field: ProviderConfigFieldSchema,
  provider: Pick<FulfillmentProviderDTO, 'secretFields'>,
  draft: Pick<ProviderFormDraft, 'values' | 'clearSecrets'>,
): boolean {
  if (isProviderFieldSensitive(field)) {
    const raw = draft.values[field.key];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length > 0) return true;
    const storedHasValue = provider.secretFields[field.key]?.hasValue === true;
    const clearing = draft.clearSecrets[field.key] === true;
    return storedHasValue && !clearing;
  }

  if (field.type === 'boolean') {
    return true;
  }

  const raw = draft.values[field.key];
  return typeof raw === 'string' && raw.trim().length > 0;
}

function validateSchemaFieldValue(
  field: ProviderConfigFieldSchema,
  provider: Pick<FulfillmentProviderDTO, 'displayName' | 'secretFields'>,
  draft: Pick<ProviderFormDraft, 'enabled' | 'values' | 'clearSecrets'>,
  mode: 'save' | 'test',
): string | null {
  const sensitive = isProviderFieldSensitive(field);

  if (sensitive) {
    const clearing = draft.clearSecrets[field.key] === true;
    const raw = draft.values[field.key];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';

    if (clearing && trimmed.length > 0) {
      return `Cannot replace and clear ${field.label} at the same time.`;
    }

    const mustHave =
      mode === 'test'
        ? field.requiredForTest === true
        : field.required === true || (draft.enabled && field.requiredWhenEnabled === true);

    if (mustHave && !hasEffectiveProviderFieldValue(field, provider, draft)) {
      if (mode === 'test') {
        return `${field.label} is required before testing ${provider.displayName}.`;
      }
      return field.requiredWhenEnabled && !field.required
        ? `${field.label} is required when ${provider.displayName} is enabled.`
        : `${field.label} is required.`;
    }

    if (!clearing && trimmed.length > 0) {
      if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
        return `${field.label} must be at most ${field.maxLength} characters.`;
      }
      if (field.type === 'url' && !isValidHttpUrl(trimmed)) {
        return `${field.label} must be a valid http:// or https:// address.`;
      }
    }
    return null;
  }

  if (field.type === 'boolean') {
    return null;
  }

  const raw = draft.values[field.key];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';

  const mustHave =
    mode === 'test'
      ? field.requiredForTest === true
      : field.required === true || (draft.enabled && field.requiredWhenEnabled === true);

  if (mustHave && trimmed.length === 0) {
    if (mode === 'test') {
      return `${field.label} is required before testing ${provider.displayName}.`;
    }
    return field.requiredWhenEnabled && !field.required
      ? `${field.label} is required when ${provider.displayName} is enabled.`
      : `${field.label} is required.`;
  }

  if (trimmed.length === 0) {
    return null;
  }

  if (field.maxLength !== undefined && trimmed.length > field.maxLength) {
    return `${field.label} must be at most ${field.maxLength} characters.`;
  }

  switch (field.type) {
    case 'url': {
      if (!isValidHttpUrl(trimmed)) {
        return `${field.label} must be a valid http:// or https:// address.`;
      }
      return null;
    }
    case 'text': {
      if (/[\r\n\0]/.test(trimmed)) {
        return `${field.label} contains invalid control characters.`;
      }
      return null;
    }
    case 'select': {
      const allowed = new Set((field.options ?? []).map((opt) => opt.value));
      if (allowed.size > 0 && !allowed.has(trimmed)) {
        return `${field.label} has an unsupported value.`;
      }
      return null;
    }
    case 'number': {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return `${field.label} must be a valid number.`;
      }
      return null;
    }
    default:
      return null;
  }
}

function validateNullableBoundedInt(raw: string, label: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!/^\d+$/.test(trimmed)) {
    return `${label} must be a whole number between ${MIN_DOWNLOADER_CONCURRENCY} and ${MAX_DOWNLOADER_CONCURRENCY}, or left blank to inherit.`;
  }
  const value = Number.parseInt(trimmed, 10);
  if (
    !Number.isInteger(value) ||
    value < MIN_DOWNLOADER_CONCURRENCY ||
    value > MAX_DOWNLOADER_CONCURRENCY
  ) {
    return `${label} must be between ${MIN_DOWNLOADER_CONCURRENCY} and ${MAX_DOWNLOADER_CONCURRENCY}, or left blank to inherit.`;
  }
  return null;
}

export function validateProviderLimitsDraft(limits: ProviderLimitsDraft): string | null {
  const concurrentErr = validateNullableBoundedInt(
    limits.maxConcurrentDownloadsInput,
    'Max concurrent downloads',
  );
  if (concurrentErr) return concurrentErr;

  const splitErr = validateNullableBoundedInt(limits.splitInput, 'Connections / split');
  if (splitErr) return splitErr;

  if (
    !Number.isFinite(limits.maxSpeedValue) ||
    !Number.isInteger(limits.maxSpeedValue) ||
    limits.maxSpeedValue < 0 ||
    limits.maxSpeedValue > MAX_PROVIDER_SPEED_INPUT
  ) {
    return `Provider total speed limit must be 0 (unlimited) or a whole number up to ${MAX_PROVIDER_SPEED_INPUT}.`;
  }

  if (limits.perFileSpeedMode === 'custom') {
    if (
      !Number.isFinite(limits.perFileSpeedValue) ||
      !Number.isInteger(limits.perFileSpeedValue) ||
      limits.perFileSpeedValue < 1 ||
      limits.perFileSpeedValue > MAX_PROVIDER_SPEED_INPUT
    ) {
      return `Per-file speed override must be a whole number between 1 and ${MAX_PROVIDER_SPEED_INPUT}, or switch to Inherit / Unlimited.`;
    }
  }

  return null;
}

export function validateProviderDraft(
  provider: FulfillmentProviderDTO,
  draft: ProviderFormDraft,
): string | null {
  for (const field of provider.configSchema) {
    const err = validateSchemaFieldValue(field, provider, draft, 'save');
    if (err) return err;
  }
  return validateProviderLimitsDraft(draft.limits);
}

export function validateProviderTestDraft(
  provider: FulfillmentProviderDTO,
  draft: ProviderFormDraft,
): string | null {
  if (!provider.supportsTest) {
    return `${provider.displayName} does not support connection testing.`;
  }
  for (const field of provider.configSchema) {
    const err = validateSchemaFieldValue(field, provider, draft, 'test');
    if (err) return err;
  }
  return null;
}

export function canTestProviderDraft(
  provider: FulfillmentProviderDTO,
  draft: ProviderFormDraft,
): boolean {
  if (!provider.supportsTest) return false;
  for (const field of provider.configSchema) {
    if (field.requiredForTest === true && !hasEffectiveProviderFieldValue(field, provider, draft)) {
      return false;
    }
  }
  return true;
}

function buildConfigAndClearSecrets(
  provider: FulfillmentProviderDTO,
  draft: Pick<ProviderFormDraft, 'values' | 'clearSecrets'>,
): {
  config?: Record<string, string | number | boolean | null>;
  clearSecrets?: string[];
} {
  const config: Record<string, string | number | boolean | null> = {};
  const clearSecrets: string[] = [];

  for (const field of provider.configSchema) {
    if (isProviderFieldSensitive(field)) {
      const clearing = draft.clearSecrets[field.key] === true;
      const raw = draft.values[field.key];
      const trimmed = typeof raw === 'string' ? raw.trim() : '';

      if (clearing) {
        clearSecrets.push(field.key);
      } else if (trimmed.length > 0) {
        config[field.key] = trimmed;
      }
      continue;
    }

    if (field.type === 'boolean') {
      config[field.key] = Boolean(draft.values[field.key]);
      continue;
    }

    const raw = draft.values[field.key];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';

    if (field.type === 'number') {
      config[field.key] = trimmed.length > 0 ? Number(trimmed) : null;
      continue;
    }

    config[field.key] = trimmed.length > 0 ? trimmed : null;
  }

  return {
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(clearSecrets.length > 0 ? { clearSecrets } : {}),
  };
}

export function buildProviderDownloadLimitsPayload(
  limits: ProviderLimitsDraft,
): ProviderDownloadLimitsDTO {
  const concurrentTrimmed = limits.maxConcurrentDownloadsInput.trim();
  const splitTrimmed = limits.splitInput.trim();

  const maxSpeedLimit =
    limits.maxSpeedValue > 0
      ? formatSpeedLimitSetting(limits.maxSpeedValue, limits.maxSpeedUnit)
      : null;

  let perFileSpeedLimit: string | null = null;
  if (limits.perFileSpeedMode === 'unlimited') {
    perFileSpeedLimit = '0';
  } else if (limits.perFileSpeedMode === 'custom') {
    perFileSpeedLimit = formatSpeedLimitSetting(limits.perFileSpeedValue, limits.perFileSpeedUnit);
  }

  return {
    maxConcurrentDownloads:
      concurrentTrimmed.length > 0 ? Number.parseInt(concurrentTrimmed, 10) : null,
    maxSpeedLimit,
    perFileSpeedLimit,
    split: splitTrimmed.length > 0 ? Number.parseInt(splitTrimmed, 10) : null,
  };
}

export function buildProviderUpdatePayload(
  provider: FulfillmentProviderDTO,
  draft: ProviderFormDraft,
): UpdateProviderPayload {
  const { config, clearSecrets } = buildConfigAndClearSecrets(provider, draft);
  return {
    enabled: Boolean(draft.enabled),
    ...(config !== undefined ? { config } : {}),
    ...(clearSecrets !== undefined ? { clearSecrets } : {}),
    downloadLimits: buildProviderDownloadLimitsPayload(draft.limits),
  };
}

export function buildProviderTestPayload(
  provider: FulfillmentProviderDTO,
  draft: ProviderFormDraft,
): TestProviderPayload {
  return buildConfigAndClearSecrets(provider, draft);
}

export function hasCustomProviderDownloadLimits(limits: ProviderDownloadLimitsDTO): boolean {
  if (limits.maxConcurrentDownloads !== null) return true;
  if (limits.split !== null) return true;
  if (limits.maxSpeedLimit !== null) {
    const trimmed = limits.maxSpeedLimit.trim();
    if (trimmed.length > 0 && trimmed !== '0') return true;
  }
  if (limits.perFileSpeedLimit !== null) {
    return true;
  }
  return false;
}

export function formatSpeedRateDisplay(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return 'Unlimited';
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === '0') return 'Unlimited';
  const parsed = parseSpeedLimit(trimmed);
  if (parsed.value <= 0) return 'Unlimited';
  return `${parsed.value} ${parsed.unit === 'M' ? 'MB/s' : 'KB/s'}`;
}

export function buildProviderOverridesSummary(
  providers: readonly FulfillmentProviderDTO[],
): ProviderOverrideSummaryItem[] {
  return sortProvidersByOrder(providers)
    .filter((provider) => hasCustomProviderDownloadLimits(provider.downloadLimits))
    .map((provider) => {
      const limits = provider.downloadLimits;
      const chips: string[] = [];

      if (limits.maxConcurrentDownloads !== null) {
        chips.push(`Max ${limits.maxConcurrentDownloads} active`);
      }
      if (
        limits.maxSpeedLimit !== null &&
        limits.maxSpeedLimit.trim() !== '' &&
        limits.maxSpeedLimit.trim() !== '0'
      ) {
        chips.push(`Total ${formatSpeedRateDisplay(limits.maxSpeedLimit)}`);
      }
      if (limits.perFileSpeedLimit !== null) {
        const trimmed = limits.perFileSpeedLimit.trim();
        chips.push(
          trimmed === '0' ? 'Per-file Unlimited' : `Per-file ${formatSpeedRateDisplay(trimmed)}`,
        );
      }
      if (limits.split !== null) {
        chips.push(`Split ${limits.split}`);
      }

      return {
        id: provider.id,
        displayName: provider.displayName,
        shortLabel: provider.shortLabel,
        icon: provider.icon,
        accentToken: provider.accentToken,
        enabled: provider.enabled,
        configured: provider.configured,
        chips,
      };
    });
}
