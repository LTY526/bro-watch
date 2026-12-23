export type UserRole = 'admin' | 'user';

export interface AuthUser {
  id: number;
  username: string;
  role: UserRole;
}

export interface UserDTO {
  id: number;
  username: string;
  role: UserRole;
  createdAt: number;
  updatedAt: number;
}

export interface AuthStatusResponse {
  needsSetup: boolean;
}

export interface AuthUserResponse {
  user: AuthUser;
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

export interface PublicSettings {
  hasAIOStreamsUrl: boolean;
  aiostreamsHostHint: string | null;
  jellyfinEnabled: boolean;
  jellyfinUrl: string | null;
  hasJellyfinApiKey: boolean;
  jellyfinNamingEnabled: boolean;
  libraryRoots: LibraryRootSetting[];
  maxConcurrentDownloads: number;
  downloadSplit: number;
  downloadSpeedLimit: string;
  cachedOnlyDefault: boolean;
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
  libraryRoots?: LibraryRootSetting[];
  maxConcurrentDownloads?: number;
  downloadSplit?: number;
  downloadSpeedLimit?: string;
  cachedOnlyDefault?: boolean;
}

export interface MediaRootInfo {
  path: string;
  exists: boolean;
  writable: boolean;
}

export interface MediaRootsResponse {
  roots: MediaRootInfo[];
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

export interface ToastMessage {
  id: number;
  message: string;
  detail?: string;
  variant: ToastVariant;
}

export interface QueueSummaryItem {
  id: number;
  title: string;
  subtitle?: string;
  status: string;
  progressPercent: number;
  speedLabel?: string;
}
