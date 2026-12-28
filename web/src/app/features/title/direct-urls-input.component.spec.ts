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
import { ApiService } from '../../core/api.service';
import type { FulfillmentProviderDTO, UrlProbeResponse } from '../../core/models';
import { DirectUrlsInputComponent } from './direct-urls-input.component';
import type { DirectUrlDraftEntry, ExternalSourceCandidate } from './external-fulfillment.utils';

function makeUrlPasteProvider(
  overrides: Partial<FulfillmentProviderDTO> = {},
): FulfillmentProviderDTO {
  return {
    id: 'direct_url',
    displayName: 'Direct URLs',
    shortLabel: 'Direct URL',
    description: 'Paste direct HTTP(S) links',
    icon: 'link',
    accentToken: 'amber',
    showBadge: true,
    order: 30,
    enabled: true,
    configured: true,
    uiKind: 'url_paste',
    retryStrategy: 'fresh_url_required',
    supportsTest: false,
    endpoints: {
      browse: null,
      probe: '/api/external/probe-urls',
      test: null,
    },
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

function createFlushingEffectScheduler() {
  const effects = new Set<{ run: () => void }>();
  return {
    add(e: { run: () => void }) {
      effects.add(e);
    },
    schedule() {},
    flush() {
      for (const e of [...effects]) {
        e.run();
      }
    },
    remove(e: { run: () => void }) {
      effects.delete(e);
    },
  };
}

interface InspectableDirectUrlsInput {
  supportsProbe: () => boolean;
  entries: () => DirectUrlDraftEntry[];
  onUrlsTextChange: (text: string) => void;
  probeUrls: () => Promise<void>;
  proceed: () => void;
}

describe('DirectUrlsInputComponent dynamic url_paste provider support (T03)', () => {
  it('uses provider.endpoints.probe, stamps custom provider.id on emitted candidates, and resets state on provider switch', async () => {
    const postCalls: Array<{ path: string; body: unknown }> = [];
    const emitted: ExternalSourceCandidate[][] = [];
    const effectScheduler = createFlushingEffectScheduler();

    const mockApi: Partial<ApiService> = {
      async post<T>(path: string, body?: unknown): Promise<T> {
        postCalls.push({ path, body });
        const items = (body as { items: Array<{ id: string }> }).items;
        const res: UrlProbeResponse = {
          results: items.map((item) => ({
            id: item.id,
            ok: true,
            filename: 'Custom.Show.S01E01.mp4',
            extension: '.mp4',
            sizeBytes: 900_000_000,
            contentType: 'video/mp4',
          })),
        };
        return res as T;
      },
    };

    const injector = createEnvironmentInjector(
      [
        { provide: ApiService, useValue: mockApi },
        { provide: ɵChangeDetectionScheduler, useValue: { notify: () => {}, runningTick: false } },
        { provide: ɵEffectScheduler, useValue: effectScheduler },
      ],
      null as unknown as EnvironmentInjector,
    );

    const instance = runInInjectionContext(injector, () => new DirectUrlsInputComponent());
    instance.proceedToMapper.subscribe((cands) => emitted.push(cands));

    const providerNode = (instance.provider as unknown as Record<symbol, unknown>)[SIGNAL];
    const customProvider = makeUrlPasteProvider({
      id: 'signed_links',
      displayName: 'Signed Links',
      shortLabel: 'Signed',
      endpoints: {
        browse: null,
        probe: '/api/providers/signed_links/probe',
        test: null,
      },
    });

    signalSetFn(providerNode as never, customProvider);
    effectScheduler.flush();

    const component = instance as unknown as InspectableDirectUrlsInput;
    expect(component.supportsProbe()).toBe(true);

    component.onUrlsTextChange('https://cdn.example.com/dl/98765?sig=abc');
    await component.probeUrls();

    expect(postCalls.length).toBe(1);
    expect(postCalls[0].path).toBe('/api/providers/signed_links/probe');
    expect(component.entries()[0].filename).toBe('Custom.Show.S01E01.mp4');

    component.proceed();
    expect(emitted.length).toBe(1);
    expect(emitted[0][0].sourceProvider).toBe('signed_links');
    expect(emitted[0][0].sourceUrl).toBe('https://cdn.example.com/dl/98765?sig=abc');

    // Switching to another url_paste provider without probe endpoint clears draft state and hides probe
    signalSetFn(
      providerNode as never,
      makeUrlPasteProvider({
        id: 'manual_links',
        displayName: 'Manual Links',
        endpoints: { browse: null, probe: null, test: null },
      }),
    );
    effectScheduler.flush();
    expect(component.entries().length).toBe(0);
    expect(component.supportsProbe()).toBe(false);
  });
});
