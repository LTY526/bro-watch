import type { Database } from 'bun:sqlite';
import type { AppConfig } from '../../config';
import { getKnownSecrets, getRawSettings } from '../../routes/settings';
import { maskManifestHost, sanitizeErrorMessage } from '../../security/redact';
import { AioStreamsError, AioStreamsService, type SourceFingerprint } from '../aiostreams';
import { extractHostname } from '../url-resolver';
import { upsertJsonSetting } from './registry';
import {
  ProviderError,
  type FulfillmentProviderDefinition,
  type ProviderConfigFieldSchema,
  type ProviderRetryDownloadContext,
} from './types';

export interface AioStreamsProviderDeps {
  db: Database;
  config?: AppConfig;
  aiostreamsService: AioStreamsService;
}

const AIOSTREAMS_CONFIG_SCHEMA: readonly ProviderConfigFieldSchema[] = [
  {
    key: 'manifestUrl',
    label: 'Manifest URL',
    type: 'url',
    sensitive: true,
    requiredWhenEnabled: true,
    requiredForTest: true,
    maxLength: 2048,
    placeholder: 'https://addon.example.com/.../manifest.json',
    helpText: 'Write-only AIOStreams manifest URL. Stored privately and never returned over HTTP.',
  },
  {
    key: 'cachedOnlyDefault',
    label: 'Prefer Cached Streams by Default',
    type: 'boolean',
    defaultValue: true,
    helpText:
      'Default preference for cached debrid streams in Source Picker and automatic retries.',
  },
];

export function createAioStreamsProvider(
  deps: AioStreamsProviderDeps,
): FulfillmentProviderDefinition {
  const { db, config, aiostreamsService } = deps;

  return {
    id: 'aiostreams',
    displayName: 'AIOStreams',
    shortLabel: 'AIOStreams',
    description:
      'Search cached debrid streams through a configured AIOStreams Stremio addon manifest.',
    icon: 'sparkles',
    accentToken: 'cyan',
    showBadge: true,
    order: 10,
    uiKind: 'stream_search',
    retryStrategy: 'auto_refetch_stream',
    supportsTest: true,
    endpoints: {
      browse: null,
      probe: null,
      test: '/api/providers/aiostreams/test',
    },
    configSchema: AIOSTREAMS_CONFIG_SCHEMA,
    defaultEnabled: true,
    defaultSkipRedirectResolve: false,

    readState(database, stored) {
      const raw = getRawSettings(database);
      const manifestUrl = raw.aiostreamsManifestUrl;
      return {
        enabled: stored.enabled,
        config: {
          cachedOnlyDefault: raw.cachedOnlyDefault,
        },
        secrets: {
          manifestUrl,
        },
        secretHints: {
          manifestUrl: maskManifestHost(manifestUrl),
        },
      };
    },

    syncLegacySettingsInTx(database, next, now) {
      const manifestUrl =
        typeof next.secrets.manifestUrl === 'string' && next.secrets.manifestUrl.trim().length > 0
          ? next.secrets.manifestUrl.trim()
          : null;
      const cachedOnlyDefault =
        typeof next.config.cachedOnlyDefault === 'boolean' ? next.config.cachedOnlyDefault : true;

      upsertJsonSetting(database, 'aiostreamsManifestUrl', manifestUrl, now);
      upsertJsonSetting(database, 'cachedOnlyDefault', cachedOnlyDefault, now);
    },

    formatSecretHint(key, value) {
      if (key === 'manifestUrl') {
        return maskManifestHost(value);
      }
      return null;
    },

    hostPacingKey(entry) {
      return entry.url ? extractHostname(entry.url) : null;
    },

    async resolveRetry(download: ProviderRetryDownloadContext) {
      const rawSettings = getRawSettings(db);
      const manifestUrl = rawSettings.aiostreamsManifestUrl;
      if (!manifestUrl) return null;

      const stremioId =
        download.mediaType === 'series' && download.seasonKey >= 0 && download.episodeKey >= 0
          ? `${download.imdbId}:${download.seasonKey}:${download.episodeKey}`
          : download.imdbId;

      const fpRaw = (download.sourceFingerprint ?? {}) as Partial<SourceFingerprint>;
      const fingerprint: SourceFingerprint = {
        releaseGroup: typeof fpRaw.releaseGroup === 'string' ? fpRaw.releaseGroup : null,
        resolution: typeof fpRaw.resolution === 'string' ? fpRaw.resolution : null,
        codec: typeof fpRaw.codec === 'string' ? fpRaw.codec : null,
        hdr: Array.isArray(fpRaw.hdr)
          ? fpRaw.hdr.filter((item): item is string => typeof item === 'string')
          : [],
        audio: Array.isArray(fpRaw.audio)
          ? fpRaw.audio.filter((item): item is string => typeof item === 'string')
          : [],
        sizeBytes: typeof fpRaw.sizeBytes === 'number' ? fpRaw.sizeBytes : download.expectedBytes,
        bingeGroup: typeof fpRaw.bingeGroup === 'string' ? fpRaw.bingeGroup : null,
        filename: typeof fpRaw.filename === 'string' ? fpRaw.filename : null,
        cacheStatus: fpRaw.cacheStatus,
      };

      const knownSecrets = [...getKnownSecrets(db, config), manifestUrl];
      try {
        const match = await aiostreamsService.matchSourceForRetry(
          manifestUrl,
          download.mediaType,
          stremioId,
          fingerprint,
          {
            preferCached: rawSettings.cachedOnlyDefault,
            knownSecrets,
          },
        );
        if (!match.matchedStream?.url) return null;
        return {
          url: match.matchedStream.url,
          headers: match.matchedStream.proxyHeaders,
          expectedBytes: match.matchedStream.sizeBytes,
        };
      } catch (err) {
        const safeMessage = sanitizeErrorMessage(err, knownSecrets);
        if (err instanceof AioStreamsError) {
          throw new ProviderError(err.code, safeMessage, err.status);
        }
        throw new ProviderError('UPSTREAM_ERROR', safeMessage, 502);
      }
    },

    async testConnection(database, draft) {
      const clearManifest = draft?.clearSecrets?.includes('manifestUrl') ?? false;
      const draftUrl =
        typeof draft?.config?.manifestUrl === 'string' && draft.config.manifestUrl.trim().length > 0
          ? draft.config.manifestUrl.trim()
          : null;
      const savedUrl = clearManifest ? null : getRawSettings(database).aiostreamsManifestUrl;
      const targetUrl = draftUrl ?? savedUrl;

      if (!targetUrl) {
        return { ok: false, error: 'No AIOStreams manifest URL configured' };
      }

      const secrets = [...getKnownSecrets(database, config), targetUrl];
      try {
        const result = await aiostreamsService.testManifest(targetUrl, secrets);
        const details: Array<{ label: string; value: string }> = [];
        if (result.addonName) {
          details.push({ label: 'Addon Name', value: result.addonName });
        }
        if (result.version) {
          details.push({ label: 'Version', value: result.version });
        }
        if (result.hostHint) {
          details.push({ label: 'Host', value: result.hostHint });
        }
        if (result.resources && result.resources.length > 0) {
          details.push({ label: 'Resources', value: result.resources.join(', ') });
        }
        return {
          ok: true,
          message: result.addonName
            ? `Connected to ${result.addonName}`
            : 'Connected to AIOStreams addon',
          details,
        };
      } catch (err) {
        const safeError = sanitizeErrorMessage(err, secrets);
        return {
          ok: false,
          error: safeError || 'AIOStreams connection test failed',
        };
      }
    },
  };
}
