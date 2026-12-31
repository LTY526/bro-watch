import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { MAX_COMPONENT_UTF8_BYTES } from '../filesystem';

export const ALLOWED_SUBTITLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.srt',
  '.ass',
  '.ssa',
  '.vtt',
  '.sub',
]);

export const SUBTITLE_LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;

const SIDECAR_MODIFIER_TOKENS = new Set(['forced', 'hi', 'sdh', 'cc', 'default']);

export interface ExistingSidecarSubtitle {
  filename: string;
  language: string | null;
  extension: string;
}

export function normalizeSubtitleLanguage(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !SUBTITLE_LANGUAGE_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

export function normalizeSubtitlePreferredLanguages(languages: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of languages) {
    const lang = normalizeSubtitleLanguage(raw);
    if (!lang || seen.has(lang)) continue;
    seen.add(lang);
    normalized.push(lang);
  }
  return normalized;
}

export function normalizeSubtitleExtension(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const withDot = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
  return ALLOWED_SUBTITLE_EXTENSIONS.has(withDot) ? withDot : null;
}

export function extractSubtitleExtensionFromFilename(
  rawFilename: string | null | undefined,
): string | null {
  if (typeof rawFilename !== 'string') return null;
  const leaf = rawFilename.split(/[\\/]/).pop()?.trim() ?? '';
  const cleaned = leaf.replace(/[.\s]+$/, '');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastDot <= 0) return null;
  return normalizeSubtitleExtension(cleaned.slice(lastDot));
}

export function extractVideoStem(videoFilePath: string): string {
  const basename = path.basename(videoFilePath);
  const lastDot = basename.lastIndexOf('.');
  if (lastDot <= 0) {
    return basename;
  }
  return basename.slice(0, lastDot);
}

function clampUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  let result = '';
  let usedBytes = 0;
  for (const ch of input) {
    const charBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += charBytes;
  }
  return result;
}

export function buildSubtitleFilename(
  videoStem: string,
  language: string,
  extension: string,
  collisionCounter?: number,
): string {
  const normalizedLang = normalizeSubtitleLanguage(language);
  if (!normalizedLang) {
    throw new Error(`Invalid subtitle language code: "${language}"`);
  }
  const normalizedExt = normalizeSubtitleExtension(extension);
  if (!normalizedExt) {
    throw new Error(`Disallowed subtitle extension: "${extension}"`);
  }
  if (
    collisionCounter !== undefined &&
    (!Number.isInteger(collisionCounter) || collisionCounter < 2 || collisionCounter > 9999)
  ) {
    throw new Error(`Invalid subtitle collision counter: ${collisionCounter}`);
  }

  const suffix =
    collisionCounter !== undefined
      ? `.${collisionCounter}.${normalizedLang}${normalizedExt}`
      : `.${normalizedLang}${normalizedExt}`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const maxStemBytes = Math.max(1, MAX_COMPONENT_UTF8_BYTES - suffixBytes);

  const clampedStem =
    clampUtf8Bytes(videoStem, maxStemBytes)
      .replace(/[.\s]+$/, '')
      .trim() || 'subtitle';
  return `${clampedStem}${suffix}`;
}

export function buildSubtitleDestinationPath(
  videoFilePath: string,
  language: string,
  extension: string,
  collisionCounter?: number,
): string {
  const dir = path.dirname(videoFilePath);
  const stem = extractVideoStem(videoFilePath);
  const filename = buildSubtitleFilename(stem, language, extension, collisionCounter);
  return path.join(dir, filename);
}

function parseLanguageFromSidecarRemainder(remainderWithoutExt: string): string | null {
  const tokens = remainderWithoutExt
    .split('.')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;

  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (SIDECAR_MODIFIER_TOKENS.has(token)) {
      continue;
    }
    if (/^\d+$/.test(token)) {
      continue;
    }
    const normalized = normalizeSubtitleLanguage(token);
    return normalized;
  }
  return null;
}

export function scanExistingSidecarSubtitles(videoFilePath: string): ExistingSidecarSubtitle[] {
  const dir = path.dirname(videoFilePath);
  const videoStem = extractVideoStem(videoFilePath);
  const prefix = `${videoStem}.`;

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const results: ExistingSidecarSubtitle[] = [];
  for (const name of entries) {
    if (name.startsWith('.bro-watch-tmp-')) continue;
    if (!name.startsWith(prefix)) continue;

    const ext = extractSubtitleExtensionFromFilename(name);
    if (!ext) continue;

    const fullPath = path.join(dir, name);
    try {
      const ls = lstatSync(fullPath);
      if (!ls.isFile() || ls.isSymbolicLink()) continue;
    } catch {
      continue;
    }

    const remainderWithoutExt = name.slice(prefix.length, name.length - ext.length);
    const language = parseLanguageFromSidecarRemainder(remainderWithoutExt);
    results.push({
      filename: name,
      language,
      extension: ext,
    });
  }

  results.sort((a, b) => a.filename.localeCompare(b.filename));
  return results;
}
