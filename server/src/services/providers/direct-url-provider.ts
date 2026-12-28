import { extractHostname } from '../url-resolver';
import type { FulfillmentProviderDefinition } from './types';

export function createDirectUrlProvider(): FulfillmentProviderDefinition {
  return {
    id: 'direct_url',
    displayName: 'Direct URLs',
    shortLabel: 'Direct URL',
    description:
      'Paste direct HTTP(S) media or subtitle links with optional custom headers and URL probing.',
    icon: 'link',
    accentToken: 'amber',
    showBadge: true,
    order: 30,
    uiKind: 'url_paste',
    retryStrategy: 'fresh_url_required',
    supportsTest: false,
    endpoints: {
      browse: null,
      probe: '/api/external/probe-urls',
      test: null,
    },
    configSchema: [],
    defaultEnabled: true,
    defaultSkipRedirectResolve: true,

    hostPacingKey(entry) {
      return entry.url ? extractHostname(entry.url) : null;
    },
  };
}
