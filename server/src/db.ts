import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export type UserRole = 'admin' | 'user';
export type SessionClientType = 'web' | 'mobile';
export type MediaType = 'movie' | 'series';
export type RequestOrigin = 'request' | 'direct';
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
export type FulfillmentMode = 'download' | 'external' | 'mixed';
export type FulfillmentMethod = 'download' | 'external';
export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'validating'
  | 'moving'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type CollisionPolicy = 'error' | 'suffix' | 'overwrite';
export type EventJobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'dead';
export type CreditLedgerReason =
  | 'initial_grant'
  | 'daily_refill'
  | 'request_spend'
  | 'request_refund'
  | 'admin_adjust';
export type NotificationChannel = 'email';
export type NotificationCategory = 'request_created' | 'request_resolved' | 'download_failed';
export type NotificationDeliveryStatus = 'pending' | 'sent' | 'suppressed';
export type SourcePickerResolution = 'all' | '2160p' | '1080p' | '720p' | '480p';
export type SourcePickerSortOrder = 'addon' | 'size_desc' | 'size_asc';
export type DownloadSubtitleStatus = 'staged' | 'moved' | 'failed';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: UserRole;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: number;
  user_id: number;
  token_hash: string;
  client_type: SessionClientType;
  expires_at: number;
  created_at: number;
}

export interface SettingRow {
  key: string;
  value_json: string;
  updated_at: number;
}

export interface RequestRow {
  id: number;
  user_id: number;
  media_type: MediaType;
  imdb_id: string;
  title: string;
  year: string | null;
  poster_url: string | null;
  status: RequestStatus;
  version: number;
  origin: RequestOrigin;
  note: string | null;
  fulfillment_mode: FulfillmentMode | null;
  fulfillment_note: string | null;
  decline_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface RequestItemRow {
  id: number;
  request_id: number;
  season_key: number;
  episode_key: number;
  episode_title: string | null;
  status: RequestItemStatus;
  download_id: number | null;
  fulfillment_method: FulfillmentMethod | null;
  fulfillment_note: string | null;
  decline_reason: string | null;
  resolved_by: number | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface DownloadRow {
  id: number;
  request_id: number | null;
  request_item_id: number | null;
  media_type: MediaType;
  imdb_id: string;
  title: string;
  season_key: number;
  episode_key: number;
  status: DownloadStatus;
  aria2_gid: string | null;
  source_url_redacted: string | null;
  source_fingerprint_json: string | null;
  source_provider: string;
  destination_root: string;
  destination_base_dir: string | null;
  destination_path: string;
  staging_dir: string;
  collision_policy: CollisionPolicy;
  jellyfin_naming: number;
  expected_bytes: number | null;
  downloaded_bytes: number;
  total_bytes: number;
  speed_bytes: number;
  eta_seconds: number | null;
  error_message: string | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface TitleDownloadPreferenceRow {
  media_type: MediaType;
  imdb_id: string;
  destination_base_dir: string;
  use_jellyfin_naming: number;
  smart_naming: number;
  updated_at: number;
}

export interface UserCatalogPreferenceRow {
  user_id: number;
  shelves_json: string;
  updated_at: number;
}

export interface UserHiddenRequestRow {
  user_id: number;
  request_id: number;
  hidden_at: number;
}

export interface UserSourcePickerPreferenceRow {
  user_id: number;
  resolution: SourcePickerResolution;
  sort_order: SourcePickerSortOrder;
  cached_only: number;
  updated_at: number;
}

export interface DownloadSubtitleRow {
  id: number;
  download_id: number;
  provider: string;
  provider_file_id: string;
  language: string;
  extension: string;
  release_name: string | null;
  staged_path: string;
  final_path: string | null;
  status: DownloadSubtitleStatus;
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

export interface IdempotencyKeyRow {
  key: string;
  route: string;
  user_id: number | null;
  request_hash: string;
  status_code: number;
  response_json: string;
  created_at: number;
  expires_at: number;
}

export interface EventJobRow {
  id: number;
  event_type: string;
  dedupe_key: string | null;
  payload_json: string;
  status: EventJobStatus;
  attempts: number;
  max_attempts: number;
  next_run_at: number;
  locked_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface UserCreditsRow {
  user_id: number;
  balance: number;
  daily_allowance_override: number | null;
  last_refill_day: string | null;
  updated_at: number;
}

export interface CreditLedgerRow {
  id: number;
  user_id: number;
  delta: number;
  balance_after: number;
  reason: CreditLedgerReason;
  request_id: number | null;
  actor_user_id: number | null;
  note: string | null;
  created_at: number;
}

export interface UserNotificationTargetRow {
  id: number;
  user_id: number;
  channel: string;
  target: string;
  label: string | null;
  is_default: number;
  receive_admin_alerts: number;
  created_at: number;
  updated_at: number;
}

export interface RequestNotificationTargetRow {
  id: number;
  request_id: number;
  channel: string;
  target: string;
  created_at: number;
}

export interface NotificationRow {
  id: number;
  user_id: number;
  category: NotificationCategory;
  request_id: number | null;
  title: string;
  body: string;
  metadata_json: string;
  read_at: number | null;
  created_at: number;
}

export interface NotificationDeliveryRow {
  id: number;
  bucket_key: string;
  channel: string;
  recipient_user_id: number | null;
  target: string;
  notification_id: number | null;
  request_id: number | null;
  event_type: NotificationCategory;
  payload_json: string;
  status: NotificationDeliveryStatus;
  suppression_reason: string | null;
  created_at: number;
  sent_at: number | null;
}

export interface Migration {
  version: number;
  name: string;
  up(db: Database): void;
}

export interface RunMigrationsOptions {
  dbPath?: string;
  backupDir?: string;
  extraMigrations?: Migration[];
}

export interface OpenDatabaseOptions {
  backupDir?: string;
  extraMigrations?: Migration[];
}

const txDepthByDb = new WeakMap<Database, number>();

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_initial_schema',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series')),
          imdb_id TEXT NOT NULL,
          title TEXT NOT NULL,
          year TEXT,
          poster_url TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending', 'downloading', 'available', 'partial', 'failed', 'declined', 'cancelled')),
          version INTEGER NOT NULL DEFAULT 1,
          note TEXT,
          fulfillment_mode TEXT CHECK (fulfillment_mode IN ('download', 'external', 'mixed')),
          fulfillment_note TEXT,
          decline_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_requests_user_id ON requests(user_id);
        CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
        CREATE INDEX IF NOT EXISTS idx_requests_imdb_id ON requests(imdb_id);

        CREATE TABLE IF NOT EXISTS request_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
          season_key INTEGER NOT NULL DEFAULT -1,
          episode_key INTEGER NOT NULL DEFAULT -1,
          episode_title TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending', 'queued', 'downloading', 'available', 'failed', 'declined', 'cancelled')),
          download_id INTEGER REFERENCES downloads(id) ON DELETE SET NULL,
          fulfillment_method TEXT CHECK (fulfillment_method IN ('download', 'external')),
          fulfillment_note TEXT,
          decline_reason TEXT,
          resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          resolved_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (request_id, season_key, episode_key)
        );
        CREATE INDEX IF NOT EXISTS idx_request_items_request_id ON request_items(request_id);
        CREATE INDEX IF NOT EXISTS idx_request_items_status ON request_items(status);
        CREATE INDEX IF NOT EXISTS idx_request_items_download_id ON request_items(download_id);

        CREATE TABLE IF NOT EXISTS downloads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
          request_item_id INTEGER REFERENCES request_items(id) ON DELETE SET NULL,
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series')),
          imdb_id TEXT NOT NULL,
          title TEXT NOT NULL,
          season_key INTEGER NOT NULL DEFAULT -1,
          episode_key INTEGER NOT NULL DEFAULT -1,
          status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'paused', 'validating', 'moving', 'completed', 'failed', 'cancelled')),
          aria2_gid TEXT UNIQUE,
          source_url_redacted TEXT,
          source_fingerprint_json TEXT,
          destination_root TEXT NOT NULL,
          destination_path TEXT NOT NULL,
          staging_dir TEXT NOT NULL,
          collision_policy TEXT NOT NULL DEFAULT 'error' CHECK (collision_policy IN ('error', 'suffix', 'overwrite')),
          jellyfin_naming INTEGER NOT NULL DEFAULT 1 CHECK (jellyfin_naming IN (0, 1)),
          expected_bytes INTEGER,
          downloaded_bytes INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          speed_bytes INTEGER NOT NULL DEFAULT 0,
          eta_seconds INTEGER,
          error_message TEXT,
          created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);
        CREATE INDEX IF NOT EXISTS idx_downloads_request_id ON downloads(request_id);
        CREATE INDEX IF NOT EXISTS idx_downloads_request_item_id ON downloads(request_item_id);
        CREATE INDEX IF NOT EXISTS idx_downloads_created_at ON downloads(created_at);

        CREATE TABLE IF NOT EXISTS idempotency_keys (
          key TEXT PRIMARY KEY,
          route TEXT NOT NULL,
          user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          request_hash TEXT NOT NULL,
          status_code INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at ON idempotency_keys(expires_at);

        CREATE TABLE IF NOT EXISTS event_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          dedupe_key TEXT,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'dead')),
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          next_run_at INTEGER NOT NULL,
          locked_at INTEGER,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_event_jobs_status_next_run ON event_jobs(status, next_run_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_event_jobs_pending_dedupe
          ON event_jobs(dedupe_key)
          WHERE dedupe_key IS NOT NULL AND status = 'pending';
      `);
    },
  },
  {
    version: 2,
    name: '002_download_destination_preferences',
    up(db) {
      const columns = db
        .query<{ name: string }, []>('PRAGMA table_info(downloads)')
        .all()
        .map((c) => c.name);
      if (!columns.includes('destination_base_dir')) {
        db.run('ALTER TABLE downloads ADD COLUMN destination_base_dir TEXT;');
      }
      db.run(`
        CREATE INDEX IF NOT EXISTS idx_downloads_media_imdb_created
          ON downloads(media_type, imdb_id COLLATE NOCASE, created_at DESC, id DESC);

        CREATE TABLE IF NOT EXISTS title_download_preferences (
          media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series')),
          imdb_id TEXT NOT NULL COLLATE NOCASE,
          destination_base_dir TEXT NOT NULL,
          use_jellyfin_naming INTEGER NOT NULL DEFAULT 1 CHECK (use_jellyfin_naming IN (0, 1)),
          smart_naming INTEGER NOT NULL DEFAULT 1 CHECK (smart_naming IN (0, 1)),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (media_type, imdb_id)
        );
      `);
    },
  },
  {
    version: 3,
    name: '003_user_catalog_preferences',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS user_catalog_preferences (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          shelves_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 4,
    name: '004_request_credits_ledger',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS user_credits (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
          daily_allowance_override INTEGER CHECK (daily_allowance_override IS NULL OR daily_allowance_override >= 0),
          last_refill_day TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS credit_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          delta INTEGER NOT NULL CHECK (delta != 0),
          balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
          reason TEXT NOT NULL CHECK (reason IN (
            'initial_grant', 'daily_refill', 'request_spend', 'request_refund', 'admin_adjust'
          )),
          request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
          actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          note TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_credit_ledger_user_created
          ON credit_ledger(user_id, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_credit_ledger_request_id
          ON credit_ledger(request_id) WHERE request_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_spend_once
          ON credit_ledger(request_id)
          WHERE reason = 'request_spend' AND request_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_refund_once
          ON credit_ledger(request_id)
          WHERE reason = 'request_refund' AND request_id IS NOT NULL;
      `);
    },
  },
  {
    version: 5,
    name: '005_notifications_and_targets',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS user_notification_targets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          channel TEXT NOT NULL CHECK (length(trim(channel)) > 0),
          target TEXT NOT NULL COLLATE NOCASE,
          label TEXT,
          is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
          receive_admin_alerts INTEGER NOT NULL DEFAULT 0 CHECK (receive_admin_alerts IN (0, 1)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (user_id, channel, target)
        );
        CREATE INDEX IF NOT EXISTS idx_user_notif_targets_user_channel
          ON user_notification_targets(user_id, channel);

        CREATE TABLE IF NOT EXISTS request_notification_targets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
          channel TEXT NOT NULL CHECK (length(trim(channel)) > 0),
          target TEXT NOT NULL COLLATE NOCASE,
          created_at INTEGER NOT NULL,
          UNIQUE (request_id, channel, target)
        );
        CREATE INDEX IF NOT EXISTS idx_request_notif_targets_request_id
          ON request_notification_targets(request_id);

        CREATE TABLE IF NOT EXISTS notifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          category TEXT NOT NULL CHECK (category IN ('request_created', 'request_resolved', 'download_failed')),
          request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          read_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
          ON notifications(user_id, read_at, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_notifications_request_id
          ON notifications(request_id) WHERE request_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS notification_deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bucket_key TEXT NOT NULL,
          channel TEXT NOT NULL CHECK (length(trim(channel)) > 0),
          recipient_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          target TEXT NOT NULL COLLATE NOCASE,
          notification_id INTEGER REFERENCES notifications(id) ON DELETE SET NULL,
          request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
          event_type TEXT NOT NULL CHECK (event_type IN ('request_created', 'request_resolved', 'download_failed')),
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'suppressed')),
          suppression_reason TEXT,
          created_at INTEGER NOT NULL,
          sent_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_notif_deliveries_bucket_channel_status
          ON notification_deliveries(channel, bucket_key, status, created_at ASC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_notif_deliveries_notification_id
          ON notification_deliveries(notification_id) WHERE notification_id IS NOT NULL;
      `);
    },
  },
  {
    version: 6,
    name: '006_session_client_type',
    up(db) {
      const columns = db
        .query<{ name: string }, []>('PRAGMA table_info(sessions)')
        .all()
        .map((c) => c.name);
      if (!columns.includes('client_type')) {
        db.run(
          "ALTER TABLE sessions ADD COLUMN client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'mobile'));",
        );
      }
    },
  },
  {
    version: 7,
    name: '007_request_hiding_and_source_prefs',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS user_hidden_requests (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
          hidden_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_user_hidden_requests_user
          ON user_hidden_requests(user_id, hidden_at DESC);
        CREATE INDEX IF NOT EXISTS idx_user_hidden_requests_request
          ON user_hidden_requests(request_id);

        CREATE TABLE IF NOT EXISTS user_source_picker_preferences (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          resolution TEXT NOT NULL DEFAULT 'all'
            CHECK (resolution IN ('all', '2160p', '1080p', '720p', '480p')),
          sort_order TEXT NOT NULL DEFAULT 'addon'
            CHECK (sort_order IN ('addon', 'size_desc', 'size_asc')),
          cached_only INTEGER NOT NULL DEFAULT 1 CHECK (cached_only IN (0, 1)),
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 8,
    name: '008_download_subtitles',
    up(db) {
      db.run(`
        CREATE TABLE IF NOT EXISTS download_subtitles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          download_id INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
          provider TEXT NOT NULL,
          provider_file_id TEXT NOT NULL,
          language TEXT NOT NULL,
          extension TEXT NOT NULL,
          release_name TEXT,
          staged_path TEXT NOT NULL,
          final_path TEXT,
          status TEXT NOT NULL CHECK (status IN ('staged', 'moved', 'failed')),
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (download_id, provider, provider_file_id)
        );
        CREATE INDEX IF NOT EXISTS idx_download_subtitles_download_id
          ON download_subtitles(download_id);
      `);
    },
  },
  {
    version: 9,
    name: '009_request_origin',
    up(db) {
      const columns = db
        .query<{ name: string }, []>('PRAGMA table_info(requests)')
        .all()
        .map((c) => c.name);
      if (!columns.includes('origin')) {
        db.run(
          "ALTER TABLE requests ADD COLUMN origin TEXT NOT NULL DEFAULT 'request' CHECK (origin IN ('request', 'direct'));",
        );
      }
    },
  },
  {
    version: 10,
    name: '010_download_source_provider',
    up(db) {
      const columns = db
        .query<{ name: string }, []>('PRAGMA table_info(downloads)')
        .all()
        .map((c) => c.name);
      if (!columns.includes('source_provider')) {
        db.run(
          "ALTER TABLE downloads ADD COLUMN source_provider TEXT NOT NULL DEFAULT 'aiostreams';",
        );
      }
      db.run(`
        UPDATE downloads
        SET source_provider = CASE
          WHEN json_valid(source_fingerprint_json)
            AND json_type(source_fingerprint_json, '$.provider') = 'text'
            AND length(trim(json_extract(source_fingerprint_json, '$.provider'))) > 0
          THEN trim(json_extract(source_fingerprint_json, '$.provider'))
          ELSE 'aiostreams'
        END;
        CREATE INDEX IF NOT EXISTS idx_downloads_provider_status_created
          ON downloads(source_provider, status, created_at DESC, id DESC);
      `);
    },
  },
];

function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Non-fatal on filesystems that ignore POSIX mode bits
  }
}

export type SyncOnlyResult<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Executes a strictly synchronous SQLite write transaction using `BEGIN IMMEDIATE`
 * (or a `SAVEPOINT` when nested). Callbacks must not return a Promise or start
 * unawaited asynchronous database work.
 */
export function withImmediateTx<T>(db: Database, fn: () => SyncOnlyResult<T>): SyncOnlyResult<T> {
  if (fn.constructor?.name === 'AsyncFunction') {
    throw new Error('withImmediateTx callback must be synchronous');
  }

  const depth = txDepthByDb.get(db) ?? 0;
  const isRoot = depth === 0;
  const savepointName = `sp_${depth}`;

  if (isRoot) {
    db.run('BEGIN IMMEDIATE');
  } else {
    db.run(`SAVEPOINT ${savepointName}`);
  }

  txDepthByDb.set(db, depth + 1);

  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as { then?: unknown }).then === 'function'
    ) {
      const maybeCatch = (result as unknown as { catch?: (onRejected: () => void) => unknown })
        .catch;
      if (typeof maybeCatch === 'function') {
        maybeCatch.call(result, () => {
          // Suppress unhandled rejection from rejected thenable returned to sync tx
        });
      }
      throw new Error('withImmediateTx callback must be synchronous');
    }

    if (isRoot) {
      db.run('COMMIT');
    } else {
      db.run(`RELEASE SAVEPOINT ${savepointName}`);
    }
    return result;
  } catch (err) {
    try {
      if (isRoot) {
        db.run('ROLLBACK');
      } else {
        db.run(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        db.run(`RELEASE SAVEPOINT ${savepointName}`);
      }
    } catch {
      // Preserve the original failure when rollback cannot run
    }
    throw err;
  } finally {
    if (depth === 0) {
      txDepthByDb.delete(db);
    } else {
      txDepthByDb.set(db, depth);
    }
  }
}

export function backupDatabase(db: Database, targetPath: string): string {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  db.query('VACUUM INTO ?').run(targetPath);
  tryChmod(targetPath, 0o600);
  return targetPath;
}

export function runMigrations(db: Database, options: RunMigrationsOptions = {}): number[] {
  const allMigrations = [...MIGRATIONS, ...(options.extraMigrations ?? [])].sort(
    (a, b) => a.version - b.version,
  );

  const seenVersions = new Set<number>();
  for (const migration of allMigrations) {
    if (seenVersions.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    seenVersions.add(migration.version);
  }

  const existingTables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);

  const hasMigrationsTable = existingTables.includes('schema_migrations');
  const appliedVersions = new Set<number>();

  if (hasMigrationsTable) {
    const rows = db
      .query<{ version: number }, []>('SELECT version FROM schema_migrations')
      .all();
    for (const row of rows) {
      appliedVersions.add(row.version);
    }
  }

  const pending = allMigrations.filter((migration) => !appliedVersions.has(migration.version));
  if (pending.length === 0) {
    return [];
  }

  const isFileDb = Boolean(options.dbPath && options.dbPath !== ':memory:');
  if (isFileDb && existingTables.length > 0) {
    const backupDir =
      options.backupDir ?? path.join(path.dirname(options.dbPath!), 'backups');
    const targetVersion = pending[pending.length - 1]!.version;
    const stamp = Date.now();
    const suffix = Math.random().toString(16).slice(2, 8);
    const backupFile = path.join(
      backupDir,
      `bro-watch-pre-v${targetVersion}-${stamp}-${suffix}.db`,
    );
    backupDatabase(db, backupFile);
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedNow: number[] = [];
  for (const migration of pending) {
    withImmediateTx(db, () => {
      migration.up(db);
      db.query(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, Date.now());
    });
    appliedNow.push(migration.version);
  }

  return appliedNow;
}

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): Database {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    const parentDir = path.dirname(dbPath);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }

  const db = new Database(dbPath, { create: true });

  if (!isMemory) {
    db.run('PRAGMA journal_mode = WAL;');
    tryChmod(dbPath, 0o600);
  }
  db.run('PRAGMA foreign_keys = ON;');
  db.run('PRAGMA busy_timeout = 5000;');
  db.run('PRAGMA synchronous = NORMAL;');

  runMigrations(db, {
    dbPath,
    backupDir: options.backupDir,
    extraMigrations: options.extraMigrations,
  });

  return db;
}

export function checkDatabaseHealth(db: Database): { ok: boolean; detail?: string } {
  try {
    const row = db.query<{ ok: number }, []>('SELECT 1 AS ok').get();
    if (row?.ok !== 1) {
      return { ok: false, detail: 'Database unavailable' };
    }
    db.run('BEGIN IMMEDIATE');
    db.run('ROLLBACK');
    return { ok: true };
  } catch {
    try {
      db.run('ROLLBACK');
    } catch {
      // Ignore rollback error if transaction never started
    }
    return { ok: false, detail: 'Database unavailable' };
  }
}
