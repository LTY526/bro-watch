import { maskManifestHost, redactSecrets, sanitizeErrorMessage } from '../security/redact';
import type { CatalogMediaType, FetchLike } from './cinemeta';
import { parseRetryAfterMs } from './url-resolver';

export const DEFAULT_AIOSTREAMS_TIMEOUT_MS = 25_000;
export const DEFAULT_AIOSTREAMS_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_BATCH_MATCH_CONCURRENCY = 2;
export const DEFAULT_AIOSTREAMS_MAX_RATE_LIMIT_RETRIES = 2;
export const DEFAULT_AIOSTREAMS_RATE_LIMIT_BASE_BACKOFF_MS = 1_500;
export const DEFAULT_AIOSTREAMS_RATE_LIMIT_MAX_BACKOFF_MS = 15_000;

export const MOVIE_STREMIO_ID_PATTERN = /^tt\d+$/;
export const SERIES_STREMIO_ID_PATTERN = /^tt\d+:\d+:\d+$/;

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

const RFC7230_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_HEADER_VALUE_PATTERN = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const ARCHIVE_EXTENSION_PATTERN = /\.(?:zip|rar|7z|tar|tgz|tar\.gz|gz|bz2|xz|r\d{2})$/i;
const MEDIA_FILENAME_PATTERN =
  /([^\r\n/\\:*?"<>|]+\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv|flv|mpg|mpeg|zip|rar|7z|tar|tgz|gz|bz2|xz|iso))/i;

const NON_RELEASE_GROUP_TOKENS = new Set([
  'dl',
  'rip',
  'ray',
  'bluray',
  'blu',
  'bdrip',
  'brrip',
  'web',
  'webrip',
  'hdtv',
  'hd',
  'ma',
  'ac3',
  'eac3',
  'ddp',
  'dd',
  'dts',
  'x',
  'es',
  'atmos',
  'truehd',
  'aac',
  'flac',
  'opus',
  'pcm',
  'lpcm',
  '264',
  '265',
  'x264',
  'x265',
  'h264',
  'h265',
  'hevc',
  'avc',
  'av1',
  'vp9',
  'hdr',
  'hdr10',
  'dv',
  'dovi',
  'hlg',
  '10bit',
  '8bit',
  'remux',
  'proper',
  'repack',
  'internal',
  'dubbed',
  'subbed',
  'unrated',
  'extended',
  'dc',
  'imax',
  'sdr',
  '2160p',
  '1080p',
  '720p',
  '480p',
  '4k',
  'uhd',
]);

export type CacheStatus = 'cached' | 'uncached' | 'unknown';

export type UnsupportedReason =
  'infoHash' | 'nzb' | 'youtube' | 'external' | 'archive' | 'error_row' | 'invalid_url' | null;

export type BatchConfidence = 'high' | 'medium' | 'none';

export type AioStreamsErrorCode =
  | 'INVALID_MANIFEST_URL'
  | 'NOT_CONFIGURED'
  | 'INVALID_STREAM_REQUEST'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_ERROR';

export class AioStreamsError extends Error {
  readonly status: 400 | 502;
  readonly code: AioStreamsErrorCode;

  constructor(status: 400 | 502, code: AioStreamsErrorCode, message: string) {
    super(message);
    this.name = 'AioStreamsError';
    this.status = status;
    this.code = code;
  }
}

export interface NormalizedManifest {
  manifestUrl: string;
  baseUrl: string;
  search: string;
  hostHint: string;
  buildStreamUrl: (type: CatalogMediaType, stremioId: string) => string;
}

export interface ManifestTestResult {
  ok: boolean;
  addonName?: string;
  version?: string;
  hostHint: string;
  resources?: string[];
  error?: string;
}

export interface SourceFingerprint {
  releaseGroup: string | null;
  resolution: string | null;
  codec: string | null;
  hdr: string[];
  audio: string[];
  sizeBytes: number | null;
  bingeGroup: string | null;
  filename: string | null;
  cacheStatus?: CacheStatus;
}

export interface ParsedStreamDTO {
  id: string;
  playable: boolean;
  unsupportedReason: UnsupportedReason;
  url: string | null;
  proxyHeaders: Record<string, string> | null;
  rejectedHeaders: string[];
  filename: string | null;
  sizeBytes: number | null;
  resolution: string | null;
  codec: string | null;
  hdr: string[];
  audio: string[];
  audioChannels: string[];
  languages: string[];
  subtitles: string[];
  releaseGroup: string | null;
  bingeGroup: string | null;
  cacheStatus: CacheStatus;
  addonName: string | null;
  rawName: string;
  rawDescription: string;
  sourceFingerprint: SourceFingerprint;
}

export interface BatchMatchRequest {
  imdbId: string;
  season: number;
  anchorEpisode: number;
  anchorFingerprint: SourceFingerprint;
  anchorBingeGroup?: string | null;
  targetEpisodes: number[];
  preferCached?: boolean;
}

export interface BatchMatchEpisodeResult {
  episode: number;
  confidence: BatchConfidence;
  matchedStream: ParsedStreamDTO | null;
  alternatives: ParsedStreamDTO[];
  error?: string;
}

export interface RetryMatchResult {
  confidence: BatchConfidence;
  matchedStream: ParsedStreamDTO | null;
  alternatives: ParsedStreamDTO[];
}

export interface AioStreamsServiceOptions {
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
  batchConcurrency?: number;
  maxRateLimitRetries?: number;
  rateLimitBaseBackoffMs?: number;
  rateLimitMaxBackoffMs?: number;
}

export interface FetchParsedStreamsOptions extends AioStreamsServiceOptions {
  knownSecrets?: Iterable<string | null | undefined>;
}

export interface RetryMatchParams {
  manifestUrl: string;
  type: CatalogMediaType;
  stremioId: string;
  fingerprint: SourceFingerprint;
  preferCached?: boolean;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
  knownSecrets?: Iterable<string | null | undefined>;
}

interface ParsedEpisodeInfo {
  seasons: number[];
  episodes: number[];
  isMultiEpisode: boolean;
  isCompleteSeasonPack: boolean;
}

interface RawStreamData {
  type?: unknown;
  error?: unknown;
  filename?: unknown;
  size?: unknown;
  bingeGroup?: unknown;
  cached?: unknown;
  addon?: unknown;
  requestHeaders?: unknown;
  proxyHeaders?: {
    request?: unknown;
  };
  service?: {
    id?: unknown;
    name?: unknown;
    shortName?: unknown;
    cached?: unknown;
  };
  parsedFile?: {
    resolution?: unknown;
    codec?: unknown;
    encode?: unknown;
    visualTags?: unknown;
    audioTags?: unknown;
    audioChannels?: unknown;
    languages?: unknown;
    subtitles?: unknown;
    subbed?: unknown;
    dubbed?: unknown;
    releaseGroup?: unknown;
    season?: unknown;
    seasons?: unknown;
    episode?: unknown;
    episodes?: unknown;
  };
  subtitles?: unknown;
}

interface RawStreamObject {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  url?: unknown;
  infoHash?: unknown;
  nzbUrl?: unknown;
  ytId?: unknown;
  externalUrl?: unknown;
  subtitles?: unknown;
  behaviorHints?: {
    filename?: unknown;
    videoSize?: unknown;
    bingeGroup?: unknown;
    proxyHeaders?: {
      request?: unknown;
    };
  };
  streamData?: RawStreamData;
}

const parsedEpisodeInfoMap = new WeakMap<ParsedStreamDTO, ParsedEpisodeInfo>();

export function validateStreamRequest(
  type: string,
  stremioId: string,
): {
  type: CatalogMediaType;
  stremioId: string;
} {
  if (type !== 'movie' && type !== 'series') {
    throw new AioStreamsError(400, 'INVALID_STREAM_REQUEST', 'Media type must be movie or series');
  }
  const trimmedId = stremioId.trim();
  if (type === 'movie' && !MOVIE_STREMIO_ID_PATTERN.test(trimmedId)) {
    throw new AioStreamsError(
      400,
      'INVALID_STREAM_REQUEST',
      'Movie stream ID must be a valid IMDb ID (tt...)',
    );
  }
  if (type === 'series' && !SERIES_STREMIO_ID_PATTERN.test(trimmedId)) {
    throw new AioStreamsError(
      400,
      'INVALID_STREAM_REQUEST',
      'Series stream ID must match <imdbId>:<season>:<episode>',
    );
  }
  return { type, stremioId: trimmedId };
}

export function normalizeManifestUrl(rawUrl: string): NormalizedManifest {
  if (typeof rawUrl !== 'string') {
    throw new AioStreamsError(400, 'INVALID_MANIFEST_URL', 'Manifest URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new AioStreamsError(400, 'INVALID_MANIFEST_URL', 'Manifest URL is empty or invalid');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AioStreamsError(400, 'INVALID_MANIFEST_URL', 'Manifest URL is not a valid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AioStreamsError(
      400,
      'INVALID_MANIFEST_URL',
      'Manifest URL must use http:// or https://',
    );
  }
  if (!parsed.hostname) {
    throw new AioStreamsError(400, 'INVALID_MANIFEST_URL', 'Manifest URL must include a host');
  }

  const hostHint = maskManifestHost(parsed.toString()) ?? parsed.host;
  const authPrefix =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : '';
  const originWithAuth = `${parsed.protocol}//${authPrefix}${parsed.host}`;

  let basePath = parsed.pathname;
  if (/\/manifest\.json$/i.test(basePath)) {
    basePath = basePath.slice(0, -'/manifest.json'.length);
  }
  basePath = basePath.replace(/\/+$/, '');

  const search = parsed.search;
  const baseUrl = `${originWithAuth}${basePath}`;
  const manifestUrl = `${baseUrl}/manifest.json${search}`;

  return {
    manifestUrl,
    baseUrl,
    search,
    hostHint,
    buildStreamUrl: (type: CatalogMediaType, stremioId: string): string => {
      const validated = validateStreamRequest(type, stremioId);
      return `${baseUrl}/stream/${validated.type}/${validated.stremioId}.json${search}`;
    },
  };
}

export function sanitizeProxyHeaders(rawHeaders: unknown): {
  headers: Record<string, string>;
  rejectedHeaders: string[];
} {
  const headers: Record<string, string> = {};
  const rejectedHeaders: string[] = [];

  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return { headers, rejectedHeaders };
  }

  for (const [rawName, rawValue] of Object.entries(rawHeaders as Record<string, unknown>)) {
    const name = rawName.trim();
    const lowerName = name.toLowerCase();

    if (!name || !RFC7230_HEADER_NAME_PATTERN.test(name) || HOP_BY_HOP_HEADERS.has(lowerName)) {
      rejectedHeaders.push(rawName);
      continue;
    }

    if (
      typeof rawValue !== 'string' ||
      rawValue.length > 8192 ||
      UNSAFE_HEADER_VALUE_PATTERN.test(rawValue)
    ) {
      rejectedHeaders.push(name);
      continue;
    }

    headers[name] = rawValue.trim();
  }

  return { headers, rejectedHeaders };
}

function validateDirectHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeResolution(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  if (/\b(?:2160p|4k|uhd)\b/.test(lower)) return '2160p';
  if (/\b1080[pi]\b/.test(lower)) return '1080p';
  if (/\b720p\b/.test(lower)) return '720p';
  if (/\b576p\b/.test(lower)) return '576p';
  if (/\b480p\b/.test(lower)) return '480p';
  if (/\b360p\b/.test(lower)) return '360p';
  return null;
}

function normalizeCodec(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  if (/\b(?:hevc|h\.?265|x265)\b/.test(lower)) return 'hevc';
  if (/\b(?:avc|h\.?264|x264)\b/.test(lower)) return 'avc';
  if (/\bav1\b/.test(lower)) return 'av1';
  if (/\bvp9\b/.test(lower)) return 'vp9';
  if (/\b(?:mpeg-?2|mpg2)\b/.test(lower)) return 'mpeg2';
  if (/\bvc-?1\b/.test(lower)) return 'vc1';
  if (/\b(?:xvid|divx)\b/.test(lower)) return 'xvid';
  return null;
}

function extractHdrTags(input: string | string[]): string[] {
  const joined = Array.isArray(input) ? input.join(' ') : input;
  const found = new Set<string>();

  if (/\b(?:dolby[\s._-]*vision|dovi|dv)\b/i.test(joined)) {
    found.add('DV');
  }
  if (/hdr10\+/i.test(joined)) {
    found.add('HDR10+');
  } else if (/\bhdr10\b/i.test(joined)) {
    found.add('HDR10');
  } else if (/\bhdr\b/i.test(joined)) {
    found.add('HDR');
  }
  if (/\bhlg\b/i.test(joined)) {
    found.add('HLG');
  }

  const order = ['DV', 'HDR10+', 'HDR10', 'HDR', 'HLG'];
  return order.filter((tag) => found.has(tag));
}

function extractAudioTags(input: string | string[]): string[] {
  const joined = Array.isArray(input) ? input.join(' ') : input;
  const found = new Set<string>();

  if (/\batmos\b/i.test(joined)) found.add('Atmos');
  if (/\btruehd\b/i.test(joined)) found.add('TrueHD');
  if (/\bdts[\s._-]*hd[\s._-]*ma\b/i.test(joined)) {
    found.add('DTS-HD MA');
  } else if (/\bdts[\s:._-]*x\b/i.test(joined)) {
    found.add('DTS-X');
  } else if (/\bdts\b/i.test(joined)) {
    found.add('DTS');
  }

  if (/(?:\bddp\d|\bdd\+|\be-?ac-?3\b|\bddp\b)/i.test(joined)) {
    found.add('DD+');
  } else if (/(?:\bac-?3\b|\bdd[\s._-]?(?:5\.1|2\.0|7\.1)\b|\bdd\b)/i.test(joined)) {
    found.add('DD');
  }

  if (/\bflac\b/i.test(joined)) found.add('FLAC');
  if (/\bopus\b/i.test(joined)) found.add('Opus');
  if (/\baac\b/i.test(joined)) found.add('AAC');
  if (/\bl?pcm\b/i.test(joined)) found.add('PCM');

  const order = [
    'Atmos',
    'TrueHD',
    'DTS-HD MA',
    'DTS-X',
    'DTS',
    'DD+',
    'DD',
    'FLAC',
    'Opus',
    'AAC',
    'PCM',
  ];
  return order.filter((tag) => found.has(tag));
}

function extractAudioChannels(input: string | string[]): string[] {
  const joined = Array.isArray(input) ? input.join(' ') : input;
  const found = new Set<string>();

  const matches = joined.matchAll(/(?:^|[^0-9.])([1-9]\.[01])(?:ch)?(?=$|[^0-9.])/gi);
  for (const m of matches) {
    const ch = m[1];
    if (
      ch === '7.1' ||
      ch === '6.1' ||
      ch === '5.1' ||
      ch === '2.1' ||
      ch === '2.0' ||
      ch === '1.0'
    ) {
      found.add(ch);
    }
  }
  // Compact audio+channel tokens like DDP5.1, DD5.1, AAC2.0, AC3.5.1, EAC3.5.1, DTS5.1, TrueHD7.1
  const compactMatches = joined.matchAll(
    /\b(?:ddp|dd\+?|e-?ac-?3|ac-?3|aac|dts(?:-?hd)?|truehd|flac|opus|lpcm|pcm)[._\s-]*([1-9]\.[01])\b/gi,
  );
  for (const m of compactMatches) {
    const ch = m[1];
    if (
      ch === '7.1' ||
      ch === '6.1' ||
      ch === '5.1' ||
      ch === '2.1' ||
      ch === '2.0' ||
      ch === '1.0'
    ) {
      found.add(ch);
    }
  }
  // Explicit channel labels like 6ch / 8ch / 2ch
  if (/\b8ch\b/i.test(joined)) found.add('7.1');
  if (/\b6ch\b/i.test(joined)) found.add('5.1');
  if (/\b2ch\b/i.test(joined)) found.add('2.0');
  if (/\bmono\b/i.test(joined)) found.add('1.0');

  const order = ['7.1', '6.1', '5.1', '2.1', '2.0', '1.0'];
  return order.filter((ch) => found.has(ch));
}

const FLAG_TO_LANGUAGE: ReadonlyArray<[string, string]> = [
  ['🇺🇸', 'English'],
  ['🇬🇧', 'English'],
  ['🇦🇺', 'English'],
  ['🇨🇦', 'English'],
  ['🇯🇵', 'Japanese'],
  ['🇰🇷', 'Korean'],
  ['🇨🇳', 'Chinese'],
  ['🇹🇼', 'Chinese'],
  ['🇭🇰', 'Cantonese'],
  ['🇫🇷', 'French'],
  ['🇪🇸', 'Spanish'],
  ['🇲🇽', 'Spanish'],
  ['🇩🇪', 'German'],
  ['🇮🇹', 'Italian'],
  ['🇵🇹', 'Portuguese'],
  ['🇧🇷', 'Portuguese'],
  ['🇷🇺', 'Russian'],
  ['🇮🇳', 'Hindi'],
  ['🇹🇭', 'Thai'],
  ['🇻🇳', 'Vietnamese'],
  ['🇮🇩', 'Indonesian'],
  ['🇵🇱', 'Polish'],
  ['🇳🇱', 'Dutch'],
  ['🇸🇪', 'Swedish'],
  ['🇳🇴', 'Norwegian'],
  ['🇩🇰', 'Danish'],
  ['🇫🇮', 'Finnish'],
  ['🇹🇷', 'Turkish'],
  ['🇸🇦', 'Arabic'],
  ['🇺🇦', 'Ukrainian'],
  ['🇨🇿', 'Czech'],
  ['🇭🇺', 'Hungarian'],
  ['🇬🇷', 'Greek'],
  ['🇮🇱', 'Hebrew'],
  ['🇷🇴', 'Romanian'],
  ['🇲🇾', 'Malay'],
];

const LANGUAGE_NAME_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bdual[\s._-]*audio\b/i, 'Dual Audio'],
  [/\bmulti(?:[\s._-]*audio)?\b/i, 'Multi'],
  [/\benglish\b/i, 'English'],
  [/\bjapanese\b/i, 'Japanese'],
  [/\bkorean\b/i, 'Korean'],
  [/\bcantonese\b/i, 'Cantonese'],
  [/\bmandarin\b/i, 'Mandarin'],
  [/\bchinese\b/i, 'Chinese'],
  [/\bfrench\b/i, 'French'],
  [/\bspanish\b|\blatino\b|\bcastellano\b/i, 'Spanish'],
  [/\bgerman\b/i, 'German'],
  [/\bitalian\b/i, 'Italian'],
  [/\bportuguese\b/i, 'Portuguese'],
  [/\brussian\b/i, 'Russian'],
  [/\bhindi\b/i, 'Hindi'],
  [/\bthai\b/i, 'Thai'],
  [/\bvietnamese\b/i, 'Vietnamese'],
  [/\bindonesian\b/i, 'Indonesian'],
  [/\bpolish\b/i, 'Polish'],
  [/\bdutch\b/i, 'Dutch'],
  [/\bswedish\b/i, 'Swedish'],
  [/\bnorwegian\b/i, 'Norwegian'],
  [/\bdanish\b/i, 'Danish'],
  [/\bfinnish\b/i, 'Finnish'],
  [/\bturkish\b/i, 'Turkish'],
  [/\barabic\b/i, 'Arabic'],
  [/\bukrainian\b/i, 'Ukrainian'],
  [/\bczech\b/i, 'Czech'],
  [/\bhungarian\b/i, 'Hungarian'],
  [/\bgreek\b/i, 'Greek'],
  [/\bhebrew\b/i, 'Hebrew'],
  [/\bromanian\b/i, 'Romanian'],
  [/\bmalay\b/i, 'Malay'],
];

const LANGUAGE_CODE_MAP: Record<string, string> = {
  en: 'English',
  eng: 'English',
  ja: 'Japanese',
  jpn: 'Japanese',
  jap: 'Japanese',
  ko: 'Korean',
  kor: 'Korean',
  zh: 'Chinese',
  chi: 'Chinese',
  zho: 'Chinese',
  chs: 'Chinese',
  cht: 'Chinese',
  yue: 'Cantonese',
  cmn: 'Mandarin',
  fr: 'French',
  fre: 'French',
  fra: 'French',
  vff: 'French',
  vfq: 'French',
  truefrench: 'French',
  es: 'Spanish',
  spa: 'Spanish',
  esp: 'Spanish',
  lat: 'Spanish',
  de: 'German',
  ger: 'German',
  deu: 'German',
  it: 'Italian',
  ita: 'Italian',
  pt: 'Portuguese',
  por: 'Portuguese',
  ru: 'Russian',
  rus: 'Russian',
  hi: 'Hindi',
  hin: 'Hindi',
  th: 'Thai',
  tha: 'Thai',
  vi: 'Vietnamese',
  vie: 'Vietnamese',
  id: 'Indonesian',
  ind: 'Indonesian',
  pl: 'Polish',
  pol: 'Polish',
  nl: 'Dutch',
  dut: 'Dutch',
  nld: 'Dutch',
  sv: 'Swedish',
  swe: 'Swedish',
  no: 'Norwegian',
  nor: 'Norwegian',
  da: 'Danish',
  dan: 'Danish',
  fi: 'Finnish',
  fin: 'Finnish',
  tr: 'Turkish',
  tur: 'Turkish',
  ar: 'Arabic',
  ara: 'Arabic',
  uk: 'Ukrainian',
  ukr: 'Ukrainian',
  cs: 'Czech',
  cze: 'Czech',
  hu: 'Hungarian',
  hun: 'Hungarian',
  el: 'Greek',
  gre: 'Greek',
  he: 'Hebrew',
  heb: 'Hebrew',
  ro: 'Romanian',
  rum: 'Romanian',
  ms: 'Malay',
  may: 'Malay',
  multi: 'Multi',
  dual: 'Dual Audio',
};

function normalizeLanguageLabel(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (const [flag, lang] of FLAG_TO_LANGUAGE) {
    if (trimmed.includes(flag)) return lang;
  }
  const lower = trimmed.toLowerCase();
  if (LANGUAGE_CODE_MAP[lower]) {
    return LANGUAGE_CODE_MAP[lower]!;
  }
  for (const [pattern, label] of LANGUAGE_NAME_PATTERNS) {
    if (pattern.test(trimmed)) return label;
  }
  if (/^[A-Za-z][A-Za-z\s-]{1,20}$/.test(trimmed)) {
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  }
  return null;
}

function extractLanguagesFromText(text: string): string[] {
  const found = new Set<string>();
  if (!text) return [];

  for (const [flag, lang] of FLAG_TO_LANGUAGE) {
    if (text.includes(flag)) {
      found.add(lang);
    }
  }
  if (text.includes('🌐')) {
    found.add('Multi');
  }

  for (const [pattern, label] of LANGUAGE_NAME_PATTERNS) {
    if (pattern.test(text)) {
      found.add(label);
    }
  }

  // Common release-tag language codes (e.g. .ENG., .JPN., .KOR., .CHI., .FRE., .GER., .ITA., .SPA., .RUS., .HIN.)
  const codePattern =
    /(?:^|[.\s_\-\[\(])(ENG|JPN|JAP|KOR|CHI|CHS|CHT|FRE|FRA|VFF|VFQ|TRUEFRENCH|SPA|ESP|GER|ITA|POR|RUS|HIN|THA|VIE|POL|DUT|SWE|NOR|DAN|FIN|TUR|ARA|UKR|CZE|HUN|GRE|HEB|RUM|YUE|CMN)(?=$|[.\s_\-\]\)])/g;
  for (const match of text.matchAll(codePattern)) {
    const code = match[1]?.toLowerCase();
    if (code && LANGUAGE_CODE_MAP[code]) {
      found.add(LANGUAGE_CODE_MAP[code]!);
    }
  }

  return Array.from(found);
}

function extractStructuredLanguages(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const found = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const label = normalizeLanguageLabel(item);
    if (label) found.add(label);
  }
  return Array.from(found);
}

function extractSubtitles(
  raw: RawStreamObject,
  streamData: RawStreamData | undefined,
  text: string,
): string[] {
  const found = new Set<string>();

  // 1. Structured Stremio / AIOStreams subtitle arrays
  const subtitleSources: unknown[] = [
    raw.subtitles,
    streamData?.subtitles,
    streamData?.parsedFile?.subtitles,
  ];
  for (const src of subtitleSources) {
    if (!Array.isArray(src)) continue;
    for (const entry of src) {
      if (typeof entry === 'string') {
        const label = normalizeLanguageLabel(entry) ?? entry.trim();
        if (label) found.add(label);
      } else if (entry && typeof entry === 'object') {
        const obj = entry as { lang?: unknown; language?: unknown; name?: unknown };
        const rawLang =
          typeof obj.lang === 'string'
            ? obj.lang
            : typeof obj.language === 'string'
              ? obj.language
              : typeof obj.name === 'string'
                ? obj.name
                : null;
        if (rawLang) {
          const label = normalizeLanguageLabel(rawLang) ?? rawLang.trim();
          if (label) found.add(label);
        }
      }
    }
  }

  // 2. Explicit subtitle lines in rawDescription (e.g. "💬 English, Chinese", "Subtitles: EN, ZH", "Subs: ...")
  for (const rawLine of text.split(/\r?\n/)) {
    const subLineMatch = rawLine.match(/(?:💬|📝|\bsubtitles?\b|\bsubs\b)\s*[:\-–]?\s*(.+)$/iu);
    if (subLineMatch?.[1]) {
      const rest = subLineMatch[1].trim();
      for (const [flag, lang] of FLAG_TO_LANGUAGE) {
        if (rest.includes(flag)) found.add(lang);
      }
      const tokens = rest
        .split(/[,/|•·+]+/)
        .map((t) => t.replace(/[()\[\]]/g, '').trim())
        .filter((t) => t.length > 0 && t.length <= 24);
      for (const token of tokens) {
        const lower = token.toLowerCase();
        if (LANGUAGE_CODE_MAP[lower]) {
          found.add(LANGUAGE_CODE_MAP[lower]!);
          continue;
        }
        for (const [pattern, label] of LANGUAGE_NAME_PATTERNS) {
          if (pattern.test(token)) {
            found.add(label);
            break;
          }
        }
      }
    }
  }

  // 3. Common filename / tag indicators
  if (/\bmulti[\s._-]*subs?\b|\bmsubs?\b/i.test(text)) {
    found.add('Multi-Sub');
  }
  if (/\b(?:eng[\s._-]*subs?|esubs?)\b/i.test(text)) {
    found.add('English');
  }
  if (/\b(?:chs|cht|chinese[\s._-]*subs?)\b/i.test(text)) {
    found.add('Chinese');
  }
  if (/\bhard[\s._-]*subs?\b/i.test(text)) {
    found.add('Hardsub');
  } else if (/\bsoft[\s._-]*subs?\b/i.test(text)) {
    found.add('Softsub');
  }
  if (/\bsdh\b/i.test(text)) {
    found.add('SDH');
  }
  if (streamData?.parsedFile?.subbed === true || /\bsubbed\b/i.test(text)) {
    if (found.size === 0) found.add('Subbed');
  } else if (/(?:^|[.\s_\-\[\(+])subs?(?=$|[.\s_\-\]\)])/i.test(text) && found.size === 0) {
    found.add('Subs');
  }

  return Array.from(found);
}

function extractSizeBytesFromText(text: string): number | null {
  const match = text.match(/\b(\d+(?:\.\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB)\b/i);
  if (!match?.[1] || !match[2]) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;

  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    tib: 1024 ** 4,
    tb: 1000 ** 4,
    gib: 1024 ** 3,
    gb: 1000 ** 3,
    mib: 1024 ** 2,
    mb: 1000 ** 2,
    kib: 1024,
    kb: 1000,
  };
  const multiplier = multipliers[unit];
  return multiplier ? Math.round(numeric * multiplier) : null;
}

function extractFilenameFromText(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^(?:ℹ️|⚠️|[📄📁🎬🎥💾⚡⏳✅❌\s])+/u, '').trim();
    const match = cleaned.match(MEDIA_FILENAME_PATTERN);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function extractReleaseGroupFromFilename(filename: string | null): string | null {
  if (!filename) return null;
  const withoutExt = filename.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  if (!withoutExt) return null;

  // Trailing -GROUP pattern (release group suffix)
  const trailingMatch = withoutExt.match(/-([A-Za-z0-9][A-Za-z0-9._]{0,23})(?:\s*\[[^\]]+\])?$/);
  if (trailingMatch?.[1]) {
    const candidate = trailingMatch[1].replace(/[._]+$/, '');
    if (
      candidate.length >= 2 &&
      !NON_RELEASE_GROUP_TOKENS.has(candidate.toLowerCase()) &&
      !/^\d+$/.test(candidate)
    ) {
      return candidate;
    }
  }

  // Leading [Group] pattern (common in anime naming)
  const leadingMatch = withoutExt.match(/^\[([A-Za-z0-9][A-Za-z0-9._-]{1,23})\]/);
  if (leadingMatch?.[1]) {
    const candidate = leadingMatch[1].trim();
    if (!NON_RELEASE_GROUP_TOKENS.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  return null;
}

function detectCacheStatus(
  streamData: RawStreamData | undefined,
  combinedText: string,
): CacheStatus {
  if (typeof streamData?.service?.cached === 'boolean') {
    return streamData.service.cached ? 'cached' : 'uncached';
  }
  if (typeof streamData?.cached === 'boolean') {
    return streamData.cached ? 'cached' : 'uncached';
  }

  // Check explicit uncached indicators first so explicit "Uncached" takes precedence over generic icons
  if (
    /(?:⏳|⌛|❌|⬇️|🕒|\buncached\b|\bnot\s+cached\b|\bdownload\s+required\b|\[[A-Z]{2,4}-\]|\[-\])/iu.test(
      combinedText,
    )
  ) {
    return 'uncached';
  }

  if (/(?:⚡|✅|🟢|\bcached\b|\[[A-Z]{2,4}\+\]|\[\+\])/iu.test(combinedText)) {
    return 'cached';
  }

  return 'unknown';
}

function parseNonNegNumberArray(value: unknown): number[] {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return [value];
  }
  if (Array.isArray(value)) {
    const out: number[] = [];
    for (const item of value) {
      if (typeof item === 'number' && Number.isInteger(item) && item >= 0) {
        out.push(item);
      }
    }
    return out;
  }
  return [];
}

function extractEpisodeInfoFromText(text: string): ParsedEpisodeInfo {
  const seasons = new Set<number>();
  const episodes = new Set<number>();
  let isMultiEpisode = false;
  let isCompleteSeasonPack = false;

  if (!text) {
    return { seasons: [], episodes: [], isMultiEpisode: false, isCompleteSeasonPack: false };
  }

  // Multi-episode dash/tilde range: S01E01-E02, S01E01-02, S01E01~E04
  const rangePattern = /\bS(\d{1,2})E(\d{1,3})\s*[-–~]\s*E?(\d{1,3})\b/gi;
  for (const match of text.matchAll(rangePattern)) {
    const s = Number(match[1]);
    const e1 = Number(match[2]);
    const e2 = Number(match[3]);
    if (Number.isInteger(s)) seasons.add(s);
    if (Number.isInteger(e1)) episodes.add(e1);
    if (Number.isInteger(e2)) episodes.add(e2);
    if (e2 !== e1) isMultiEpisode = true;
  }

  // Concatenated multi-episode: S01E01E02, S01E01E02E03
  const concatPattern = /\bS(\d{1,2})((?:E\d{1,3}){2,})\b/gi;
  for (const match of text.matchAll(concatPattern)) {
    const s = Number(match[1]);
    if (Number.isInteger(s)) seasons.add(s);
    const epTokens = match[2]?.match(/E(\d{1,3})/gi) ?? [];
    for (const tok of epTokens) {
      const epNum = Number(tok.slice(1));
      if (Number.isInteger(epNum)) episodes.add(epNum);
    }
    if (epTokens.length > 1) isMultiEpisode = true;
  }

  // Multi-episode NxMM-MM pattern: 1x01-02, 1x01-1x02
  const nxRangePattern = /\b(\d{1,2})x(\d{1,3})\s*[-–~]\s*(?:\d{1,2}x)?(\d{1,3})\b/gi;
  for (const match of text.matchAll(nxRangePattern)) {
    const s = Number(match[1]);
    const e1 = Number(match[2]);
    const e2 = Number(match[3]);
    if (Number.isInteger(s)) seasons.add(s);
    if (Number.isInteger(e1)) episodes.add(e1);
    if (Number.isInteger(e2)) episodes.add(e2);
    if (e2 !== e1) isMultiEpisode = true;
  }

  // Multi-season range: S01-S03
  if (/\bS(\d{1,2})\s*[-–~]\s*S(\d{1,2})\b/i.test(text)) {
    isMultiEpisode = true;
    isCompleteSeasonPack = true;
  }

  // Single episode markers: S01E02
  const singlePattern = /\bS(\d{1,2})E(\d{1,3})\b/gi;
  for (const match of text.matchAll(singlePattern)) {
    const s = Number(match[1]);
    const e = Number(match[2]);
    if (Number.isInteger(s)) seasons.add(s);
    if (Number.isInteger(e)) episodes.add(e);
  }

  // Single NxMM pattern: 1x02
  const singleNxPattern = /\b(\d{1,2})x(\d{1,3})\b/gi;
  for (const match of text.matchAll(singleNxPattern)) {
    const s = Number(match[1]);
    const e = Number(match[2]);
    if (Number.isInteger(s)) seasons.add(s);
    if (Number.isInteger(e)) episodes.add(e);
  }

  if (
    episodes.size === 0 &&
    /\b(?:complete\s+season|season\s+\d+\s+complete|s\d{1,2}\s+complete)\b/i.test(text)
  ) {
    isCompleteSeasonPack = true;
  }

  if (episodes.size > 1 || seasons.size > 1) {
    isMultiEpisode = true;
  }

  return {
    seasons: Array.from(seasons),
    episodes: Array.from(episodes),
    isMultiEpisode,
    isCompleteSeasonPack,
  };
}

function buildParsedEpisodeInfo(
  streamData: RawStreamData | undefined,
  filename: string | null,
  rawName: string,
  rawDescription: string,
): ParsedEpisodeInfo {
  const pf = streamData?.parsedFile;
  const structuredSeasons = new Set<number>([
    ...parseNonNegNumberArray(pf?.season),
    ...parseNonNegNumberArray(pf?.seasons),
  ]);
  const structuredEpisodes = new Set<number>([
    ...parseNonNegNumberArray(pf?.episode),
    ...parseNonNegNumberArray(pf?.episodes),
  ]);

  // Also parse filename (or fallback to description/name) to catch ranges like S01E01-E02 even if parsedFile only listed first ep
  const textInfo = extractEpisodeInfoFromText(filename ?? `${rawName}\n${rawDescription}`);

  for (const s of textInfo.seasons) structuredSeasons.add(s);
  for (const e of textInfo.episodes) structuredEpisodes.add(e);

  const seasons = Array.from(structuredSeasons);
  const episodes = Array.from(structuredEpisodes);
  const isMultiEpisode = textInfo.isMultiEpisode || episodes.length > 1 || seasons.length > 1;

  return {
    seasons,
    episodes,
    isMultiEpisode,
    isCompleteSeasonPack: textInfo.isCompleteSeasonPack && episodes.length === 0,
  };
}

function getEpisodeInfoForStream(stream: ParsedStreamDTO): ParsedEpisodeInfo {
  const cached = parsedEpisodeInfoMap.get(stream);
  if (cached) return cached;
  return extractEpisodeInfoFromText(
    stream.filename ?? `${stream.rawName}\n${stream.rawDescription}`,
  );
}

function normalizeOptionalNonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePositiveBytes(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return null;
}

export function parseStreamMetadata(rawInput: unknown, index = 0): ParsedStreamDTO {
  const id = `stream-${index}`;
  if (!rawInput || typeof rawInput !== 'object') {
    const emptyFingerprint: SourceFingerprint = {
      releaseGroup: null,
      resolution: null,
      codec: null,
      hdr: [],
      audio: [],
      sizeBytes: null,
      bingeGroup: null,
      filename: null,
      cacheStatus: 'unknown',
    };
    return {
      id,
      playable: false,
      unsupportedReason: 'error_row',
      url: null,
      proxyHeaders: null,
      rejectedHeaders: [],
      filename: null,
      sizeBytes: null,
      resolution: null,
      codec: null,
      hdr: [],
      audio: [],
      audioChannels: [],
      languages: [],
      subtitles: [],
      releaseGroup: null,
      bingeGroup: null,
      cacheStatus: 'unknown',
      addonName: null,
      rawName: '',
      rawDescription: '',
      sourceFingerprint: emptyFingerprint,
    };
  }

  const raw = rawInput as RawStreamObject;
  const streamData =
    raw.streamData && typeof raw.streamData === 'object' ? raw.streamData : undefined;
  const behaviorHints =
    raw.behaviorHints && typeof raw.behaviorHints === 'object' ? raw.behaviorHints : undefined;

  const rawName = typeof raw.name === 'string' ? raw.name : '';
  const rawDescription =
    typeof raw.description === 'string'
      ? raw.description
      : typeof raw.title === 'string'
        ? raw.title
        : '';
  const combinedText = `${rawName}\n${rawDescription}`;

  // 1. Filename: streamData -> behaviorHints -> text regex
  const filename =
    normalizeOptionalNonEmpty(streamData?.filename) ??
    normalizeOptionalNonEmpty(behaviorHints?.filename) ??
    extractFilenameFromText(combinedText);

  // 2. Size: streamData -> behaviorHints -> text regex
  const sizeBytes =
    normalizePositiveBytes(streamData?.size) ??
    normalizePositiveBytes(behaviorHints?.videoSize) ??
    extractSizeBytesFromText(combinedText);

  // 3. BingeGroup: streamData -> behaviorHints
  const bingeGroup =
    normalizeOptionalNonEmpty(streamData?.bingeGroup) ??
    normalizeOptionalNonEmpty(behaviorHints?.bingeGroup);

  // 4. Proxy headers: streamData -> behaviorHints, strictly sanitized
  const rawProxyHeaders =
    streamData?.requestHeaders ??
    streamData?.proxyHeaders?.request ??
    behaviorHints?.proxyHeaders?.request;
  const { headers: safeHeaders, rejectedHeaders } = sanitizeProxyHeaders(rawProxyHeaders);
  const proxyHeaders = Object.keys(safeHeaders).length > 0 ? safeHeaders : null;

  // 5. Technical metadata: streamData.parsedFile -> filename -> text fallback
  const pf = streamData?.parsedFile;
  const metadataFallbackSource = `${filename ?? ''}\n${combinedText}`;

  const resolution =
    normalizeResolution(pf?.resolution) ?? normalizeResolution(metadataFallbackSource);

  const codec =
    normalizeCodec(pf?.codec) ??
    normalizeCodec(pf?.encode) ??
    normalizeCodec(metadataFallbackSource);

  const structuredVisualTags = Array.isArray(pf?.visualTags)
    ? pf.visualTags.filter((v): v is string => typeof v === 'string')
    : [];
  const hdr =
    structuredVisualTags.length > 0
      ? extractHdrTags(structuredVisualTags)
      : extractHdrTags(metadataFallbackSource);

  const structuredAudioTags = Array.isArray(pf?.audioTags)
    ? pf.audioTags.filter((v): v is string => typeof v === 'string')
    : [];
  const audio =
    structuredAudioTags.length > 0
      ? extractAudioTags(structuredAudioTags)
      : extractAudioTags(metadataFallbackSource);

  const structuredAudioChannels = Array.isArray(pf?.audioChannels)
    ? pf.audioChannels.filter((v): v is string => typeof v === 'string')
    : [];
  const audioChannels =
    structuredAudioChannels.length > 0
      ? extractAudioChannels(structuredAudioChannels)
      : extractAudioChannels(metadataFallbackSource);

  const textWithoutSubLines = metadataFallbackSource
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:💬|📝|\bsubtitles?\b|\bsubs\b)\s*[:\-–]?/iu.test(line))
    .join('\n');
  const structuredLanguages = extractStructuredLanguages(pf?.languages);
  const textLanguages = extractLanguagesFromText(textWithoutSubLines);
  const languageSet = new Set<string>(
    structuredLanguages.length > 0 ? structuredLanguages : textLanguages,
  );
  if (pf?.dubbed === true && !languageSet.has('Dubbed')) {
    languageSet.add('Dubbed');
  } else if (/\bdubbed\b/i.test(metadataFallbackSource) && !languageSet.has('Dubbed')) {
    languageSet.add('Dubbed');
  }
  const languages = Array.from(languageSet);

  const subtitles = extractSubtitles(raw, streamData, metadataFallbackSource);

  const releaseGroup =
    normalizeOptionalNonEmpty(pf?.releaseGroup) ?? extractReleaseGroupFromFilename(filename);

  const cacheStatus = detectCacheStatus(streamData, combinedText);
  const addonName =
    normalizeOptionalNonEmpty(streamData?.addon) ??
    normalizeOptionalNonEmpty(streamData?.service?.name) ??
    normalizeOptionalNonEmpty(streamData?.service?.shortName);

  // 6. Playable / unsupported classification
  let playable = false;
  let unsupportedReason: UnsupportedReason = null;
  let validatedUrl: string | null = null;

  const streamDataType =
    typeof streamData?.type === 'string' ? streamData.type.toLowerCase() : null;
  const isExplicitErrorRow =
    streamDataType === 'error' ||
    streamDataType === 'statistic' ||
    streamDataType === 'info' ||
    Boolean(streamData?.error);

  if (isExplicitErrorRow) {
    unsupportedReason = 'error_row';
  } else if (raw.url !== undefined && raw.url !== null && raw.url !== '') {
    const safeUrl = validateDirectHttpUrl(raw.url);
    if (!safeUrl) {
      unsupportedReason = 'invalid_url';
    } else {
      const parsedUrlPath = new URL(safeUrl).pathname;
      if (/\.nzb$/i.test(parsedUrlPath) || (filename && /\.nzb$/i.test(filename))) {
        unsupportedReason = 'nzb';
      } else if (
        ARCHIVE_EXTENSION_PATTERN.test(parsedUrlPath) ||
        (filename !== null && ARCHIVE_EXTENSION_PATTERN.test(filename))
      ) {
        unsupportedReason = 'archive';
      } else {
        playable = true;
        unsupportedReason = null;
        validatedUrl = safeUrl;
      }
    }
  } else if (typeof raw.infoHash === 'string' && raw.infoHash.trim().length > 0) {
    unsupportedReason = 'infoHash';
  } else if (typeof raw.nzbUrl === 'string' && raw.nzbUrl.trim().length > 0) {
    unsupportedReason = 'nzb';
  } else if (typeof raw.ytId === 'string' && raw.ytId.trim().length > 0) {
    unsupportedReason = 'youtube';
  } else if (typeof raw.externalUrl === 'string' && raw.externalUrl.trim().length > 0) {
    unsupportedReason = 'external';
  } else {
    unsupportedReason = 'error_row';
  }

  const sourceFingerprint: SourceFingerprint = {
    releaseGroup,
    resolution,
    codec,
    hdr,
    audio,
    sizeBytes,
    bingeGroup,
    filename,
    cacheStatus,
  };

  const dto: ParsedStreamDTO = {
    id,
    playable,
    unsupportedReason,
    url: playable ? validatedUrl : null,
    proxyHeaders,
    rejectedHeaders,
    filename,
    sizeBytes,
    resolution,
    codec,
    hdr,
    audio,
    audioChannels,
    languages,
    subtitles,
    releaseGroup,
    bingeGroup,
    cacheStatus,
    addonName,
    rawName,
    rawDescription,
    sourceFingerprint,
  };

  parsedEpisodeInfoMap.set(
    dto,
    buildParsedEpisodeInfo(streamData, filename, rawName, rawDescription),
  );

  return dto;
}

function isEpisodeHardRejected(
  stream: ParsedStreamDTO,
  targetSeason: number,
  targetEpisode: number,
): boolean {
  const info = getEpisodeInfoForStream(stream);
  if (info.isMultiEpisode || info.isCompleteSeasonPack) {
    return true;
  }
  if (info.seasons.length > 0 && !info.seasons.includes(targetSeason)) {
    return true;
  }
  if (info.episodes.length > 0 && !info.episodes.includes(targetEpisode)) {
    return true;
  }
  return false;
}

interface CandidateScoreResult {
  score: number;
  confidence: BatchConfidence;
  hardRejected: boolean;
}

function scoreCandidateStream(
  candidate: ParsedStreamDTO,
  anchor: SourceFingerprint,
  anchorBingeGroup: string | null,
  preferCached: boolean,
  targetEpisodeFilter?: { season: number; episode: number },
): CandidateScoreResult {
  if (!candidate.playable || !candidate.url) {
    return { score: -1000, confidence: 'none', hardRejected: true };
  }

  if (
    targetEpisodeFilter &&
    isEpisodeHardRejected(candidate, targetEpisodeFilter.season, targetEpisodeFilter.episode)
  ) {
    return { score: -500, confidence: 'none', hardRejected: true };
  }

  const norm = (v: string | null | undefined) => (v ? v.trim().toLowerCase() : null);

  const anchorGroup = norm(anchor.releaseGroup);
  const candGroup = norm(candidate.releaseGroup);
  const releaseGroupMatch = Boolean(anchorGroup && candGroup && anchorGroup === candGroup);
  const releaseGroupConflict = Boolean(anchorGroup && candGroup && anchorGroup !== candGroup);

  const anchorRes = norm(anchor.resolution);
  const candRes = norm(candidate.resolution);
  const resolutionMatch = Boolean(anchorRes && candRes && anchorRes === candRes);
  const resolutionConflict = Boolean(anchorRes && candRes && anchorRes !== candRes);

  const anchorCodec = norm(anchor.codec);
  const candCodec = norm(candidate.codec);
  const codecMatch = Boolean(anchorCodec && candCodec && anchorCodec === candCodec);
  const codecConflict = Boolean(anchorCodec && candCodec && anchorCodec !== candCodec);

  let score = 0;
  let corroborations = 0;

  if (releaseGroupMatch) {
    score += 35;
    corroborations += 1;
  } else if (releaseGroupConflict) {
    score -= 35;
  }

  if (resolutionMatch) {
    score += 25;
    corroborations += 1;
  } else if (resolutionConflict) {
    score -= 30;
  }

  if (codecMatch) {
    score += 15;
    corroborations += 1;
  } else if (codecConflict) {
    score -= 12;
  }

  // HDR comparison
  const anchorHdr = new Set((anchor.hdr ?? []).map((h) => h.toLowerCase()));
  const candHdr = new Set((candidate.hdr ?? []).map((h) => h.toLowerCase()));
  if (anchorHdr.size > 0 && candHdr.size > 0) {
    const overlap = Array.from(anchorHdr).filter((h) => candHdr.has(h)).length;
    if (overlap === anchorHdr.size && overlap === candHdr.size) {
      score += 10;
      corroborations += 1;
    } else if (overlap > 0) {
      score += 5;
      corroborations += 1;
    } else {
      score -= 6;
    }
  } else if (anchorHdr.size === 0 && candHdr.size === 0) {
    score += 2;
  } else {
    score -= 4;
  }

  // Audio comparison
  const anchorAudio = new Set((anchor.audio ?? []).map((a) => a.toLowerCase()));
  const candAudio = new Set((candidate.audio ?? []).map((a) => a.toLowerCase()));
  if (anchorAudio.size > 0 && candAudio.size > 0) {
    const overlap = Array.from(anchorAudio).filter((a) => candAudio.has(a)).length;
    if (overlap === anchorAudio.size && overlap === candAudio.size) {
      score += 10;
      corroborations += 1;
    } else if (overlap > 0) {
      score += 6;
      corroborations += 1;
    } else {
      score -= 4;
    }
  }

  // Size closeness
  if (anchor.sizeBytes && anchor.sizeBytes > 0 && candidate.sizeBytes && candidate.sizeBytes > 0) {
    const ratio =
      Math.min(anchor.sizeBytes, candidate.sizeBytes) /
      Math.max(anchor.sizeBytes, candidate.sizeBytes);
    if (ratio >= 0.7) {
      score += 10;
      corroborations += 1;
    } else if (ratio >= 0.45) {
      score += 5;
    } else if (ratio < 0.2) {
      score -= 10;
    }
  }

  // Cache preference
  if (preferCached) {
    if (candidate.cacheStatus === 'cached') {
      score += 8;
    } else if (candidate.cacheStatus === 'uncached') {
      score -= 12;
    }
  }

  // Corroborated bingeGroup boost ONLY
  const effectiveAnchorBinge = norm(anchorBingeGroup ?? anchor.bingeGroup);
  const candBinge = norm(candidate.bingeGroup);
  const bingeGroupMatch = Boolean(
    effectiveAnchorBinge && candBinge && effectiveAnchorBinge === candBinge,
  );

  if (bingeGroupMatch) {
    if (
      !releaseGroupConflict &&
      !resolutionConflict &&
      (releaseGroupMatch || resolutionMatch || codecMatch)
    ) {
      score += 18;
    } else {
      // Uncorroborated or conflicting bingeGroup collision (e.g. matchingIndex/firstFile) gets at most a tiny tie-breaker
      score += 3;
    }
  }

  let confidence: BatchConfidence = 'none';
  const meetsHighCorroboration =
    (releaseGroupMatch && resolutionMatch) ||
    corroborations >= 2 ||
    (bingeGroupMatch && (releaseGroupMatch || resolutionMatch) && !codecConflict);

  if (score >= 60 && !releaseGroupConflict && !resolutionConflict && meetsHighCorroboration) {
    confidence = preferCached && candidate.cacheStatus === 'uncached' ? 'medium' : 'high';
  } else if (score >= 25) {
    confidence = 'medium';
  }

  return { score, confidence, hardRejected: false };
}

function selectBestCandidate(
  streams: ParsedStreamDTO[],
  anchorFingerprint: SourceFingerprint,
  anchorBingeGroup: string | null,
  preferCached: boolean,
  targetEpisodeFilter?: { season: number; episode: number },
): RetryMatchResult {
  const playable = streams.filter((s) => s.playable && s.url !== null);
  if (playable.length === 0) {
    return { confidence: 'none', matchedStream: null, alternatives: [] };
  }

  const scored = playable.map((stream) => ({
    stream,
    ...scoreCandidateStream(
      stream,
      anchorFingerprint,
      anchorBingeGroup,
      preferCached,
      targetEpisodeFilter,
    ),
  }));

  scored.sort((a, b) => {
    if (a.hardRejected !== b.hardRejected) {
      return a.hardRejected ? 1 : -1;
    }
    return b.score - a.score;
  });

  const best = scored[0];
  if (!best || best.hardRejected || best.confidence === 'none') {
    return {
      confidence: 'none',
      matchedStream: null,
      alternatives: scored.map((entry) => entry.stream),
    };
  }

  return {
    confidence: best.confidence,
    matchedStream: best.stream,
    alternatives: scored.slice(1).map((entry) => entry.stream),
  };
}

async function readJsonWithLimits(
  response: Response,
  maxBytes: number,
  secrets: string[],
): Promise<unknown> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation error
      }
      throw new AioStreamsError(
        502,
        'UPSTREAM_ERROR',
        'AIOStreams upstream response exceeded maximum allowed size',
      );
    }
  }

  let text: string;
  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new AioStreamsError(
        502,
        'UPSTREAM_ERROR',
        'AIOStreams upstream response exceeded maximum allowed size',
      );
    }
    text = new TextDecoder().decode(buf);
  } else {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation error
          }
          throw new AioStreamsError(
            502,
            'UPSTREAM_ERROR',
            'AIOStreams upstream response exceeded maximum allowed size',
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(combined);
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new AioStreamsError(
      502,
      'UPSTREAM_ERROR',
      `AIOStreams returned invalid JSON: ${sanitizeErrorMessage(err, secrets)}`,
    );
  }
}

export class AioStreamsService {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly batchConcurrency: number;
  private readonly maxRateLimitRetries: number;
  private readonly rateLimitBaseBackoffMs: number;
  private readonly rateLimitMaxBackoffMs: number;

  constructor(options: AioStreamsServiceOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AIOSTREAMS_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_AIOSTREAMS_MAX_RESPONSE_BYTES;
    this.batchConcurrency = Math.max(
      1,
      Math.min(8, options.batchConcurrency ?? DEFAULT_BATCH_MATCH_CONCURRENCY),
    );
    this.maxRateLimitRetries = Math.max(
      0,
      Math.floor(options.maxRateLimitRetries ?? DEFAULT_AIOSTREAMS_MAX_RATE_LIMIT_RETRIES),
    );
    this.rateLimitBaseBackoffMs = Math.max(
      10,
      options.rateLimitBaseBackoffMs ?? DEFAULT_AIOSTREAMS_RATE_LIMIT_BASE_BACKOFF_MS,
    );
    this.rateLimitMaxBackoffMs = Math.max(
      this.rateLimitBaseBackoffMs,
      options.rateLimitMaxBackoffMs ?? DEFAULT_AIOSTREAMS_RATE_LIMIT_MAX_BACKOFF_MS,
    );
  }

  private async fetchAddonJson(
    url: string,
    secrets: string[],
    options?: {
      onRateLimit?: (delayMs: number) => void;
      waitForCooldown?: () => Promise<void>;
    },
  ): Promise<unknown> {
    for (let attempt = 0; attempt <= this.maxRateLimitRetries; attempt++) {
      if (options?.waitForCooldown) {
        await options.waitForCooldown();
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchFn(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (response.status === 429 && attempt < this.maxRateLimitRetries) {
          void response.body?.cancel().catch(() => {});
          const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
          const expDelay = Math.min(
            this.rateLimitMaxBackoffMs,
            this.rateLimitBaseBackoffMs * Math.pow(2, attempt),
          );
          const delayMs =
            retryAfter !== null
              ? Math.min(this.rateLimitMaxBackoffMs, Math.max(expDelay, retryAfter))
              : expDelay;
          options?.onRateLimit?.(delayMs);
          await Bun.sleep(delayMs);
          continue;
        }

        if (!response.ok) {
          throw new AioStreamsError(
            502,
            'UPSTREAM_ERROR',
            `AIOStreams upstream returned HTTP ${response.status}`,
          );
        }

        return await readJsonWithLimits(response, this.maxResponseBytes, secrets);
      } catch (err) {
        if (err instanceof AioStreamsError) {
          throw new AioStreamsError(err.status, err.code, redactSecrets(err.message, secrets));
        }
        if (
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          throw new AioStreamsError(
            502,
            'UPSTREAM_TIMEOUT',
            'AIOStreams upstream request timed out',
          );
        }
        throw new AioStreamsError(
          502,
          'UPSTREAM_ERROR',
          `AIOStreams upstream request failed: ${sanitizeErrorMessage(err, secrets)}`,
        );
      } finally {
        clearTimeout(timer);
      }
    }

    throw new AioStreamsError(502, 'UPSTREAM_ERROR', 'AIOStreams upstream returned HTTP 429');
  }

  async testManifest(
    rawManifestUrl: string,
    knownSecrets: Iterable<string | null | undefined> = [],
  ): Promise<ManifestTestResult> {
    const normalized = normalizeManifestUrl(rawManifestUrl);
    const secrets = [rawManifestUrl, normalized.manifestUrl, normalized.baseUrl];
    for (const secret of knownSecrets) {
      if (secret) secrets.push(secret);
    }

    const payload = await this.fetchAddonJson(normalized.manifestUrl, secrets);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AioStreamsError(
        502,
        'UPSTREAM_ERROR',
        'Addon manifest response is not a JSON object',
      );
    }

    const manifest = payload as {
      name?: unknown;
      version?: unknown;
      resources?: unknown;
      types?: unknown;
    };

    const addonName = normalizeOptionalNonEmpty(manifest.name) ?? undefined;
    const version = normalizeOptionalNonEmpty(manifest.version) ?? undefined;

    const rawResources = Array.isArray(manifest.resources) ? manifest.resources : [];
    const resources: string[] = [];
    let supportsStream = false;

    for (const entry of rawResources) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        const resName = entry.trim();
        resources.push(resName);
        if (resName === 'stream') {
          supportsStream = true;
        }
      } else if (entry && typeof entry === 'object') {
        const resObj = entry as { name?: unknown; types?: unknown };
        if (typeof resObj.name === 'string' && resObj.name.trim().length > 0) {
          const resName = resObj.name.trim();
          resources.push(resName);
          if (resName === 'stream') {
            if (Array.isArray(resObj.types)) {
              const supportedTypes = resObj.types.filter((t): t is string => typeof t === 'string');
              supportsStream =
                supportedTypes.length === 0 ||
                supportedTypes.includes('movie') ||
                supportedTypes.includes('series');
            } else {
              supportsStream = true;
            }
          }
        }
      }
    }

    if (!supportsStream) {
      return {
        ok: false,
        addonName,
        version,
        hostHint: normalized.hostHint,
        resources,
        error: 'Addon manifest does not advertise the stream resource for movies or series',
      };
    }

    return {
      ok: true,
      addonName,
      version,
      hostHint: normalized.hostHint,
      resources,
    };
  }

  async fetchParsedStreams(
    rawManifestUrl: string,
    type: CatalogMediaType,
    stremioId: string,
    knownSecrets: Iterable<string | null | undefined> = [],
    rateLimitHooks?: {
      onRateLimit?: (delayMs: number) => void;
      waitForCooldown?: () => Promise<void>;
    },
  ): Promise<ParsedStreamDTO[]> {
    const normalized = normalizeManifestUrl(rawManifestUrl);
    const streamUrl = normalized.buildStreamUrl(type, stremioId);

    const secrets = [rawManifestUrl, normalized.manifestUrl, normalized.baseUrl, streamUrl];
    for (const secret of knownSecrets) {
      if (secret) secrets.push(secret);
    }

    const payload = await this.fetchAddonJson(streamUrl, secrets, rateLimitHooks);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AioStreamsError(502, 'UPSTREAM_ERROR', 'AIOStreams response is not a JSON object');
    }

    const rawStreams = (payload as { streams?: unknown }).streams;
    if (!Array.isArray(rawStreams)) {
      return [];
    }

    return rawStreams.map((entry, idx) => parseStreamMetadata(entry, idx));
  }

  async matchSeasonBatch(
    rawManifestUrl: string,
    request: BatchMatchRequest,
    knownSecrets: Iterable<string | null | undefined> = [],
  ): Promise<BatchMatchEpisodeResult[]> {
    if (!MOVIE_STREMIO_ID_PATTERN.test(request.imdbId)) {
      throw new AioStreamsError(400, 'INVALID_STREAM_REQUEST', 'imdbId must match ^tt\\d+$');
    }
    if (!Number.isInteger(request.season) || request.season < 0) {
      throw new AioStreamsError(
        400,
        'INVALID_STREAM_REQUEST',
        'season must be a non-negative integer',
      );
    }

    const normalized = normalizeManifestUrl(rawManifestUrl);
    const secrets = [rawManifestUrl, normalized.manifestUrl, normalized.baseUrl];
    for (const secret of knownSecrets) {
      if (secret) secrets.push(secret);
    }

    const uniqueEpisodes: number[] = [];
    const seen = new Set<number>();
    for (const ep of request.targetEpisodes) {
      if (!Number.isInteger(ep) || ep < 0 || seen.has(ep)) continue;
      seen.add(ep);
      uniqueEpisodes.push(ep);
    }

    if (uniqueEpisodes.length === 0) {
      return [];
    }

    const preferCached = request.preferCached ?? true;
    const anchorBingeGroup =
      request.anchorBingeGroup ?? request.anchorFingerprint.bingeGroup ?? null;
    const results: BatchMatchEpisodeResult[] = new Array(uniqueEpisodes.length);
    let cursor = 0;
    let sharedCooldownUntil = 0;

    const rateLimitHooks = {
      onRateLimit: (delayMs: number) => {
        const until = Date.now() + delayMs;
        if (until > sharedCooldownUntil) {
          sharedCooldownUntil = until;
        }
      },
      waitForCooldown: async () => {
        const remaining = sharedCooldownUntil - Date.now();
        if (remaining > 0) {
          await Bun.sleep(remaining);
        }
      },
    };

    const workerCount = Math.min(this.batchConcurrency, uniqueEpisodes.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= uniqueEpisodes.length) break;

        const episode = uniqueEpisodes[idx]!;
        const stremioId = `${request.imdbId}:${request.season}:${episode}`;
        try {
          const parsedStreams = await this.fetchParsedStreams(
            rawManifestUrl,
            'series',
            stremioId,
            secrets,
            rateLimitHooks,
          );
          const match = selectBestCandidate(
            parsedStreams,
            request.anchorFingerprint,
            anchorBingeGroup,
            preferCached,
            { season: request.season, episode },
          );
          results[idx] = {
            episode,
            confidence: match.confidence,
            matchedStream: match.matchedStream,
            alternatives: match.alternatives,
          };
        } catch (err) {
          results[idx] = {
            episode,
            confidence: 'none',
            matchedStream: null,
            alternatives: [],
            error: sanitizeErrorMessage(err, secrets),
          };
        }
      }
    });

    await Promise.all(workers);
    return results;
  }

  async matchSourceForRetry(
    rawManifestUrl: string,
    type: CatalogMediaType,
    stremioId: string,
    fingerprint: SourceFingerprint,
    options?: {
      preferCached?: boolean;
      knownSecrets?: Iterable<string | null | undefined>;
    },
  ): Promise<RetryMatchResult> {
    const validated = validateStreamRequest(type, stremioId);
    const streams = await this.fetchParsedStreams(
      rawManifestUrl,
      validated.type,
      validated.stremioId,
      options?.knownSecrets,
    );

    let episodeFilter: { season: number; episode: number } | undefined;
    if (validated.type === 'series') {
      const parts = validated.stremioId.split(':');
      const season = Number(parts[1]);
      const episode = Number(parts[2]);
      if (Number.isInteger(season) && Number.isInteger(episode)) {
        episodeFilter = { season, episode };
      }
    }

    return selectBestCandidate(
      streams,
      fingerprint,
      fingerprint.bingeGroup ?? null,
      options?.preferCached ?? true,
      episodeFilter,
    );
  }
}

export async function fetchParsedStreams(
  manifestUrl: string,
  type: CatalogMediaType,
  stremioId: string,
  options: FetchParsedStreamsOptions = {},
): Promise<ParsedStreamDTO[]> {
  const service = new AioStreamsService(options);
  return service.fetchParsedStreams(manifestUrl, type, stremioId, options.knownSecrets);
}

export async function matchSourceForRetry(params: RetryMatchParams): Promise<RetryMatchResult> {
  const service = new AioStreamsService({
    fetchFn: params.fetchFn,
    timeoutMs: params.timeoutMs,
    maxResponseBytes: params.maxResponseBytes,
  });
  return service.matchSourceForRetry(
    params.manifestUrl,
    params.type,
    params.stremioId,
    params.fingerprint,
    {
      preferCached: params.preferCached,
      knownSecrets: params.knownSecrets,
    },
  );
}
