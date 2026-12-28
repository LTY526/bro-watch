export type UserRole = 'admin' | 'user';

export interface AuthUser {
  id: number;
  username: string;
  role: UserRole;
}

export interface CreditSummaryDTO {
  enabled: boolean;
  unlimited: boolean;
  balance: number | null;
  dailyAllowance: number | null;
  dailyAllowanceOverride: number | null;
  defaultDailyCredits: number;
  serverTimezone: string;
  lastRefillDay: string | null;
  nextRefillAt: number | null;
}

export type CreditLedgerReason =
  | 'initial_grant'
  | 'daily_refill'
  | 'request_spend'
  | 'request_refund'
  | 'admin_adjust';

export interface CreditLedgerEntryDTO {
  id: number;
  userId: number;
  delta: number;
  balanceAfter: number;
  reason: CreditLedgerReason;
  requestId: number | null;
  actorUserId: number | null;
  actorUsername: string | null;
  note: string | null;
  createdAt: number;
}

export interface MyCreditsResponse extends CreditSummaryDTO {
  entries: CreditLedgerEntryDTO[];
  pagination: PaginationMeta;
}

export interface UserCreditsResponse extends CreditSummaryDTO {
  user: {
    id: number;
    username: string;
    role: UserRole;
  };
  entries: CreditLedgerEntryDTO[];
  pagination: PaginationMeta;
}

export interface AdjustUserCreditsPayload {
  delta: number;
  note?: string | null;
}

export interface AdjustUserCreditsResponse {
  creditSummary: CreditSummaryDTO;
  entry: CreditLedgerEntryDTO;
}

export interface UpdateUserCreditsPayload {
  dailyAllowanceOverride: number | null;
}

export interface UpdateUserCreditsResponse {
  creditSummary: CreditSummaryDTO;
}

export interface UserEmailDTO {
  id: number;
  email: string;
  label: string | null;
  isDefault: boolean;
  receiveAdminAlerts: boolean;
  createdAt: number;
}

export interface UserDTO {
  id: number;
  username: string;
  role: UserRole;
  createdAt: number;
  updatedAt: number;
  credits?: CreditSummaryDTO;
  emails?: UserEmailDTO[];
}

export interface AuthStatusResponse {
  needsSetup: boolean;
}

export interface AuthUserResponse {
  user: AuthUser;
  emailEnabled?: boolean;
}

export interface OkResponse {
  ok: boolean;
}

export interface UsersListResponse {
  users: UserDTO[];
}

export interface UserResponse {
  user: UserDTO;
}

export interface CreateUserPayload {
  username: string;
  password: string;
  role: UserRole;
}

export interface UpdateUserPayload {
  role?: UserRole;
  password?: string;
}

export interface LibraryRootSetting {
  id: string;
  label: string;
  containerPath: string;
  jellyfinPath?: string;
}

export type EmailProviderId = 'resend' | 'smtp';
export type DigestMode = 'debounce' | 'interval' | 'daily';
export type OpenListDownloadMode = 'proxy' | 'direct';

export interface DigestScheduleConfig {
  mode: DigestMode;
  debounceMinutes: number;
  maxWaitMinutes: number;
  intervalHours: number;
  dailyTime: string;
}

export interface PublicSettings {
  hasAIOStreamsUrl: boolean;
  aiostreamsHostHint: string | null;
  jellyfinEnabled: boolean;
  jellyfinUrl: string | null;
  hasJellyfinApiKey: boolean;
  jellyfinNamingEnabled: boolean;
  jellyfinExcludedLibraryIds: string[];
  jellyfinExcludedTags: string[];
  libraryRoots: LibraryRootSetting[];
  maxConcurrentDownloads: number;
  downloadSplit: number;
  downloadSpeedLimit: string;
  downloadPerFileSpeedLimit?: string;
  cachedOnlyDefault: boolean;
  creditsEnabled: boolean;
  defaultDailyCredits: number;
  serverTimezone: string;
  emailEnabled: boolean;
  emailProvider: EmailProviderId;
  emailFromAddress: string | null;
  emailFromName: string;
  hasResendApiKey: boolean;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  hasSmtpPassword: boolean;
  adminEmailRecipients: string[];
  adminDigest: DigestScheduleConfig;
  userDigest: DigestScheduleConfig;
  suppressEmailIfReadInApp: boolean;
  notifyAdminOnDownloadFailed: boolean;
  hasOpensubtitlesApiKey: boolean;
  opensubtitlesUsername: string | null;
  hasOpensubtitlesPassword: boolean;
  subtitlePreferredLanguages: string[];
  openlistEnabled: boolean;
  openlistUrl: string | null;
  hasOpenlistToken: boolean;
  openlistDownloadMode: OpenListDownloadMode;
}

export interface SettingsResponse {
  settings: PublicSettings;
}

export interface UpdateSettingsPayload {
  aiostreamsManifestUrl?: string;
  clearAIOStreamsUrl?: boolean;
  jellyfinEnabled?: boolean;
  jellyfinUrl?: string | null;
  jellyfinApiKey?: string;
  clearJellyfinApiKey?: boolean;
  jellyfinNamingEnabled?: boolean;
  jellyfinExcludedLibraryIds?: string[];
  jellyfinExcludedTags?: string[];
  libraryRoots?: LibraryRootSetting[];
  maxConcurrentDownloads?: number;
  downloadSplit?: number;
  downloadSpeedLimit?: string;
  downloadPerFileSpeedLimit?: string;
  cachedOnlyDefault?: boolean;
  creditsEnabled?: boolean;
  defaultDailyCredits?: number;
  serverTimezone?: string;
  emailEnabled?: boolean;
  emailProvider?: EmailProviderId;
  emailFromAddress?: string | null;
  emailFromName?: string;
  resendApiKey?: string;
  clearResendApiKey?: boolean;
  smtpHost?: string | null;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string | null;
  smtpPass?: string;
  clearSmtpPassword?: boolean;
  adminEmailRecipients?: string[];
  adminDigest?: Partial<DigestScheduleConfig>;
  userDigest?: Partial<DigestScheduleConfig>;
  suppressEmailIfReadInApp?: boolean;
  notifyAdminOnDownloadFailed?: boolean;
  opensubtitlesApiKey?: string;
  clearOpensubtitlesApiKey?: boolean;
  opensubtitlesUsername?: string | null;
  opensubtitlesPassword?: string;
  clearOpensubtitlesPassword?: boolean;
  subtitlePreferredLanguages?: string[];
  openlistEnabled?: boolean;
  openlistUrl?: string | null;
  openlistToken?: string;
  clearOpenlistToken?: boolean;
  openlistDownloadMode?: OpenListDownloadMode;
}

export interface TestOpenListPayload {
  openlistUrl?: string | null;
  openlistToken?: string | null;
  clearOpenlistToken?: boolean;
}

export interface OpenListTestDrive {
  name: string;
  path: string;
}

export interface OpenListTestResult {
  ok: boolean;
  drives?: OpenListTestDrive[];
  error?: string;
}

/* ---------- Dynamic Fulfillment Providers (server/src/routes/providers.ts) ---------- */

export type ProviderUiKind = 'stream_search' | 'remote_browser' | 'url_paste';

export type ProviderRetryStrategy =
  | 'auto_refetch_stream'
  | 'auto_resolve_ref'
  | 'fresh_url_required';

export type ProviderConfigFieldType =
  | 'url'
  | 'secret'
  | 'text'
  | 'boolean'
  | 'select'
  | 'number';

export interface ProviderConfigFieldOption {
  value: string;
  label: string;
  description?: string;
}

export interface ProviderConfigFieldSchema {
  key: string;
  label: string;
  type: ProviderConfigFieldType;
  required?: boolean;
  requiredWhenEnabled?: boolean;
  requiredForTest?: boolean;
  sensitive?: boolean;
  maxLength?: number;
  placeholder?: string;
  helpText?: string;
  defaultValue?: string | number | boolean | null;
  options?: ProviderConfigFieldOption[];
}

export interface ProviderDownloadLimitsDTO {
  maxConcurrentDownloads: number | null;
  maxSpeedLimit: string | null;
  perFileSpeedLimit: string | null;
  split: number | null;
}

export interface ProviderSecretFieldState {
  hasValue: boolean;
  hint?: string | null;
}

export interface ProviderEndpointsDTO {
  browse?: string | null;
  probe?: string | null;
  test?: string | null;
}

export interface FulfillmentProviderDTO {
  id: string;
  displayName: string;
  shortLabel: string;
  description: string;
  icon: string;
  accentToken: string;
  showBadge: boolean;
  order: number;
  enabled: boolean;
  configured: boolean;
  uiKind: ProviderUiKind;
  retryStrategy: ProviderRetryStrategy;
  supportsTest: boolean;
  endpoints: ProviderEndpointsDTO;
  configSchema: ProviderConfigFieldSchema[];
  config: Record<string, string | number | boolean | null>;
  secretFields: Record<string, ProviderSecretFieldState>;
  downloadLimits: ProviderDownloadLimitsDTO;
}

export interface ProviderGlobalLimitsDTO {
  maxConcurrentDownloads: number;
  downloadSpeedLimit: string;
  downloadPerFileSpeedLimit: string;
  downloadSplit: number;
}

export interface ProvidersResponse {
  providers: FulfillmentProviderDTO[];
  globalLimits: ProviderGlobalLimitsDTO;
}

export interface UpdateProviderPayload {
  enabled?: boolean;
  config?: Record<string, string | number | boolean | null>;
  clearSecrets?: string[];
  downloadLimits?: Partial<ProviderDownloadLimitsDTO>;
}

export interface UpdateProviderResponse {
  provider: FulfillmentProviderDTO;
}

export interface TestProviderPayload {
  config?: Record<string, string | number | boolean | null>;
  clearSecrets?: string[];
}

export interface ProviderTestResult {
  ok: boolean;
  message?: string;
  details?: Array<{ label: string; value: string }>;
  items?: Array<{ name: string; path: string }>;
  error?: string;
}

export interface TestOpenSubtitlesPayload {
  opensubtitlesApiKey?: string | null;
  clearOpensubtitlesApiKey?: boolean;
  opensubtitlesUsername?: string | null;
  opensubtitlesPassword?: string | null;
  clearOpensubtitlesPassword?: boolean;
}

export interface OpenSubtitlesTestResult {
  ok: boolean;
  authenticated?: boolean;
  remaining?: number;
  allowedDownloads?: number;
  userLevel?: string;
  error?: string;
}

export interface TestEmailPayload {
  to: string;
  emailProvider?: EmailProviderId;
  emailFromAddress?: string | null;
  emailFromName?: string | null;
  resendApiKey?: string | null;
  clearResendApiKey?: boolean;
  smtpHost?: string | null;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUser?: string | null;
  smtpPass?: string | null;
  clearSmtpPassword?: boolean;
}

export interface EmailTestResult {
  ok: boolean;
  provider?: EmailProviderId;
  error?: string;
}

export type MediaRootsMode = 'explicit' | 'dynamic';
export type FolderBrowseScope = 'roots' | 'filesystem';

export interface MediaRootInfo {
  path: string;
  exists: boolean;
  writable: boolean;
}

export interface MediaRootsResponse {
  roots: MediaRootInfo[];
  mode?: MediaRootsMode;
  browseFilesystemAllowed?: boolean;
}

export interface ManifestTestResult {
  ok: boolean;
  addonName?: string;
  version?: string;
  hostHint?: string;
  resources?: string[];
  error?: string;
}

export interface JellyfinTestResult {
  ok: boolean;
  serverName?: string;
  version?: string;
  error?: string;
}

export interface JellyfinLibraryDTO {
  id: string;
  name: string;
  collectionType: string | null;
  locations: string[];
}

export interface JellyfinLibrariesResponse {
  libraries: JellyfinLibraryDTO[];
}

export type OutboxJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'dead';

export interface OutboxJobDTO {
  id: number;
  eventType: string;
  dedupeKey: string | null;
  payload: unknown;
  status: OutboxJobStatus;
  attempts: number;
  maxAttempts: number;
  nextRunAt: number;
  lockedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OutboxListResponse {
  jobs: OutboxJobDTO[];
}

export interface OutboxRetryResponse {
  job: OutboxJobDTO;
}

export type ThemeMode = 'dark' | 'light';

export type ToastVariant = 'default' | 'success' | 'warning' | 'error';

export interface ToastAction {
  label: string;
  onAction: () => void;
}

export interface ToastMessage {
  id: number;
  message: string;
  detail?: string;
  variant: ToastVariant;
  action?: ToastAction;
}

export interface QueueSummaryItem {
  id: number;
  title: string;
  subtitle?: string;
  status: string;
  progressPercent: number;
  speedLabel?: string;
}

/* ---------- Catalog (server/src/routes/catalog.ts) ---------- */

export type CatalogMediaType = 'movie' | 'series';
export type CatalogSearchType = 'all' | CatalogMediaType;
export type DiscoverCatalogId = 'top' | 'imdbRating' | 'year';

export interface CatalogSearchCard {
  imdbId: string;
  mediaType: CatalogMediaType;
  title: string;
  year: string | null;
  posterUrl: string | null;
  overview?: string;
}

export interface CatalogSearchResponse {
  query: string;
  type: CatalogSearchType;
  results: CatalogSearchCard[];
}

export interface DiscoverCatalogDefinition {
  mediaType: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  name: string;
  requiresGenre: boolean;
  genres: string[];
  supportsSkip: boolean;
}

export interface DiscoverManifestResponse {
  catalogs: DiscoverCatalogDefinition[];
}

export interface DiscoverBrowseResponse {
  type: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  genre: string | null;
  skip: number;
  items: CatalogSearchCard[];
  hasMore: boolean;
}

export interface UserCatalogShelf {
  id: string;
  mediaType: CatalogMediaType;
  catalogId: DiscoverCatalogId;
  genre: string | null;
  label: string | null;
  enabled: boolean;
}

export interface UserCatalogPreferences {
  shelves: UserCatalogShelf[];
  isDefault: boolean;
  updatedAt: number | null;
}

export interface CatalogPreferencesResponse {
  preferences: UserCatalogPreferences;
}

export interface UpdateCatalogPreferencesPayload {
  shelves: UserCatalogShelf[];
}

export interface CatalogEpisodeDTO {
  stremioId: string;
  season: number;
  episode: number;
  title: string;
  overview: string | null;
  thumbnailUrl: string | null;
  released: string | null;
  isUnreleased: boolean;
}

export interface CatalogSeasonDTO {
  season: number;
  label: string;
  isSpecials: boolean;
  episodeCount: number;
  episodes: CatalogEpisodeDTO[];
}

export interface CatalogMetaDTO {
  imdbId: string;
  mediaType: CatalogMediaType;
  title: string;
  year: string | null;
  posterUrl: string | null;
  backgroundUrl: string | null;
  overview: string | null;
  genres: string[];
  imdbRating: string | null;
  runtime: string | null;
  status: string | null;
  country: string | null;
  awards: string | null;
  cast: string[];
  directors: string[];
  writers: string[];
  seasons?: CatalogSeasonDTO[];
  warnings?: string[];
}

export interface CatalogMetaResponse {
  meta: CatalogMetaDTO;
}

/* ---------- Library Availability (server/src/routes/jellyfin.ts) ---------- */

export interface AvailableEpisode {
  season: number;
  episode: number;
}

export interface LibraryAvailabilityResult {
  imdbId: string;
  inLibrary: boolean;
  movieAvailable: boolean;
  episodes: AvailableEpisode[];
  source: 'jellyfin' | 'local' | 'hybrid';
}

/* ---------- Stream Addon & Batch Matching (server/src/routes/aiostreams.ts) ---------- */

export type CacheStatus = 'cached' | 'uncached' | 'unknown';

export type UnsupportedReason =
  | 'infoHash'
  | 'nzb'
  | 'youtube'
  | 'external'
  | 'archive'
  | 'error_row'
  | 'invalid_url'
  | null;

export type BatchConfidence = 'high' | 'medium' | 'none';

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
  audioChannels?: string[];
  languages?: string[];
  subtitles?: string[];
  releaseGroup: string | null;
  bingeGroup: string | null;
  cacheStatus: CacheStatus;
  addonName: string | null;
  rawName: string;
  rawDescription: string;
  sourceFingerprint: SourceFingerprint;
}

export interface StreamsResponse {
  type: CatalogMediaType;
  id: string;
  streams: ParsedStreamDTO[];
}

export interface BatchMatchRequestPayload {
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

export type SourcePickerResolution = 'all' | '2160p' | '1080p' | '720p' | '480p';
export type SourcePickerSortOrder = 'addon' | 'size_desc' | 'size_asc';

export interface SourcePickerPreferencesDTO {
  resolution: SourcePickerResolution;
  sortOrder: SourcePickerSortOrder;
  cachedOnly: boolean;
  isDefault: boolean;
  updatedAt: number | null;
}

export interface SourcePickerPreferencesResponse {
  preferences: SourcePickerPreferencesDTO;
}

export interface UpdateSourcePickerPreferencesPayload {
  resolution: SourcePickerResolution;
  sortOrder: SourcePickerSortOrder;
  cachedOnly: boolean;
}

export interface BatchMatchResponse {
  results: BatchMatchEpisodeResult[];
}

/* ---------- Filesystem & Path Preview (server/src/routes/files.ts) ---------- */

export type CollisionPolicy = 'error' | 'suffix' | 'overwrite';

export interface MediaDirEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  sizeBytes?: number;
}

export interface BrowseMediaResult {
  path: string;
  mountRoot: string;
  parentPath: string | null;
  directories: MediaDirEntry[];
  files: MediaDirEntry[];
}

export interface CreatedMediaDirResult {
  path: string;
  mountRoot: string;
  name: string;
}

export interface DetectedSeriesNamingSummary {
  style: 'sxe_token' | 'x_token' | 'ep_only' | 'raw';
  seasonFolderPattern: 'season_pad2' | 'season_unpadded' | 's_pad2' | 's_unpadded' | 'flat';
  sampleFilename: string;
  sampleCount: number;
  summary: string;
}

export interface PreviewPathPayload {
  baseDir: string;
  mediaType: CatalogMediaType;
  title: string;
  year?: string | number | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
  originalFilename?: string | null;
  extension?: string | null;
  useJellyfinNaming: boolean;
  smartNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
  fileRole?: DownloadFileRole;
}

export interface PreviewPathResponse {
  mountRoot: string;
  baseDir: string;
  directoryPath: string;
  filename: string;
  fullPath: string;
  relativePath: string;
  exists: boolean;
  collision: boolean;
  resolvedPath: string;
  detectedNaming?: DetectedSeriesNamingSummary | null;
}

/* ---------- Downloads (server/src/routes/downloads.ts) ---------- */

export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'validating'
  | 'moving'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type DownloadSourceProvider = string;
export type DownloadFileRole = 'video' | 'uncategorized';

export interface DownloadSourceRef {
  kind: string;
  path: string;
}

export interface ExternalSubtitleInput {
  language: string;
  extension?: string | null;
  originalFilename?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceUrl?: string | null;
  sourceHeaders?: Record<string, string> | null;
}

export interface DownloadDTO {
  id: number;
  requestId: number | null;
  requestItemId: number | null;
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  seasonKey: number;
  episodeKey: number;
  status: DownloadStatus;
  aria2Gid: string | null;
  sourceUrlRedacted: string | null;
  sourceFingerprint: Record<string, unknown> | null;
  sourceProvider?: DownloadSourceProvider;
  fileRole?: DownloadFileRole;
  destinationRoot: string;
  destinationBaseDir?: string | null;
  destinationPath: string;
  stagingDir: string;
  collisionPolicy: CollisionPolicy;
  jellyfinNaming: boolean;
  expectedBytes: number | null;
  downloadedBytes: number;
  totalBytes: number;
  speedBytes: number;
  etaSeconds: number | null;
  errorMessage: string | null;
  createdBy: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface RequestStatusCounts {
  all: number;
  pending: number;
  active: number;
  partialFailed: number;
  completed: number;
  declined: number;
}

export interface DownloadsListResponse {
  downloads: DownloadDTO[];
  pagination?: PaginationMeta;
}

export interface DownloadResponse {
  download: DownloadDTO;
  request?: RequestDTO;
  subtitleWarnings?: SubtitleWarningDTO[];
}

export interface BatchDownloadResponse {
  downloads: DownloadDTO[];
  requests?: RequestDTO[];
  subtitleWarnings?: SubtitleWarningDTO[];
}

export interface LastDestinationInfo {
  destinationBaseDir: string;
  useJellyfinNaming: boolean;
  smartNaming?: boolean;
  updatedAt: number;
}

export interface LastDestinationResponse {
  lastDestination: LastDestinationInfo | null;
}

export interface EnqueueDownloadPayload {
  requestId?: number | null;
  requestItemId?: number | null;
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year?: string | number | null;
  posterUrl?: string | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
  sourceUrl?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceProvider?: DownloadSourceProvider;
  fileRole?: DownloadFileRole;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  sourceHeaders?: Record<string, string> | null;
  sourceFingerprint?: Record<string, unknown> | null;
  destinationBaseDir: string;
  originalFilename?: string | null;
  extension?: string | null;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
  expectedBytes?: number | null;
  subtitles?: SubtitleSelectionInput[];
  externalSubtitles?: ExternalSubtitleInput[];
}

export interface BatchEnqueueDownloadPayload {
  items: EnqueueDownloadPayload[];
}

export interface RetryDownloadPayload {
  url?: string;
  headers?: Record<string, string> | null;
  expectedBytes?: number | null;
  collisionPolicy?: CollisionPolicy;
  sourceFingerprint?: Record<string, unknown> | null;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
}

/* ---------- Requests (server/src/routes/requests.ts) ---------- */

export type RequestStatus =
  | 'pending'
  | 'downloading'
  | 'available'
  | 'partial'
  | 'failed'
  | 'declined'
  | 'cancelled';

export type RequestItemStatus =
  | 'pending'
  | 'queued'
  | 'downloading'
  | 'available'
  | 'failed'
  | 'declined'
  | 'cancelled';

export type RequestOrigin = 'request' | 'direct';

export type RequestSortBy =
  | 'createdAt'
  | 'fulfilledAt'
  | 'updatedAt'
  | 'title'
  | 'status'
  | 'username'
  | 'hiddenAt';

export type RequestSortDir = 'asc' | 'desc';

export type FulfillmentMethod = 'download' | 'external';
export type FulfillmentMode = 'download' | 'external' | 'mixed';

export interface RequestCounts {
  total: number;
  available: number;
  downloading: number;
  pending: number;
  failed: number;
  declined: number;
  cancelled: number;
}

export interface RequestItemDTO {
  id: number;
  requestId: number;
  season: number;
  episode: number;
  episodeTitle: string | null;
  status: RequestItemStatus;
  fulfillmentMethod: FulfillmentMethod | null;
  fulfillmentNote: string | null;
  declineReason: string | null;
  resolvedBy: number | null;
  resolvedAt: number | null;
  progress: number;
  createdAt: number;
  updatedAt: number;
  downloadId?: number | null;
}

export interface RequestOverlapInfo {
  requestId: number;
  userId: number;
  username: string;
  status: RequestStatus;
  overlappingItems: Array<{ season: number; episode: number }>;
}

export interface RequestNotificationTargetDTO {
  channel: NotificationChannel;
  target: string;
}

export type NotificationChannel = 'email';

export type NotificationCategory =
  | 'request_created'
  | 'request_resolved'
  | 'download_failed';

export interface NotificationTargetDTO {
  id: number;
  userId: number;
  channel: string;
  target: string;
  label: string | null;
  isDefault: boolean;
  receiveAdminAlerts: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface NotificationTargetsListResponse {
  targets: NotificationTargetDTO[];
  maxPerChannel: number;
  emailEnabled?: boolean;
}

export interface NotificationTargetResponse {
  target: NotificationTargetDTO;
}

export interface DeleteNotificationTargetResponse {
  deleted: true;
  id: number;
}

export interface CreateNotificationTargetPayload {
  channel: NotificationChannel;
  target: string;
  label?: string | null;
  isDefault?: boolean;
  receiveAdminAlerts?: boolean;
}

export interface UpdateNotificationTargetPayload {
  label?: string | null;
  isDefault?: boolean;
  receiveAdminAlerts?: boolean;
}

export interface NotificationDTO {
  id: number;
  userId: number;
  category: NotificationCategory;
  requestId: number | null;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
  readAt: number | null;
  createdAt: number;
}

export interface NotificationsListResponse {
  notifications: NotificationDTO[];
  unreadCount: number;
  pagination: PaginationMeta;
}

export interface MarkNotificationReadResponse {
  notification: NotificationDTO;
  unreadCount: number;
}

export interface MarkAllNotificationsReadResponse {
  markedCount: number;
  unreadCount: number;
  readAt: number;
}

export interface RequestDTO {
  id: number;
  userId: number;
  username?: string;
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year: string | null;
  posterUrl: string | null;
  note: string | null;
  status: RequestStatus;
  origin?: RequestOrigin;
  fulfilledAt?: number | null;
  fulfillmentMode: FulfillmentMode | null;
  fulfillmentNote: string | null;
  declineReason: string | null;
  version: number;
  counts: RequestCounts;
  progress: number;
  items: RequestItemDTO[];
  notifyTargets?: Array<{ channel: string; target: string }>;
  createdAt: number;
  updatedAt: number;
  hidden?: boolean;
  hasOverlap?: boolean;
  overlappingRequests?: RequestOverlapInfo[];
}

export interface RequestsListResponse {
  requests: RequestDTO[];
  pagination?: PaginationMeta;
  statusCounts?: RequestStatusCounts;
  hiddenCount?: number;
}

export interface RequestVisibilityResponse {
  requestId: number;
  hidden: boolean;
  hiddenCount: number;
}

export interface BulkRequestVisibilityPayload {
  requestIds: number[];
}

export interface BulkHideResponse {
  hiddenIds: number[];
  skippedIds: number[];
  hiddenCount: number;
}

export interface BulkUnhideResponse {
  unhiddenIds: number[];
  hiddenCount: number;
}

export interface RequestResponse {
  request: RequestDTO;
}

export interface CreateRequestEpisodePayload {
  season: number;
  episode: number;
  episodeTitle?: string | null;
}

export interface CreateRequestPayload {
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year?: string | null;
  posterUrl?: string | null;
  note?: string | null;
  episodes?: CreateRequestEpisodePayload[];
  notifyTargets?: RequestNotificationTargetDTO[];
}

export interface CreateRequestResponse {
  request: RequestDTO | null;
  addedCount: number;
  skippedDuplicateCount: number;
  skippedLibraryCount: number;
  creditSummary?: CreditSummaryDTO;
}

export type FulfillAction = 'download' | 'external' | 'decline' | 'pending';

export interface FulfillStreamPayload {
  url?: string | null;
  sourceRef?: DownloadSourceRef | null;
  sourceProvider?: DownloadSourceProvider;
  skipRedirectResolve?: boolean;
  splitOverride?: number | null;
  headers?: Record<string, string> | null;
  sourceName?: string | null;
  expectedBytes?: number | null;
  fingerprint?: Record<string, unknown> | null;
  originalFilename?: string | null;
  extension?: string | null;
}

export interface FulfillDestinationPayload {
  dir: string;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  collisionPolicy?: CollisionPolicy;
}

export interface FulfillDispositionPayload {
  requestItemId: number;
  action: FulfillAction;
  stream?: FulfillStreamPayload;
  destination?: FulfillDestinationPayload;
  subtitles?: SubtitleSelectionInput[];
  externalSubtitles?: ExternalSubtitleInput[];
  note?: string | null;
  reason?: string | null;
}

export interface FulfillRequestPayload {
  expectedVersion?: number;
  triggerJellyfinRefresh?: boolean;
  dispositions: FulfillDispositionPayload[];
}

export interface FulfillRequestResponse {
  request: RequestDTO;
  queuedDownloads: DownloadDTO[];
  subtitleWarnings?: SubtitleWarningDTO[];
}

export interface FulfillExternalPayload {
  expectedVersion?: number;
  requestItemIds?: number[];
  note?: string | null;
  triggerJellyfinRefresh?: boolean;
}

export interface DeclineRequestPayload {
  expectedVersion?: number;
  requestItemIds?: number[];
  reason: string;
}

export interface ReopenRequestPayload {
  expectedVersion?: number;
  requestItemIds?: number[];
}

/* ---------- Subtitles (server/src/routes/subtitles.ts) ---------- */

export type SubtitleProviderId = 'opensubtitles';

export interface SubtitleQuotaInfo {
  remaining: number | null;
  resetTimeUtc: string | null;
  allowedDownloads?: number | null;
  userLevel?: string | null;
}

export interface ExistingSidecarSubtitleDTO {
  filename: string;
  language: string | null;
  extension: string;
}

export type DownloadSubtitleStatus = 'staged' | 'moved' | 'failed';

export interface StagedSubtitleDTO {
  id: number;
  provider: string;
  providerFileId: string;
  language: string;
  extension: string;
  releaseName: string | null;
  status: DownloadSubtitleStatus;
  finalPath: string | null;
  errorMessage: string | null;
}

export type SubtitleTargetSource = 'downloading' | 'jellyfin' | 'local';

export interface SubtitleTargetDTO {
  targetKey: string;
  mediaType: CatalogMediaType;
  imdbId: string;
  season: number | null;
  episode: number | null;
  multiEpisodeRange?: { start: number; end: number };
  source: SubtitleTargetSource;
  downloadId: number | null;
  downloadStatus: DownloadStatus | null;
  videoPath: string | null;
  videoFilename: string | null;
  pathResolved: boolean;
  pathResolutionReason?: string;
  existingSubtitles: ExistingSidecarSubtitleDTO[];
  stagedSubtitles: StagedSubtitleDTO[];
}

export interface SubtitleTargetsResponse {
  mediaType: CatalogMediaType;
  imdbId: string;
  hasConfiguredProvider: boolean;
  preferredLanguages: string[];
  targets: SubtitleTargetDTO[];
  jellyfinWarning?: string;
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

export interface SubtitleSearchRequestPayload {
  mediaType: CatalogMediaType;
  imdbId?: string;
  season?: number;
  episode?: number;
  query?: string;
  matchImdb?: boolean;
  languages?: string[];
  videoFilename?: string;
}

export interface SubtitleSearchResponse {
  provider: string;
  languages: string[];
  matchImdb: boolean;
  queryUsed: string | null;
  results: SubtitleCandidateDTO[];
}

export interface BatchSubtitleEpisodeInput {
  episode: number;
  videoFilename?: string;
  targetKey?: string;
  downloadId?: number;
  videoPath?: string;
}

export interface BatchSubtitleMatchRequestPayload {
  imdbId: string;
  season: number;
  languages?: string[];
  releaseHint?: string;
  matchImdb?: boolean;
  episodes: BatchSubtitleEpisodeInput[];
}

export interface BatchSubtitleEpisodeResult {
  episode: number;
  targetKey?: string;
  matchedSubtitle: SubtitleCandidateDTO | null;
  matchedByLanguage: Record<string, SubtitleCandidateDTO | null>;
  alternatives: SubtitleCandidateDTO[];
  error?: string;
}

export interface BatchSubtitleMatchResponse {
  provider: string;
  imdbId: string;
  season: number;
  languages: string[];
  results: BatchSubtitleEpisodeResult[];
  totalMatched: number;
  quota: SubtitleQuotaInfo;
}

export interface SubtitleSelectionInput {
  provider?: SubtitleProviderId;
  providerFileId: string;
  language: string;
  releaseName?: string | null;
}

export interface SubtitleWarningDTO {
  downloadId?: number;
  requestItemId?: number;
  provider: string;
  providerFileId: string;
  language: string;
  code: string;
  message: string;
}

export interface DownloadSubtitleItemPayload {
  provider?: SubtitleProviderId;
  providerFileId: string;
  language: string;
  releaseName?: string | null;
  videoPath?: string;
  downloadId?: number;
}

export interface BatchDownloadSubtitlesPayload {
  items: DownloadSubtitleItemPayload[];
}

export interface DownloadSubtitleItemResult {
  status: 'saved' | 'staged' | 'failed';
  provider: string;
  providerFileId: string;
  language: string;
  extension?: string;
  downloadId?: number;
  finalPath?: string;
  filename?: string;
  stagedPath?: string;
  deduplicated?: boolean;
  error?: string;
  code?: string;
}

export interface SingleSubtitleDownloadResponse {
  result: DownloadSubtitleItemResult;
  quota: SubtitleQuotaInfo;
}

export interface BatchSubtitleDownloadResponse {
  results: DownloadSubtitleItemResult[];
  warnings: SubtitleWarningDTO[];
  quota: SubtitleQuotaInfo;
}

/* ---------- External Sources: OpenList, Direct URLs & Episode Mapper ---------- */

export type OpenListEntryRole = 'directory' | 'video' | 'subtitle' | 'uncategorized';

export interface OpenListListRequest {
  path?: string;
  refresh?: boolean;
  page?: number;
  perPage?: number;
}

export interface OpenListEntryDTO {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string | null;
  extension: string | null;
  detectedRole: OpenListEntryRole;
}

export interface OpenListListResponse {
  path: string;
  parentPath: string | null;
  total: number;
  entries: OpenListEntryDTO[];
}

export type EpisodeMapperRole = 'video' | 'subtitle' | 'uncategorized';
export type EpisodeMapperAction = 'download' | 'remove';
export type EpisodeMapperConfidence = 'high' | 'medium' | 'low' | 'none';
export type EpisodeMapperSkipReason = 'in_library' | 'already_downloaded' | 'uncategorized' | null;

export interface EpisodeMapFileInput {
  id: string;
  filename: string;
  sizeBytes?: number | null;
  extension?: string | null;
}

export interface EpisodeMapTargetEpisode {
  season: number;
  episode: number;
  title?: string | null;
  requestItemId?: number | null;
  inLibrary?: boolean;
}

export interface EpisodeMapRequest {
  mediaType: CatalogMediaType;
  imdbId: string;
  seasonHint?: number | null;
  episodeOffset?: number;
  files: EpisodeMapFileInput[];
  targetEpisodes?: EpisodeMapTargetEpisode[];
}

export interface MappedEpisodeItem {
  id: string;
  filename: string;
  sizeBytes: number | null;
  extension: string | null;
  role: EpisodeMapperRole;
  season: number | null;
  episode: number | null;
  rawParsedEpisode: number | null;
  subtitleLanguage: string | null;
  requestItemId: number | null;
  confidence: EpisodeMapperConfidence;
  inLibrary: boolean;
  alreadyDownloaded: boolean;
  skipReason: EpisodeMapperSkipReason;
  action: EpisodeMapperAction;
}

export interface EpisodeMapResponse {
  mediaType: CatalogMediaType;
  imdbId: string;
  seasonHint: number | null;
  episodeOffset: number;
  items: MappedEpisodeItem[];
}

export interface UrlProbeItemInput {
  id: string;
  url: string;
  headers?: Record<string, string> | null;
}

export interface UrlProbeRequest {
  items: UrlProbeItemInput[];
}

export interface UrlProbeItemResult {
  id: string;
  ok: boolean;
  filename: string | null;
  extension: string | null;
  sizeBytes: number | null;
  contentType: string | null;
  error?: string;
}

export interface UrlProbeResponse {
  results: UrlProbeItemResult[];
}

export interface StandaloneExternalSubtitleItemInput extends ExternalSubtitleInput {
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
}

export interface StandaloneExternalSubtitlesRequest {
  mediaType: CatalogMediaType;
  imdbId: string;
  title: string;
  year?: string | number | null;
  destinationBaseDir: string;
  useJellyfinNaming?: boolean;
  smartNaming?: boolean;
  items: StandaloneExternalSubtitleItemInput[];
}

export interface StandaloneExternalSubtitleItemResult {
  status: 'saved' | 'failed';
  season: number | null;
  episode: number | null;
  language: string;
  extension?: string;
  matchedExistingVideo?: boolean;
  finalPath?: string;
  filename?: string;
  code?: string;
  error?: string;
}

export interface StandaloneExternalSubtitlesResponse {
  results: StandaloneExternalSubtitleItemResult[];
  warnings: SubtitleWarningDTO[];
}
