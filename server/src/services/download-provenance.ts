export type DownloadSourceRef = {
  kind: string;
  path: string;
};

export type DownloadSourceProvider = string;
export type DownloadFileRole = 'video' | 'uncategorized';
export type DownloadValidationMode = 'media' | 'raw';

export interface ExternalSubtitleInput {
  language: string;
  extension?: string | null;
  originalFilename?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceUrl?: string | null;
  sourceHeaders?: Record<string, string> | null;
}

export interface DownloadProvenance {
  sourceProvider: DownloadSourceProvider;
  fileRole: DownloadFileRole;
  validationMode: DownloadValidationMode;
  openlistPath: string | null;
  sourceRefPath: string | null;
  skipRedirectResolve: boolean;
  splitOverride: number | null;
}

export const SERVER_MANAGED_PROVENANCE_KEYS = [
  'provider',
  'fileRole',
  'validationMode',
  'openlistPath',
  'sourceRefPath',
  'skipRedirectResolve',
  'splitOverride',
] as const;

export function parseFingerprintObject(
  raw: string | Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  return null;
}

export function normalizeSourceProvider(raw: unknown): DownloadSourceProvider {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return 'aiostreams';
}

export function normalizeFileRole(raw: unknown): DownloadFileRole {
  return raw === 'uncategorized' ? 'uncategorized' : 'video';
}

export function extractDownloadProvenance(
  raw: string | Record<string, unknown> | null | undefined,
  fallbackProvider?: string | null,
): DownloadProvenance {
  const obj = parseFingerprintObject(raw);
  const sourceProvider = normalizeSourceProvider(
    typeof obj?.provider === 'string' && obj.provider.trim().length > 0
      ? obj.provider
      : fallbackProvider,
  );
  const fileRole = normalizeFileRole(obj?.fileRole);
  const validationMode: DownloadValidationMode =
    obj?.validationMode === 'raw' || fileRole === 'uncategorized' ? 'raw' : 'media';

  let openlistPath: string | null = null;
  if (typeof obj?.openlistPath === 'string' && obj.openlistPath.trim().length > 0) {
    openlistPath = obj.openlistPath.trim();
  } else if (
    sourceProvider === 'openlist' &&
    typeof obj?.path === 'string' &&
    obj.path.trim().length > 0
  ) {
    openlistPath = obj.path.trim();
  }

  let sourceRefPath: string | null = null;
  if (typeof obj?.sourceRefPath === 'string' && obj.sourceRefPath.trim().length > 0) {
    sourceRefPath = obj.sourceRefPath.trim();
  } else if (openlistPath) {
    sourceRefPath = openlistPath;
  } else if (typeof obj?.path === 'string' && obj.path.trim().length > 0) {
    sourceRefPath = obj.path.trim();
  }

  const skipRedirectResolve =
    typeof obj?.skipRedirectResolve === 'boolean'
      ? obj.skipRedirectResolve
      : sourceProvider !== 'aiostreams';

  const splitOverride =
    typeof obj?.splitOverride === 'number' &&
    Number.isInteger(obj.splitOverride) &&
    obj.splitOverride >= 1 &&
    obj.splitOverride <= 16
      ? obj.splitOverride
      : null;

  return {
    sourceProvider,
    fileRole,
    validationMode,
    openlistPath,
    sourceRefPath,
    skipRedirectResolve,
    splitOverride,
  };
}

export function buildPersistedFingerprint(
  callerFingerprint: Record<string, unknown> | null | undefined,
  provenance: {
    sourceProvider: DownloadSourceProvider;
    fileRole: DownloadFileRole;
    validationMode: DownloadValidationMode;
    openlistPath?: string | null;
    sourceRefPath?: string | null;
    skipRedirectResolve?: boolean;
    splitOverride?: number | null;
  },
): Record<string, unknown> | null {
  const hasNonDefaultProvenance =
    provenance.sourceProvider !== 'aiostreams' ||
    provenance.fileRole !== 'video' ||
    provenance.validationMode !== 'media' ||
    Boolean(provenance.openlistPath) ||
    Boolean(provenance.sourceRefPath) ||
    provenance.skipRedirectResolve === true ||
    provenance.splitOverride != null;

  if (!callerFingerprint && !hasNonDefaultProvenance) {
    return null;
  }

  const merged: Record<string, unknown> = { ...(callerFingerprint ?? {}) };
  merged.provider = provenance.sourceProvider;
  merged.fileRole = provenance.fileRole;
  merged.validationMode = provenance.validationMode;
  if (provenance.openlistPath) {
    merged.openlistPath = provenance.openlistPath;
  } else {
    delete merged.openlistPath;
  }
  if (provenance.sourceRefPath && provenance.sourceRefPath !== provenance.openlistPath) {
    merged.sourceRefPath = provenance.sourceRefPath;
  } else {
    delete merged.sourceRefPath;
  }
  if (provenance.skipRedirectResolve !== undefined) {
    merged.skipRedirectResolve = provenance.skipRedirectResolve;
  }
  if (provenance.splitOverride !== undefined && provenance.splitOverride !== null) {
    merged.splitOverride = provenance.splitOverride;
  } else {
    delete merged.splitOverride;
  }
  return merged;
}

/**
 * Preserves server-owned provenance keys across retries (`V06`), even when a retry caller
 * supplies a new or null `sourceFingerprint` payload.
 */
export function mergeFingerprintPreservingProvenance(
  existingRaw: string | Record<string, unknown> | null | undefined,
  incomingFingerprint: Record<string, unknown> | null | undefined,
  overrides?: {
    skipRedirectResolve?: boolean;
    splitOverride?: number | null;
    fallbackProvider?: string | null;
  },
): Record<string, unknown> | null {
  const existingObj = parseFingerprintObject(existingRaw);
  const existingProv = extractDownloadProvenance(existingObj, overrides?.fallbackProvider);

  const hasExistingProvenance =
    (existingObj !== null &&
      SERVER_MANAGED_PROVENANCE_KEYS.some((key) => existingObj[key] !== undefined)) ||
    Boolean(overrides?.fallbackProvider && overrides.fallbackProvider !== 'aiostreams');

  const base: Record<string, unknown> =
    incomingFingerprint === undefined
      ? { ...(existingObj ?? {}) }
      : incomingFingerprint === null
        ? {}
        : { ...incomingFingerprint };

  const effectiveSkipRedirect =
    overrides?.skipRedirectResolve !== undefined
      ? overrides.skipRedirectResolve
      : hasExistingProvenance
        ? existingProv.skipRedirectResolve
        : undefined;

  const effectiveSplitOverride =
    overrides?.splitOverride !== undefined
      ? overrides.splitOverride
      : hasExistingProvenance
        ? existingProv.splitOverride
        : undefined;

  if (
    !hasExistingProvenance &&
    effectiveSkipRedirect === undefined &&
    effectiveSplitOverride === undefined
  ) {
    if (incomingFingerprint === undefined) {
      return existingObj;
    }
    return incomingFingerprint;
  }

  return buildPersistedFingerprint(base, {
    sourceProvider: existingProv.sourceProvider,
    fileRole: existingProv.fileRole,
    validationMode: existingProv.validationMode,
    openlistPath: existingProv.openlistPath,
    sourceRefPath: existingProv.sourceRefPath,
    skipRedirectResolve: effectiveSkipRedirect,
    splitOverride: effectiveSplitOverride,
  });
}
