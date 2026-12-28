import type { Database } from 'bun:sqlite';
import type { DownloadProvenance, DownloadSourceRef } from '../download-provenance';

export type ProviderUiKind = 'stream_search' | 'remote_browser' | 'url_paste';
export type ProviderRetryStrategy =
  | 'auto_refetch_stream'
  | 'auto_resolve_ref'
  | 'fresh_url_required';
export type ProviderConfigFieldType =
  | 'url'
  | 'secret'
  | 'text'
  | 'boolean'
  | 'select'
  | 'number';

export interface ProviderConfigFieldOption {
  value: string;
  label: string;
  description?: string;
}

export interface ProviderConfigFieldSchema {
  key: string;
  label: string;
  type: ProviderConfigFieldType;
  required?: boolean;
  requiredWhenEnabled?: boolean;
  requiredForTest?: boolean;
  sensitive?: boolean;
  maxLength?: number;
  placeholder?: string;
  helpText?: string;
  defaultValue?: string | number | boolean | null;
  options?: ProviderConfigFieldOption[];
}

export interface ProviderDownloadLimitsDTO {
  maxConcurrentDownloads: number | null;
  maxSpeedLimit: string | null;
  perFileSpeedLimit: string | null;
  split: number | null;
}

export interface ProviderSecretFieldState {
  hasValue: boolean;
  hint?: string | null;
}

export interface FulfillmentProviderDTO {
  id: string;
  displayName: string;
  shortLabel: string;
  description: string;
  icon: string;
  accentToken: string;
  showBadge: boolean;
  order: number;
  enabled: boolean;
  configured: boolean;
  uiKind: ProviderUiKind;
  retryStrategy: ProviderRetryStrategy;
  supportsTest: boolean;
  endpoints: {
    browse?: string | null;
    probe?: string | null;
    test?: string | null;
  };
  configSchema: ProviderConfigFieldSchema[];
  config: Record<string, string | number | boolean | null>;
  secretFields: Record<string, ProviderSecretFieldState>;
  downloadLimits: ProviderDownloadLimitsDTO;
}

export interface ProviderTestResult {
  ok: boolean;
  message?: string;
  details?: Array<{ label: string; value: string }>;
  items?: Array<{ name: string; path: string }>;
  error?: string;
}

export interface ProviderBrowseInput {
  path: string;
  refresh?: boolean;
  page?: number;
  perPage?: number;
}

export interface ProviderBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string | null;
  extension: string | null;
  detectedRole: 'directory' | 'video' | 'subtitle' | 'uncategorized';
}

export interface ProviderBrowseResult {
  path: string;
  parentPath: string | null;
  total: number;
  entries: ProviderBrowseEntry[];
}

export interface ProviderResolvedTarget {
  url: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
  filename?: string | null;
}

export interface ProviderNormalizedSourceRef {
  sourceRef: DownloadSourceRef;
  redactedUrl: string;
  defaultFilename: string | null;
  persistedPath: string;
}

export interface ProviderStoredState {
  enabled: boolean;
  config: Record<string, string | number | boolean | null>;
  secrets: Record<string, string | null>;
  secretHints?: Record<string, string | null>;
}

export interface ProviderUpdateInput {
  enabled?: boolean;
  config?: Record<string, string | number | boolean | null>;
  clearSecrets?: string[];
  downloadLimits?: Partial<ProviderDownloadLimitsDTO>;
}

export interface ProviderTestDraftInput {
  config?: Record<string, string | number | boolean | null>;
  clearSecrets?: string[];
}

export interface ProviderRetryDownloadContext {
  id: number;
  mediaType: 'movie' | 'series';
  imdbId: string;
  seasonKey: number;
  episodeKey: number;
  expectedBytes: number | null;
  sourceFingerprint: Record<string, unknown> | null;
}

export class ProviderError extends Error {
  public readonly code: string;
  public readonly statusCode: 400 | 401 | 403 | 404 | 502;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: 400 | 401 | 403 | 404 | 502 = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface FulfillmentProviderDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly icon: string;
  readonly accentToken: string;
  readonly showBadge?: boolean;
  readonly order: number;
  readonly uiKind: ProviderUiKind;
  readonly retryStrategy: ProviderRetryStrategy;
  readonly supportsTest: boolean;
  readonly endpoints: {
    browse?: string | null;
    probe?: string | null;
    test?: string | null;
  };
  readonly configSchema: readonly ProviderConfigFieldSchema[];
  readonly defaultEnabled: boolean;
  readonly defaultSkipRedirectResolve: boolean;

  /**
   * Optional custom reader to hydrate state from legacy flat settings keys
   * alongside `providerConfig.<id>` / `providerSecrets.<id>`.
   */
  readState?: (db: Database, stored: ProviderStoredState) => ProviderStoredState;

  /**
   * Optional custom serializer to mirror updates into legacy flat settings keys
   * inside the same SQLite write transaction.
   */
  syncLegacySettingsInTx?: (db: Database, next: ProviderStoredState, now: number) => void;

  /**
   * Optional field-level normalizer invoked after schema validation.
   */
  normalizeFieldValue?: (
    key: string,
    value: string | number | boolean | null,
  ) => string | number | boolean | null;

  /**
   * Optional custom secret hint formatter (e.g. masked host for manifestUrl).
   */
  formatSecretHint?: (key: string, value: string | null) => string | null;

  /**
   * Validates and normalizes an incoming `sourceRef` for this provider.
   */
  normalizeSourceRef?: (rawRef: DownloadSourceRef) => ProviderNormalizedSourceRef;

  /**
   * Reconstructs a durable `sourceRef` on server startup for rows with `aria2_gid IS NULL`.
   */
  buildStartupPendingSourceRef?: (provenance: DownloadProvenance) => DownloadSourceRef | null;

  /**
   * Reconstructs a lazy `sourceRef` and redacted URL when retrying a failed/cancelled download.
   */
  buildRetrySourceRef?: (
    provenance: DownloadProvenance,
  ) => { sourceRef: DownloadSourceRef; redactedUrl: string } | null;

  /**
   * Resolves a `sourceRef` to a live HTTP(S) URL + headers at dispatch or subtitle fetch time.
   */
  resolveRef?: (
    ref: DownloadSourceRef,
    options?: { allowWhenDisabled?: boolean; download?: ProviderRetryDownloadContext },
  ) => Promise<ProviderResolvedTarget>;

  /**
   * Resolves a fresh stream URL on empty-body retry (`auto_refetch_stream`).
   */
  resolveRetry?: (
    download: ProviderRetryDownloadContext,
  ) => Promise<ProviderResolvedTarget | null>;

  /**
   * Browses directories for `remote_browser` providers.
   */
  browse?: (input: ProviderBrowseInput) => Promise<ProviderBrowseResult>;

  /**
   * Executes a live connection test (supporting unsaved draft overrides).
   */
  testConnection?: (
    db: Database,
    draft?: ProviderTestDraftInput,
  ) => Promise<ProviderTestResult>;

  /**
   * Computes a host-pacing key for rate-limit / dispatch interval tracking.
   */
  hostPacingKey?: (entry: { url?: string; sourceRef?: DownloadSourceRef }) => string | null;
}
