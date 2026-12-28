const REDACTED = '[REDACTED]';

const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:api_?key|token|access_token|auth|auth_key|key|secret|sig|sign|signature|password|pass|pwd|x-emby-token|x-mediabrowser-token|x-amz-signature|x-amz-credential|x-amz-security-token|x-oss-signature|x-oss-credential|x-oss-security-token)=)([^&\s'"#)\]}]+)/gi;

const URL_CREDENTIALS_PATTERN = /(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;

const MANIFEST_SECRET_PATH_PATTERN =
  /(https?:\/\/[^/\s]+)\/(?:[^/\s]+\/)+manifest\.json/gi;

const MEDIABROWSER_TOKEN_PATTERN = /(MediaBrowser\s+[^"'\r\n]*?\bToken=")([^"]+)(")/gi;

const HEADER_LINE_PATTERN =
  /(\b(?:Authorization|Proxy-Authorization|X-Emby-Token|X-MediaBrowser-Token|X-Api-Key|Api-Key|Cookie|Set-Cookie)\s*:\s*)([^\r\n]+)/gi;

const JSON_HEADER_PATTERN =
  /("(?:authorization|proxy-authorization|x-emby-token|x-mediabrowser-token|x-api-key|api-key|cookie|set-cookie)"\s*:\s*")([^"]+)(")/gi;

const URL_IN_TEXT_PATTERN = /https?:\/\/[^\s'"<>)\]}]+/gi;

const OPAQUE_SEGMENT_PATTERN = /^(?:[a-f0-9]{24,}|[A-Za-z0-9_-]{28,})$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecretFragments(knownSecrets?: Iterable<string | null | undefined>): string[] {
  if (!knownSecrets) return [];
  const fragments = new Set<string>();

  const add = (value: string | null | undefined) => {
    if (!value) return;
    const trimmed = value.trim();
    if (trimmed.length >= 4) {
      fragments.add(trimmed);
      try {
        const encoded = encodeURIComponent(trimmed);
        if (encoded.length >= 4 && encoded !== trimmed) {
          fragments.add(encoded);
        }
      } catch {
        // Ignore malformed surrogate sequences
      }
    }
  };

  for (const rawSecret of knownSecrets) {
    if (!rawSecret) continue;
    const trimmed = rawSecret.trim();
    if (trimmed.length < 4) continue;
    add(trimmed);

    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        add(parsed.password);
        if (parsed.username && parsed.password) {
          add(`${parsed.username}:${parsed.password}`);
        }

        if (parsed.pathname.endsWith('/manifest.json')) {
          const basePath = parsed.pathname.slice(0, -'/manifest.json'.length);
          if (basePath.length > 1) {
            add(`${parsed.origin}${basePath}`);
            add(basePath);
          }
        }

        for (const segment of parsed.pathname.split('/')) {
          if (
            segment.length >= 8 &&
            segment !== 'manifest.json' &&
            segment !== 'stream' &&
            segment !== 'movie' &&
            segment !== 'series'
          ) {
            add(segment);
          }
        }

        for (const [, paramValue] of parsed.searchParams.entries()) {
          add(paramValue);
        }
      }
    } catch {
      // Not a URL; literal matching handles it
    }
  }

  return Array.from(fragments).sort((a, b) => b.length - a.length);
}

function scrubOpaqueUrlPathTokens(text: string): string {
  return text.replace(URL_IN_TEXT_PATTERN, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      const segments = parsed.pathname.split('/');
      let changed = false;

      const nextSegments = segments.map((segment, idx) => {
        if (!segment || segment === REDACTED) return segment;
        // Preserve terminal filename with extension unless it has no extension and looks like a token
        const isLast = idx === segments.length - 1;
        if (isLast && /\.[a-z0-9]{2,5}$/i.test(segment)) {
          return segment;
        }
        if (OPAQUE_SEGMENT_PATTERN.test(segment)) {
          changed = true;
          return REDACTED;
        }
        return segment;
      });

      if (!changed) return rawUrl;
      const rebuiltPath = nextSegments.join('/');
      return `${parsed.origin}${rebuiltPath}${parsed.search}${parsed.hash}`;
    } catch {
      return rawUrl;
    }
  });
}

function coerceToText(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof Error) {
    return input.stack ?? input.message;
  }
  if (input === null || input === undefined) {
    return '';
  }
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

export function redactSecrets(
  input: unknown,
  knownSecrets?: Iterable<string | null | undefined>,
): string {
  let text = coerceToText(input);
  if (!text) return '';

  const fragments = collectSecretFragments(knownSecrets);
  for (const fragment of fragments) {
    text = text.replace(new RegExp(escapeRegExp(fragment), 'g'), REDACTED);
  }

  text = text.replace(URL_CREDENTIALS_PATTERN, `$1${REDACTED}@`);
  text = text.replace(MANIFEST_SECRET_PATH_PATTERN, `$1/${REDACTED}/manifest.json`);
  text = text.replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${REDACTED}`);
  text = text.replace(MEDIABROWSER_TOKEN_PATTERN, `$1${REDACTED}$3`);
  text = text.replace(JSON_HEADER_PATTERN, `$1${REDACTED}$3`);
  text = text.replace(HEADER_LINE_PATTERN, `$1${REDACTED}`);
  text = scrubOpaqueUrlPathTokens(text);

  return text;
}

export function sanitizeErrorMessage(
  input: unknown,
  knownSecrets?: Iterable<string | null | undefined>,
): string {
  const message = input instanceof Error ? input.message : coerceToText(input);
  return redactSecrets(message, knownSecrets);
}

export function maskManifestHost(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.host || null;
  } catch {
    return null;
  }
}
