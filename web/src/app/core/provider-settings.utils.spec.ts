import { describe, expect, it } from 'bun:test';
import type { FulfillmentProviderDTO } from './models';
import {
  buildProviderOverridesSummary,
  buildProviderTestPayload,
  buildProviderUpdatePayload,
  canTestProviderDraft,
  createProviderFormDraft,
  formatSpeedRateDisplay,
  getProviderStatusBadge,
  hasCustomProviderDownloadLimits,
  isProviderFieldSensitive,
  sortProvidersByOrder,
  validateProviderDraft,
  validateProviderTestDraft,
} from './provider-settings.utils';

function makeAioStreamsProvider(
  overrides: Partial<FulfillmentProviderDTO> = {},
): FulfillmentProviderDTO {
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
    enabled: true,
    configured: true,
    uiKind: 'stream_search',
    retryStrategy: 'auto_refetch_stream',
    supportsTest: true,
    endpoints: { browse: null, probe: null, test: '/api/providers/aiostreams/test' },
    configSchema: [
      {
        key: 'manifestUrl',
        label: 'Manifest URL',
        type: 'url',
        sensitive: true,
        requiredWhenEnabled: true,
        requiredForTest: true,
        maxLength: 2048,
      },
      {
        key: 'cachedOnlyDefault',
        label: 'Prefer Cached Streams by Default',
        type: 'boolean',
        defaultValue: true,
      },
    ],
    config: { cachedOnlyDefault: true },
    secretFields: { manifestUrl: { hasValue: true, hint: 'addon.example.com' } },
    downloadLimits: {
      maxConcurrentDownloads: null,
      maxSpeedLimit: null,
      perFileSpeedLimit: null,
      split: null,
    },
    ...overrides,
  };
}

function makeOpenListProvider(
  overrides: Partial<FulfillmentProviderDTO> = {},
): FulfillmentProviderDTO {
  return {
    id: 'openlist',
    displayName: 'OpenList',
    shortLabel: 'OpenList',
    description: 'Browse mounted cloud drives through OpenList.',
    icon: 'cloud',
    accentToken: 'teal',
    showBadge: true,
    order: 20,
    enabled: false,
    configured: false,
    uiKind: 'remote_browser',
    retryStrategy: 'auto_resolve_ref',
    supportsTest: true,
    endpoints: {
      browse: '/api/providers/openlist/list',
      probe: null,
      test: '/api/providers/openlist/test',
    },
    configSchema: [
      {
        key: 'url',
        label: 'Server URL',
        type: 'url',
        requiredWhenEnabled: true,
        requiredForTest: true,
        maxLength: 512,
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
      },
      {
        key: 'downloadMode',
        label: 'Download Mode',
        type: 'select',
        defaultValue: 'proxy',
        options: [
          { value: 'proxy', label: 'Proxy (/p/)' },
          { value: 'direct', label: 'Direct (raw_url)' },
        ],
      },
    ],
    config: { url: null, downloadMode: 'proxy' },
    secretFields: { token: { hasValue: false, hint: null } },
    downloadLimits: {
      maxConcurrentDownloads: null,
      maxSpeedLimit: null,
      perFileSpeedLimit: null,
      split: null,
    },
    ...overrides,
  };
}

function makeDirectUrlProvider(
  overrides: Partial<FulfillmentProviderDTO> = {},
): FulfillmentProviderDTO {
  return {
    id: 'direct_url',
    displayName: 'Direct URLs',
    shortLabel: 'Direct URL',
    description: 'Paste direct HTTP(S) media or subtitle links.',
    icon: 'link',
    accentToken: 'amber',
    showBadge: true,
    order: 30,
    enabled: true,
    configured: true,
    uiKind: 'url_paste',
    retryStrategy: 'fresh_url_required',
    supportsTest: false,
    endpoints: { browse: null, probe: '/api/external/probe-urls', test: null },
    configSchema: [],
    config: {},
    secretFields: {},
    downloadLimits: {
      maxConcurrentDownloads: null,
      maxSpeedLimit: null,
      perFileSpeedLimit: null,
      split: null,
    },
    ...overrides,
  };
}

describe('provider-settings.utils (T02)', () => {
  it('treats sensitive: true orthogonally to type so url + sensitive validates as HTTP(S) URL and stays write-only (V16)', () => {
    const provider = makeAioStreamsProvider();
    expect(isProviderFieldSensitive(provider.configSchema[0]!)).toBe(true);
    expect(isProviderFieldSensitive(provider.configSchema[1]!)).toBe(false);

    const draft = createProviderFormDraft(provider);
    expect(draft.values['manifestUrl']).toBe('');
    expect(draft.clearSecrets['manifestUrl']).toBe(false);
    expect(draft.values['cachedOnlyDefault']).toBe(true);

    // Stored secret satisfies requiredWhenEnabled and requiredForTest when blank and not cleared
    expect(validateProviderDraft(provider, draft)).toBeNull();
    expect(canTestProviderDraft(provider, draft)).toBe(true);
    expect(validateProviderTestDraft(provider, draft)).toBeNull();

    // Blank sensitive field is omitted from payload to preserve stored secret
    expect(buildProviderUpdatePayload(provider, draft)).toEqual({
      enabled: true,
      config: { cachedOnlyDefault: true },
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    });
    expect(buildProviderTestPayload(provider, draft)).toEqual({
      config: { cachedOnlyDefault: true },
    });

    // Invalid URL rejected even though field is sensitive
    draft.values['manifestUrl'] = 'ftp://addon.example.com/manifest.json';
    expect(validateProviderDraft(provider, draft)).toContain('http:// or https://');
    expect(validateProviderTestDraft(provider, draft)).toContain('http:// or https://');

    // Over-length value rejected by maxLength
    draft.values['manifestUrl'] = `https://addon.example.com/${'a'.repeat(2050)}`;
    expect(validateProviderDraft(provider, draft)).toContain('2048');
    expect(validateProviderTestDraft(provider, draft)).toContain('2048');

    // Valid replacement URL included in config without clearSecrets
    draft.values['manifestUrl'] = '  https://addon.example.com/secret/manifest.json  ';
    expect(validateProviderDraft(provider, draft)).toBeNull();
    expect(buildProviderUpdatePayload(provider, draft)).toEqual({
      enabled: true,
      config: {
        manifestUrl: 'https://addon.example.com/secret/manifest.json',
        cachedOnlyDefault: true,
      },
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    });
  });

  it('enforces requiredWhenEnabled, requiredForTest, and clearSecrets mutual exclusion cleanly', () => {
    const provider = makeAioStreamsProvider();
    const draft = createProviderFormDraft(provider);

    // Clearing the stored manifestUrl while enabled blocks save and disables test
    draft.clearSecrets['manifestUrl'] = true;
    expect(canTestProviderDraft(provider, draft)).toBe(false);
    expect(validateProviderTestDraft(provider, draft)).toContain('Manifest URL is required');
    expect(validateProviderDraft(provider, draft)).toContain('required when AIOStreams is enabled');

    // Disabling the provider allows clearing the stored secret cleanly
    draft.enabled = false;
    expect(validateProviderDraft(provider, draft)).toBeNull();
    expect(buildProviderUpdatePayload(provider, draft)).toEqual({
      enabled: false,
      config: { cachedOnlyDefault: true },
      clearSecrets: ['manifestUrl'],
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    });

    // Simultaneous value + clearSecrets is rejected
    draft.values['manifestUrl'] = 'https://addon.example.com/manifest.json';
    expect(validateProviderDraft(provider, draft)).toContain('Cannot replace and clear');
  });

  it('handles nullable limits, explicit perFileSpeedLimit "0" unlimited override, and custom speeds (D03/D04/V03)', () => {
    const provider = makeDirectUrlProvider({
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '20M',
        perFileSpeedLimit: '0',
        split: 4,
      },
    });

    const draft = createProviderFormDraft(provider);
    expect(draft.limits).toEqual({
      maxConcurrentDownloadsInput: '2',
      maxSpeedValue: 20,
      maxSpeedUnit: 'M',
      perFileSpeedMode: 'unlimited',
      perFileSpeedValue: 0,
      perFileSpeedUnit: 'M',
      splitInput: '4',
    });

    // Direct URL has empty configSchema so config is omitted
    expect(buildProviderUpdatePayload(provider, draft)).toEqual({
      enabled: true,
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '20M',
        perFileSpeedLimit: '0',
        split: 4,
      },
    });

    // Switching per-file speed to custom requires value >= 1
    draft.limits.perFileSpeedMode = 'custom';
    draft.limits.perFileSpeedValue = 0;
    expect(validateProviderDraft(provider, draft)).toContain('Per-file speed override');

    draft.limits.perFileSpeedValue = 512;
    draft.limits.perFileSpeedUnit = 'K';
    draft.limits.maxSpeedValue = 0;
    draft.limits.maxConcurrentDownloadsInput = '';
    draft.limits.splitInput = '';
    expect(validateProviderDraft(provider, draft)).toBeNull();
    expect(buildProviderUpdatePayload(provider, draft)).toEqual({
      enabled: true,
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: '512K',
        split: null,
      },
    });

    // Out-of-bounds concurrency / split fail validation
    draft.limits.maxConcurrentDownloadsInput = '17';
    expect(validateProviderDraft(provider, draft)).toContain('between 1 and 16');
    draft.limits.maxConcurrentDownloadsInput = '2';
    draft.limits.splitInput = '0';
    expect(validateProviderDraft(provider, draft)).toContain('between 1 and 16');
  });

  it('supports arbitrary synthetic 4th provider schemas (url, secret, text, boolean, select, number)', () => {
    const synthetic: FulfillmentProviderDTO = {
      id: 'webdav_vault',
      displayName: 'WebDAV Vault',
      shortLabel: 'WebDAV',
      description: 'Connect any WebDAV share.',
      icon: 'folder',
      accentToken: 'indigo',
      showBadge: true,
      order: 40,
      enabled: true,
      configured: false,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      supportsTest: true,
      endpoints: {
        browse: '/api/providers/webdav_vault/list',
        probe: null,
        test: '/api/providers/webdav_vault/test',
      },
      configSchema: [
        {
          key: 'endpoint',
          label: 'Endpoint URL',
          type: 'url',
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 512,
        },
        {
          key: 'apiKey',
          label: 'API Key',
          type: 'secret',
          sensitive: true,
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 256,
        },
        {
          key: 'rootFolder',
          label: 'Root Folder',
          type: 'text',
          defaultValue: '/media',
          maxLength: 128,
        },
        { key: 'verifyTls', label: 'Verify TLS', type: 'boolean', defaultValue: true },
        {
          key: 'region',
          label: 'Region',
          type: 'select',
          defaultValue: 'us',
          options: [
            { value: 'us', label: 'US East' },
            { value: 'eu', label: 'EU Central' },
          ],
        },
        { key: 'timeoutSec', label: 'Timeout (s)', type: 'number', defaultValue: 30 },
      ],
      config: {
        endpoint: null,
        rootFolder: '/media',
        verifyTls: true,
        region: 'us',
        timeoutSec: 30,
      },
      secretFields: { apiKey: { hasValue: false, hint: null } },
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    };

    const draft = createProviderFormDraft(synthetic);
    expect(draft.values).toEqual({
      endpoint: '',
      apiKey: '',
      rootFolder: '/media',
      verifyTls: true,
      region: 'us',
      timeoutSec: '30',
    });
    expect(canTestProviderDraft(synthetic, draft)).toBe(false);

    draft.values['endpoint'] = 'https://dav.example.com/files';
    draft.values['apiKey'] = 'secret-vault-key';
    draft.values['region'] = 'eu';
    draft.values['timeoutSec'] = '45';
    draft.limits.maxConcurrentDownloadsInput = '2';
    draft.limits.maxSpeedValue = 15;
    draft.limits.maxSpeedUnit = 'M';

    expect(canTestProviderDraft(synthetic, draft)).toBe(true);
    expect(validateProviderDraft(synthetic, draft)).toBeNull();
    expect(validateProviderTestDraft(synthetic, draft)).toBeNull();
    expect(buildProviderTestPayload(synthetic, draft)).toEqual({
      config: {
        endpoint: 'https://dav.example.com/files',
        apiKey: 'secret-vault-key',
        rootFolder: '/media',
        verifyTls: true,
        region: 'eu',
        timeoutSec: 45,
      },
    });
    expect(buildProviderUpdatePayload(synthetic, draft)).toEqual({
      enabled: true,
      config: {
        endpoint: 'https://dav.example.com/files',
        apiKey: 'secret-vault-key',
        rootFolder: '/media',
        verifyTls: true,
        region: 'eu',
        timeoutSec: 45,
      },
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '15M',
        perFileSpeedLimit: null,
        split: null,
      },
    });
  });

  it('computes status badges, provider ordering, and Per-Provider Overrides summary accurately', () => {
    const p1 = makeAioStreamsProvider({
      order: 10,
      enabled: true,
      configured: false,
      downloadLimits: {
        maxConcurrentDownloads: 2,
        maxSpeedLimit: '20M',
        perFileSpeedLimit: null,
        split: null,
      },
    });
    const p2 = makeOpenListProvider({
      order: 20,
      enabled: false,
      configured: false,
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: '0',
        perFileSpeedLimit: null,
        split: null,
      },
    });
    const p3 = makeDirectUrlProvider({
      order: 30,
      enabled: true,
      configured: true,
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: '0',
        split: 8,
      },
    });

    expect(getProviderStatusBadge(p1)).toEqual({ label: 'NEEDS SETUP', tone: 'needs_setup' });
    expect(getProviderStatusBadge(p2)).toEqual({ label: 'DISABLED', tone: 'disabled' });
    expect(getProviderStatusBadge(p3)).toEqual({ label: 'CONFIGURED', tone: 'configured' });

    expect(sortProvidersByOrder([p3, p1, p2]).map((p) => p.id)).toEqual([
      'aiostreams',
      'openlist',
      'direct_url',
    ]);

    expect(hasCustomProviderDownloadLimits(p1.downloadLimits)).toBe(true);
    expect(hasCustomProviderDownloadLimits(p2.downloadLimits)).toBe(false);
    expect(hasCustomProviderDownloadLimits(p3.downloadLimits)).toBe(true);

    expect(formatSpeedRateDisplay('20M')).toBe('20 MB/s');
    expect(formatSpeedRateDisplay('512K')).toBe('512 KB/s');
    expect(formatSpeedRateDisplay('0')).toBe('Unlimited');
    expect(formatSpeedRateDisplay(null)).toBe('Unlimited');

    const summary = buildProviderOverridesSummary([p3, p2, p1]);
    expect(summary).toEqual([
      {
        id: 'aiostreams',
        displayName: 'AIOStreams',
        shortLabel: 'AIOStreams',
        icon: 'sparkles',
        accentToken: 'cyan',
        enabled: true,
        configured: false,
        chips: ['Max 2 active', 'Total 20 MB/s'],
      },
      {
        id: 'direct_url',
        displayName: 'Direct URLs',
        shortLabel: 'Direct URL',
        icon: 'link',
        accentToken: 'amber',
        enabled: true,
        configured: true,
        chips: ['Per-file Unlimited', 'Split 8'],
      },
    ]);
  });
});
