import type { MediaType } from '../../db';

export type SubtitleErrorStatusCode = 400 | 401 | 403 | 404 | 406 | 409 | 429 | 502;

export class SubtitleError extends Error {
  public readonly code: string;
  public readonly statusCode: SubtitleErrorStatusCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode: SubtitleErrorStatusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SubtitleError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface SubtitleQuotaInfo {
  remaining: number | null;
  resetTimeUtc: string | null;
  allowedDownloads?: number | null;
  userLevel?: string | null;
}

export interface SubtitleSearchQuery {
  mediaType: MediaType;
  imdbId?: string;
  season?: number;
  episode?: number;
  query?: string;
  matchImdb?: boolean;
  languages: string[];
  videoFilename?: string | string[];
}

export interface SubtitleCandidateDTO {
  provider: string;
  providerFileId: string;
  fileName: string;
  release: string;
  language: string;
  extension: string;
  downloadCount: number;
  rating: number;
  fromTrusted: boolean;
  hearingImpaired: boolean;
  foreignPartsOnly: boolean;
  aiTranslated: boolean;
  machineTranslated: boolean;
  fps: number | null;
  uploader: string | null;
  matchScore: number;
  bestMatch: boolean;
}

export interface SubtitleDownloadResult {
  provider: string;
  providerFileId: string;
  fileName: string;
  extension: string;
  bytes: Buffer;
  quota: SubtitleQuotaInfo;
}

export interface OpenSubtitlesCredentialsCandidate {
  opensubtitlesApiKey?: string | null;
  clearOpensubtitlesApiKey?: boolean;
  opensubtitlesUsername?: string | null;
  opensubtitlesPassword?: string | null;
  clearOpensubtitlesPassword?: boolean;
}

export interface SubtitleProviderTestResult {
  ok: boolean;
  remaining?: number;
  allowedDownloads?: number;
  userLevel?: string;
  authenticated?: boolean;
  error?: string;
}

export interface SubtitleProvider {
  readonly id: string;
  search(query: SubtitleSearchQuery): Promise<SubtitleCandidateDTO[]>;
  downloadFile(fileId: string): Promise<SubtitleDownloadResult>;
  testConnection(
    candidate?: OpenSubtitlesCredentialsCandidate,
  ): Promise<SubtitleProviderTestResult>;
  getLastKnownQuota?(): SubtitleQuotaInfo;
  invalidateAuthCache?(): void;
}
