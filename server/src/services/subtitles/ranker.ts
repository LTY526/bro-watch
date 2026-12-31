import type { SubtitleCandidateDTO } from './provider';

const NON_GROUP_TOKENS = new Set([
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
  'remux',
  'ma',
  'ac3',
  'eac3',
  'ddp',
  'dd',
  'dts',
  'atmos',
  'truehd',
  'aac',
  'flac',
  'opus',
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
  'xvid',
  'hdr',
  'hdr10',
  'hdr10plus',
  'dv',
  'dovi',
  'hlg',
  '10bit',
  '8bit',
  'sdr',
  'proper',
  'repack',
  'internal',
  'extended',
  'unrated',
  'imax',
  '2160p',
  '1080p',
  '720p',
  '480p',
  '4k',
  'uhd',
  'mkv',
  'mp4',
  'avi',
  'srt',
  'ass',
  'ssa',
  'vtt',
  'sub',
]);

export interface ParsedReleaseTokens {
  normalizedText: string;
  source: string | null;
  resolution: string | null;
  codec: string | null;
  releaseGroup: string | null;
  tokens: Set<string>;
}

function stripKnownMediaExt(raw: string): string {
  return raw
    .trim()
    .replace(/\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|mpeg|srt|ass|ssa|vtt|sub)$/i, '');
}

function detectSource(lower: string): string | null {
  if (/\bremux\b/.test(lower)) return 'remux';
  if (/\b(?:blu[-.\s]?ray|bdrip|brrip|bdremux)\b/.test(lower)) return 'bluray';
  if (/\bweb[-.\s]?dl\b/.test(lower)) return 'web-dl';
  if (/\bweb[-.\s]?rip\b/.test(lower)) return 'webrip';
  if (/\bhdtv\b/.test(lower)) return 'hdtv';
  if (/\bdvd[-.\s]?rip\b/.test(lower)) return 'dvdrip';
  return null;
}

function detectResolution(lower: string): string | null {
  if (/\b(?:2160p|4k|uhd)\b/.test(lower)) return '2160p';
  if (/\b1080p\b/.test(lower)) return '1080p';
  if (/\b720p\b/.test(lower)) return '720p';
  if (/\b480p\b/.test(lower)) return '480p';
  return null;
}

function detectCodec(lower: string): string | null {
  if (/\b(?:x265|h\.?265|hevc)\b/.test(lower)) return 'x265';
  if (/\b(?:x264|h\.?264|avc)\b/.test(lower)) return 'x264';
  if (/\bav1\b/.test(lower)) return 'av1';
  if (/\bxvid\b/.test(lower)) return 'xvid';
  return null;
}

function detectReleaseGroup(stripped: string): string | null {
  const withoutTrailingBrackets = stripped.replace(/(?:\s*\[[^\]]+\]|\s*\([^)]+\))+$/g, '').trim();
  const hyphenMatch = withoutTrailingBrackets.match(/-([A-Za-z0-9]{2,24})$/);
  if (!hyphenMatch?.[1]) return null;
  const candidate = hyphenMatch[1].toLowerCase();
  if (/^\d+$/.test(candidate)) return null;
  if (NON_GROUP_TOKENS.has(candidate)) return null;
  return candidate;
}

export function extractReleaseTokens(raw: string): ParsedReleaseTokens {
  const stripped = stripKnownMediaExt(raw);
  const lower = stripped.toLowerCase();
  const normalizedText = lower.replace(/[^a-z0-9]+/g, ' ').trim();
  const rawTokens = normalizedText.split(/\s+/).filter((token) => token.length >= 2);
  const tokens = new Set<string>();
  for (const token of rawTokens) {
    if (token.length >= 3 || /^(?:dv|4k|hd|s\d+e\d+)$/.test(token)) {
      tokens.add(token);
    }
  }

  return {
    normalizedText,
    source: detectSource(lower),
    resolution: detectResolution(lower),
    codec: detectCodec(lower),
    releaseGroup: detectReleaseGroup(stripped),
    tokens,
  };
}

export function scoreSubtitleCandidate(
  candidate: Omit<SubtitleCandidateDTO, 'matchScore' | 'bestMatch'>,
  videoTokens: ParsedReleaseTokens | null,
): number {
  let score = 0;

  if (videoTokens && videoTokens.normalizedText.length > 0) {
    const subText = [candidate.release, candidate.fileName]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join(' ');
    const subTokens = extractReleaseTokens(subText);

    if (
      subTokens.normalizedText.length > 0 &&
      (subTokens.normalizedText === videoTokens.normalizedText ||
        subTokens.normalizedText.includes(videoTokens.normalizedText) ||
        videoTokens.normalizedText.includes(subTokens.normalizedText))
    ) {
      score += 42;
    }

    if (videoTokens.releaseGroup && subTokens.releaseGroup) {
      if (videoTokens.releaseGroup === subTokens.releaseGroup) {
        score += 30;
      }
    } else if (videoTokens.releaseGroup && subTokens.tokens.has(videoTokens.releaseGroup)) {
      score += 24;
    }

    if (videoTokens.source && subTokens.source) {
      if (videoTokens.source === subTokens.source) {
        score += 18;
      } else if (
        (videoTokens.source === 'remux' && subTokens.source === 'bluray') ||
        (videoTokens.source === 'bluray' && subTokens.source === 'remux') ||
        (videoTokens.source === 'web-dl' && subTokens.source === 'webrip') ||
        (videoTokens.source === 'webrip' && subTokens.source === 'web-dl')
      ) {
        score += 9;
      }
    }

    if (
      videoTokens.resolution &&
      subTokens.resolution &&
      videoTokens.resolution === subTokens.resolution
    ) {
      score += 10;
    }

    if (videoTokens.codec && subTokens.codec && videoTokens.codec === subTokens.codec) {
      score += 8;
    }

    if (videoTokens.tokens.size > 0 && subTokens.tokens.size > 0) {
      let overlap = 0;
      for (const token of videoTokens.tokens) {
        if (subTokens.tokens.has(token)) {
          overlap += 1;
        }
      }
      const union = videoTokens.tokens.size + subTokens.tokens.size - overlap;
      if (union > 0) {
        score += Math.round((overlap / union) * 14);
      }
    }
  }

  if (candidate.fromTrusted) {
    score += 6;
  }
  if (!candidate.aiTranslated && !candidate.machineTranslated) {
    score += 4;
  }
  if (!candidate.hearingImpaired && !candidate.foreignPartsOnly) {
    score += 2;
  }
  if (candidate.downloadCount > 0) {
    score += Math.min(5, Math.round(Math.log10(candidate.downloadCount + 1) * 1.5));
  }
  if (candidate.rating > 0) {
    score += Math.min(3, Math.round((candidate.rating / 10) * 3));
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

export function mergeReleaseTokens(parts: readonly string[]): ParsedReleaseTokens | null {
  const nonEmpty = parts.map((p) => p.trim()).filter((p) => p.length > 0);
  if (nonEmpty.length === 0) return null;

  const parsedParts = nonEmpty.map((part) => extractReleaseTokens(part));
  const mergedTokens = new Set<string>();
  let source: string | null = null;
  let resolution: string | null = null;
  let codec: string | null = null;
  let releaseGroup: string | null = null;

  for (const part of parsedParts) {
    for (const token of part.tokens) {
      mergedTokens.add(token);
    }
    if (!source && part.source) source = part.source;
    if (!resolution && part.resolution) resolution = part.resolution;
    if (!codec && part.codec) codec = part.codec;
    if (!releaseGroup && part.releaseGroup) releaseGroup = part.releaseGroup;
  }

  return {
    normalizedText: parsedParts[0]!.normalizedText,
    source,
    resolution,
    codec,
    releaseGroup,
    tokens: mergedTokens,
  };
}

export function rankSubtitleCandidates(
  candidates: readonly Omit<SubtitleCandidateDTO, 'matchScore' | 'bestMatch'>[],
  videoFilename?: string | readonly string[] | null,
): SubtitleCandidateDTO[] {
  const videoTokens = Array.isArray(videoFilename)
    ? mergeReleaseTokens(videoFilename)
    : typeof videoFilename === 'string' && videoFilename.trim().length > 0
      ? extractReleaseTokens(videoFilename)
      : null;

  const scored: SubtitleCandidateDTO[] = candidates.map((candidate) => ({
    ...candidate,
    matchScore: scoreSubtitleCandidate(candidate, videoTokens),
    bestMatch: false,
  }));

  scored.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (a.fromTrusted !== b.fromTrusted) return a.fromTrusted ? -1 : 1;
    if (b.downloadCount !== a.downloadCount) return b.downloadCount - a.downloadCount;
    return a.providerFileId.localeCompare(b.providerFileId);
  });

  if (scored.length > 0) {
    scored[0]!.bestMatch = true;
  }

  return scored;
}
