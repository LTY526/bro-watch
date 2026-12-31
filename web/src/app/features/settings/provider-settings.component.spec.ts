import '@angular/compiler';
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
  ɵChangeDetectionScheduler,
  ɵEffectScheduler,
} from '@angular/core';
import { SIGNAL, signalSetFn } from '@angular/core/primitives/signals';
import { describe, expect, it } from 'bun:test';
import { ApiError, ApiService } from '../../core/api.service';
import type {
  FulfillmentProviderDTO,
  ProviderGlobalLimitsDTO,
  ProviderTestResult,
  UpdateProviderPayload,
  UpdateProviderResponse,
} from '../../core/models';
import type { ProviderFormDraft } from '../../core/provider-settings.utils';
import { ToastService } from '../../core/toast.service';
import { ProviderSettingsComponent } from './provider-settings.component';

interface InspectableProviderSettings {
  draft: () => ProviderFormDraft;
  error: () => string | null;
  saving: () => boolean;
  testing: () => boolean;
  testResult: () => ProviderTestResult | null;
  canTest: () => boolean;
  statusBadge: () => { label: string; tone: string };
  isClearPendingConfirm: (key: string) => boolean;
  isClearConfirmed: (key: string) => boolean;
  hydrateFromProvider: (provider: FulfillmentProviderDTO) => void;
  onEnabledChange: (enabled: boolean) => void;
  onTextFieldInput: (key: string, value: string) => void;
  onBooleanFieldChange: (key: string, value: boolean) => void;
  onSelectFieldChange: (key: string, value: string) => void;
  requestClearSecret: (key: string) => void;
  confirmClearSecret: (key: string) => void;
  cancelClearSecret: (key: string) => void;
  onMaxConcurrentInput: (value: string) => void;
  onSplitInput: (value: string) => void;
  onMaxSpeedValueInput: (value: number) => void;
  onMaxSpeedUnitChange: (unit: string) => void;
  onPerFileSpeedModeChange: (mode: string) => void;
  onPerFileSpeedValueInput: (value: number) => void;
  onPerFileSpeedUnitChange: (unit: string) => void;
  save: () => Promise<void>;
  testConnection: () => Promise<void>;
}

function createProviderHarness(options: {
  provider: FulfillmentProviderDTO;
  globalLimits?: ProviderGlobalLimitsDTO | null;
  putHandler?: (path: string, body: UpdateProviderPayload) => Promise<UpdateProviderResponse>;
  postHandler?: (path: string, body: unknown) => Promise<ProviderTestResult>;
}) {
  const putCalls: Array<{ path: string; body: UpdateProviderPayload }> = [];
  const postCalls: Array<{ path: string; body: unknown }> = [];
  const toastSuccesses: string[] = [];
  const toastErrors: string[] = [];
  const emittedUpdates: FulfillmentProviderDTO[] = [];
  let currentProvider = options.provider;

  const mockApi: Partial<ApiService> = {
    async put<T>(path: string, body: unknown): Promise<T> {
      const typedBody = body as UpdateProviderPayload;
      putCalls.push({ path, body: typedBody });
      if (options.putHandler) {
        const res = await options.putHandler(path, typedBody);
        currentProvider = res.provider;
        return res as T;
      }
      const nextSecretFields = { ...currentProvider.secretFields };
      for (const clearKey of typedBody.clearSecrets ?? []) {
        nextSecretFields[clearKey] = { hasValue: false, hint: null };
      }
      const nextConfig = { ...currentProvider.config };
      for (const field of currentProvider.configSchema) {
        const isSensitive = field.sensitive === true || field.type === 'secret';
        if (typedBody.config && field.key in typedBody.config) {
          if (isSensitive) {
            const raw = typedBody.config[field.key];
            if (typeof raw === 'string' && raw.trim().length > 0) {
              nextSecretFields[field.key] = {
                hasValue: true,
                hint: field.type === 'url' ? new URL(raw).host : null,
              };
            }
          } else {
            nextConfig[field.key] = typedBody.config[field.key] ?? null;
          }
        }
      }
      const nextEnabled = typedBody.enabled ?? currentProvider.enabled;
      const nextLimits = {
        ...currentProvider.downloadLimits,
        ...(typedBody.downloadLimits ?? {}),
      };
      const configured =
        nextEnabled &&
        currentProvider.configSchema.every((field) => {
          const mustHave = field.required === true || field.requiredWhenEnabled === true;
          if (!mustHave) return true;
          const isSensitive = field.sensitive === true || field.type === 'secret';
          if (isSensitive) {
            return nextSecretFields[field.key]?.hasValue === true;
          }
          const v = nextConfig[field.key];
          return v !== null && v !== undefined && String(v).trim().length > 0;
        });

      currentProvider = {
        ...currentProvider,
        enabled: nextEnabled,
        configured,
        config: nextConfig,
        secretFields: nextSecretFields,
        downloadLimits: nextLimits,
      };
      return { provider: currentProvider } as T;
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      postCalls.push({ path, body });
      if (options.postHandler) {
        return (await options.postHandler(path, body)) as T;
      }
      return { ok: true, message: 'Connected' } as T;
    },
  };

  const mockToast: Partial<ToastService> = {
    success: (msg: string) => {
      toastSuccesses.push(msg);
      return 1;
    },
    error: (msg: string) => {
      toastErrors.push(msg);
      return 1;
    },
    warning: () => 1,
    info: () => 1,
  };

  const injector = createEnvironmentInjector(
    [
      { provide: ApiService, useValue: mockApi },
      { provide: ToastService, useValue: mockToast },
      { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
      {
        provide: ɵEffectScheduler,
        useValue: { add: () => {}, schedule: () => {}, flush: () => {}, remove: () => {} },
      },
    ],
    null as unknown as EnvironmentInjector,
  );

  const instance = runInInjectionContext(injector, () => new ProviderSettingsComponent());
  const providerNode = (instance.provider as unknown as Record<symbol, unknown>)[SIGNAL];
  const globalLimitsNode = (instance.globalLimits as unknown as Record<symbol, unknown>)[SIGNAL];
  signalSetFn(providerNode as never, options.provider);
  signalSetFn(globalLimitsNode as never, options.globalLimits ?? null);

  instance.providerUpdated.subscribe((updated) => {
    emittedUpdates.push(updated);
    signalSetFn(providerNode as never, updated);
  });

  const component = instance as unknown as InspectableProviderSettings;
  component.hydrateFromProvider(options.provider);

  return { component, putCalls, postCalls, toastSuccesses, toastErrors, emittedUpdates };
}

describe('ProviderSettingsComponent (T02)', () => {
  it('handles AIOStreams write-only URL secret with two-step clear confirmation, URL validation, and Test Connection details[] (V16)', async () => {
    const aiostreams: FulfillmentProviderDTO = {
      id: 'aiostreams',
      displayName: 'AIOStreams',
      shortLabel: 'AIOStreams',
      description: 'Search cached debrid streams.',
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
    };

    const { component, putCalls, postCalls, emittedUpdates, toastSuccesses } =
      createProviderHarness({
        provider: aiostreams,
        postHandler: async () => ({
          ok: true,
          message: 'Connected to AIOStreams Pro',
          details: [
            { label: 'Addon Name', value: 'AIOStreams Pro' },
            { label: 'Version', value: '2.1.0' },
          ],
        }),
      });

    // Stored secret allows Test Connection without re-typing URL
    expect(component.canTest()).toBe(true);
    await component.testConnection();
    expect(postCalls.at(-1)).toEqual({
      path: '/api/providers/aiostreams/test',
      body: { config: { cachedOnlyDefault: true } },
    });
    expect(component.testResult()).toEqual({
      ok: true,
      message: 'Connected to AIOStreams Pro',
      details: [
        { label: 'Addon Name', value: 'AIOStreams Pro' },
        { label: 'Version', value: '2.1.0' },
      ],
    });

    // Invalid URL rejected client-side even though manifestUrl is write-only sensitive
    component.onTextFieldInput('manifestUrl', 'not-a-url');
    expect(component.testResult()).toBeNull();
    await component.save();
    expect(component.error()).toContain('http:// or https://');
    expect(putCalls.length).toBe(0);

    // Two-step clear confirmation arms clearSecrets cleanly and blocks test
    component.onTextFieldInput('manifestUrl', '');
    component.requestClearSecret('manifestUrl');
    expect(component.isClearPendingConfirm('manifestUrl')).toBe(true);
    expect(component.isClearConfirmed('manifestUrl')).toBe(false);

    component.confirmClearSecret('manifestUrl');
    expect(component.isClearPendingConfirm('manifestUrl')).toBe(false);
    expect(component.isClearConfirmed('manifestUrl')).toBe(true);
    expect(component.canTest()).toBe(false);

    // Disabling provider lets admin save cleared secret
    component.onEnabledChange(false);
    await component.save();
    expect(putCalls.at(-1)).toEqual({
      path: '/api/providers/aiostreams',
      body: {
        enabled: false,
        config: { cachedOnlyDefault: true },
        clearSecrets: ['manifestUrl'],
        downloadLimits: {
          maxConcurrentDownloads: null,
          maxSpeedLimit: null,
          perFileSpeedLimit: null,
          split: null,
        },
      },
    });
    expect(emittedUpdates.at(-1)?.secretFields['manifestUrl']?.hasValue).toBe(false);
    expect(component.isClearConfirmed('manifestUrl')).toBe(false);
    expect(toastSuccesses).toContain('AIOStreams settings saved');
  });

  it('renders, validates, tests, and saves a synthetic 4th provider (secret + select + supportsTest + downloadLimits) with zero component code changes', async () => {
    const syntheticFourthProvider: FulfillmentProviderDTO = {
      id: 'cloud_box',
      displayName: 'CloudBox Drive',
      shortLabel: 'CloudBox',
      description: 'Synthetic 4th provider for dynamic extensibility verification.',
      icon: 'folder',
      accentToken: 'indigo',
      showBadge: true,
      order: 40,
      enabled: false,
      configured: false,
      uiKind: 'remote_browser',
      retryStrategy: 'auto_resolve_ref',
      supportsTest: true,
      endpoints: {
        browse: '/api/providers/cloud_box/list',
        probe: null,
        test: '/api/providers/cloud_box/test',
      },
      configSchema: [
        {
          key: 'baseUrl',
          label: 'Base URL',
          type: 'url',
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 512,
        },
        {
          key: 'apiToken',
          label: 'API Token',
          type: 'secret',
          sensitive: true,
          requiredWhenEnabled: true,
          requiredForTest: true,
          maxLength: 256,
        },
        {
          key: 'transferMode',
          label: 'Transfer Mode',
          type: 'select',
          defaultValue: 'stream',
          options: [
            { value: 'stream', label: 'Stream Proxy', description: 'Proxy via CloudBox gateway.' },
            { value: 'signed', label: 'Signed URL', description: 'Use short-lived signed links.' },
          ],
        },
        {
          key: 'maxRetries',
          label: 'Max Retries',
          type: 'number',
          defaultValue: 3,
        },
      ],
      config: { baseUrl: null, transferMode: 'stream', maxRetries: 3 },
      secretFields: { apiToken: { hasValue: false, hint: null } },
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    };

    let testFailOnce = true;
    const { component, putCalls, postCalls, emittedUpdates, toastSuccesses } =
      createProviderHarness({
        provider: syntheticFourthProvider,
        globalLimits: {
          maxConcurrentDownloads: 4,
          downloadSpeedLimit: '50M',
          downloadPerFileSpeedLimit: '25M',
          downloadSplit: 16,
        },
        postHandler: async () => {
          if (testFailOnce) {
            testFailOnce = false;
            return { ok: false, error: 'Invalid CloudBox token' };
          }
          return {
            ok: true,
            message: 'Connected to CloudBox Drive (2 mounts)',
            details: [{ label: 'Region', value: 'eu-west' }],
            items: [
              { name: 'movies', path: '/movies' },
              { name: 'shows', path: '/shows' },
            ],
          };
        },
      });

    // Initially disabled and missing requiredForTest fields -> cannot test
    expect(component.statusBadge()).toEqual({ label: 'DISABLED', tone: 'disabled' });
    expect(component.canTest()).toBe(false);

    // Enabling without required fields fails validation without calling PUT
    component.onEnabledChange(true);
    await component.save();
    expect(component.error()).toContain('Base URL is required');
    expect(putCalls.length).toBe(0);

    // Fill dynamic schema fields (url + secret + select + number) + custom download limits
    component.onTextFieldInput('baseUrl', 'https://cloudbox.example.com');
    component.onTextFieldInput('apiToken', 'cb-secret-123');
    component.onSelectFieldChange('transferMode', 'signed');
    component.onTextFieldInput('maxRetries', '5');
    component.onMaxConcurrentInput('2');
    component.onMaxSpeedValueInput(20);
    component.onMaxSpeedUnitChange('M');
    component.onPerFileSpeedModeChange('custom');
    component.onPerFileSpeedValueInput(10);
    component.onPerFileSpeedUnitChange('M');
    component.onSplitInput('8');

    expect(component.canTest()).toBe(true);

    // First test returns HTTP 200 { ok: false, error }
    await component.testConnection();
    expect(postCalls.at(-1)).toEqual({
      path: '/api/providers/cloud_box/test',
      body: {
        config: {
          baseUrl: 'https://cloudbox.example.com',
          apiToken: 'cb-secret-123',
          transferMode: 'signed',
          maxRetries: 5,
        },
      },
    });
    expect(component.testResult()).toEqual({
      ok: false,
      error: 'Invalid CloudBox token',
    });

    // Second test succeeds with normalized details[] + items[]
    await component.testConnection();
    expect(component.testResult()?.ok).toBe(true);
    expect(component.testResult()?.items?.map((i) => i.path)).toEqual(['/movies', '/shows']);

    // Save sends exact PUT /api/providers/cloud_box payload and resets write-only secret input
    await component.save();
    expect(putCalls.at(-1)).toEqual({
      path: '/api/providers/cloud_box',
      body: {
        enabled: true,
        config: {
          baseUrl: 'https://cloudbox.example.com',
          apiToken: 'cb-secret-123',
          transferMode: 'signed',
          maxRetries: 5,
        },
        downloadLimits: {
          maxConcurrentDownloads: 2,
          maxSpeedLimit: '20M',
          perFileSpeedLimit: '10M',
          split: 8,
        },
      },
    });
    expect(emittedUpdates.length).toBe(1);
    expect(emittedUpdates[0]?.configured).toBe(true);
    expect(emittedUpdates[0]?.secretFields['apiToken']?.hasValue).toBe(true);
    expect(component.draft().values['apiToken']).toBe('');
    expect(toastSuccesses).toContain('CloudBox Drive settings saved');
  });

  it('captures thrown ApiError cleanly on Test Connection and handles Direct URLs without supportsTest', async () => {
    const directUrl: FulfillmentProviderDTO = {
      id: 'direct_url',
      displayName: 'Direct URLs',
      shortLabel: 'Direct URL',
      description: 'Paste direct HTTP(S) media links.',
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
    };

    const { component, putCalls } = createProviderHarness({ provider: directUrl });
    expect(component.canTest()).toBe(false);

    component.onPerFileSpeedModeChange('unlimited');
    component.onMaxConcurrentInput('3');
    await component.save();

    expect(putCalls.at(-1)).toEqual({
      path: '/api/providers/direct_url',
      body: {
        enabled: true,
        downloadLimits: {
          maxConcurrentDownloads: 3,
          maxSpeedLimit: null,
          perFileSpeedLimit: '0',
          split: null,
        },
      },
    });

    // Also verify thrown ApiError during testConnection on a testable provider
    const openlist: FulfillmentProviderDTO = {
      id: 'openlist',
      displayName: 'OpenList',
      shortLabel: 'OpenList',
      description: 'Browse OpenList.',
      icon: 'cloud',
      accentToken: 'teal',
      showBadge: true,
      order: 20,
      enabled: true,
      configured: true,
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
        },
      ],
      config: { url: 'http://192.168.1.50:5244' },
      secretFields: {},
      downloadLimits: {
        maxConcurrentDownloads: null,
        maxSpeedLimit: null,
        perFileSpeedLimit: null,
        split: null,
      },
    };
    const openlistHarness = createProviderHarness({
      provider: openlist,
      postHandler: async () => {
        throw new ApiError('Network unreachable', 0);
      },
    });

    await openlistHarness.component.testConnection();
    expect(openlistHarness.component.testing()).toBe(false);
    expect(openlistHarness.component.testResult()).toEqual({
      ok: false,
      error: 'Network unreachable',
    });
  });
});
