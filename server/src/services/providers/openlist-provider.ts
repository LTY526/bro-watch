import type { Database } from 'bun:sqlite';
import path from 'node:path';
import {
  getRawSettings,
  normalizeOpenListUrl,
  type OpenListDownloadMode,
} from '../../routes/settings';
import { OpenListError, normalizeOpenListPath, type OpenListService } from '../openlist';
import { upsertJsonSetting } from './registry';
import {
  ProviderError,
  type FulfillmentProviderDefinition,
  type ProviderConfigFieldSchema,
} from './types';

export interface OpenListProviderDeps {
  openlistService: OpenListService;
}

const OPENLIST_CONFIG_SCHEMA: readonly ProviderConfigFieldSchema[] = [
  {
    key: 'url',
    label: 'Server URL',
    type: 'url',
    requiredWhenEnabled: true,
    requiredForTest: true,
    maxLength: 512,
    placeholder: 'http://192.168.1.10:5244',
    helpText: 'Base HTTP(S) URL of your OpenList instance.',
  },
  {
    key: 'token',
    label: 'API Token',
    type: 'secret',
    sensitive: true,
    required: false,
    requiredWhenEnabled: false,
    requiredForTest: false,
    maxLength: 512,
    placeholder: 'Optional static admin token',
    helpText: 'Optional OpenList API token sent in the Authorization header.',
  },
  {
    key: 'downloadMode',
    label: 'Download Mode',
    type: 'select',
    defaultValue: 'proxy',
    options: [
      {
        value: 'proxy',
        label: 'Proxy (/p/)',
        description:
          'Stream through OpenList /p/ proxy (recommended for Baidu and QuarkTV drives).',
      },
      {
        value: 'direct',
        label: 'Direct (raw_url)',
        description: 'Pass upstream raw_url and storage headers directly to aria2.',
      },
    ],
    helpText: 'Choose whether aria2 fetches through OpenList proxy or directly from upstream.',
  },
];

export function createOpenListProvider(
  deps: OpenListProviderDeps,
): FulfillmentProviderDefinition {
  const { openlistService } = deps;

  return {
    id: 'openlist',
    displayName: 'OpenList',
    shortLabel: 'OpenList',
    description:
      'Browse mounted cloud drives (Baidu, QuarkTV, and more) through a local or remote OpenList server.',
    icon: 'cloud',
    accentToken: 'teal',
    showBadge: true,
    order: 20,
    uiKind: 'remote_browser',
    retryStrategy: 'auto_resolve_ref',
    supportsTest: true,
    endpoints: {
      browse: '/api/providers/openlist/list',
      probe: null,
      test: '/api/providers/openlist/test',
    },
    configSchema: OPENLIST_CONFIG_SCHEMA,
    defaultEnabled: false,
    defaultSkipRedirectResolve: true,

    readState(database: Database) {
      const raw = getRawSettings(database);
      return {
        enabled: raw.openlistEnabled,
        config: {
          url: raw.openlistUrl,
          downloadMode: raw.openlistDownloadMode,
        },
        secrets: {
          token: raw.openlistToken,
        },
      };
    },

    normalizeFieldValue(key, value) {
      if (key === 'url' && typeof value === 'string') {
        return normalizeOpenListUrl(value);
      }
      return value;
    },

    syncLegacySettingsInTx(database, next, now) {
      const url =
        typeof next.config.url === 'string' ? normalizeOpenListUrl(next.config.url) : null;
      const token =
        typeof next.secrets.token === 'string' && next.secrets.token.trim().length > 0
          ? next.secrets.token.trim()
          : null;
      const downloadMode: OpenListDownloadMode =
        next.config.downloadMode === 'direct' ? 'direct' : 'proxy';

      upsertJsonSetting(database, 'openlistEnabled', next.enabled, now);
      upsertJsonSetting(database, 'openlistUrl', url, now);
      upsertJsonSetting(database, 'openlistToken', token, now);
      upsertJsonSetting(database, 'openlistDownloadMode', downloadMode, now);
    },

    hostPacingKey() {
      return 'openlist';
    },

    normalizeSourceRef(rawRef) {
      try {
        const canonicalPath = normalizeOpenListPath(rawRef.path);
        return {
          sourceRef: { kind: 'openlist', path: canonicalPath },
          redactedUrl: `openlist:${canonicalPath}`,
          defaultFilename: path.posix.basename(canonicalPath) || null,
          persistedPath: canonicalPath,
        };
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new ProviderError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
    },

    buildStartupPendingSourceRef(provenance) {
      const rawPath = provenance.openlistPath ?? provenance.sourceRefPath;
      if (!rawPath) return null;
      try {
        const canonicalPath = normalizeOpenListPath(rawPath);
        return { kind: 'openlist', path: canonicalPath };
      } catch {
        return null;
      }
    },

    buildRetrySourceRef(provenance) {
      const rawPath = provenance.openlistPath ?? provenance.sourceRefPath;
      if (!rawPath) {
        throw new ProviderError(
          'OPENLIST_PATH_MISSING',
          'OpenList download is missing its logical path and cannot be retried automatically',
          400,
        );
      }
      try {
        const canonicalPath = normalizeOpenListPath(rawPath);
        return {
          sourceRef: { kind: 'openlist', path: canonicalPath },
          redactedUrl: `openlist:${canonicalPath}`,
        };
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new ProviderError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
    },

    async resolveRef(ref, options) {
      try {
        const target = await openlistService.resolveDownloadTarget(ref.path, {
          allowWhenDisabled: options?.allowWhenDisabled,
        });
        return {
          url: target.url,
          headers: target.headers,
          expectedBytes: target.sizeBytes,
          filename: target.filename,
        };
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new ProviderError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
    },

    async browse(input) {
      try {
        return await openlistService.listDirectory(input);
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new ProviderError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
    },

    async testConnection(_database, draft) {
      const clearToken = draft?.clearSecrets?.includes('token') ?? false;
      const result = await openlistService.testConnection({
        ...(draft?.config && 'url' in draft.config
          ? { openlistUrl: draft.config.url as string | null }
          : {}),
        ...(draft?.config && 'token' in draft.config
          ? { openlistToken: draft.config.token as string | null }
          : {}),
        ...(clearToken ? { clearOpenlistToken: true } : {}),
      });

      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? 'OpenList connection test failed',
        };
      }

      const items = (result.drives ?? []).map((d) => ({ name: d.name, path: d.path }));
      return {
        ok: true,
        message:
          items.length === 1
            ? 'Connected to OpenList (1 mounted drive)'
            : `Connected to OpenList (${items.length} mounted drives)`,
        items,
      };
    },
  };
}
