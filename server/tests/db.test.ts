import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MIGRATIONS,
  backupDatabase,
  checkDatabaseHealth,
  openDatabase,
  runMigrations,
  withImmediateTx,
  type Migration,
} from '../src/db';
import { maskManifestHost, redactSecrets, sanitizeErrorMessage } from '../src/security/redact';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'bro-watch-db-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SQLite database initialization and migrations', () => {
  test('opens file DB with WAL mode, foreign keys ON, busy_timeout 5000, and creates all tables', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bro-watch.db');
    const db = openDatabase(dbPath, { backupDir: path.join(dir, 'backups') });

    try {
      const journalMode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
      const foreignKeys = db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get();
      const busyTimeout = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get();

      expect(journalMode?.journal_mode.toLowerCase()).toBe('wal');
      expect(foreignKeys?.foreign_keys).toBe(1);
      expect(busyTimeout?.timeout).toBe(5000);

      const tables = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => row.name);

      expect(tables).toEqual([
        'credit_ledger',
        'download_subtitles',
        'downloads',
        'event_jobs',
        'idempotency_keys',
        'notification_deliveries',
        'notifications',
        'request_items',
        'request_notification_targets',
        'requests',
        'schema_migrations',
        'sessions',
        'settings',
        'title_download_preferences',
        'user_catalog_preferences',
        'user_credits',
        'user_hidden_requests',
        'user_notification_targets',
        'user_source_picker_preferences',
        'users',
      ]);

      const prefColumns = db
        .query<{ name: string }, []>('PRAGMA table_info(user_catalog_preferences)')
        .all()
        .map((c) => c.name);
      expect(prefColumns).toEqual(['user_id', 'shelves_json', 'updated_at']);
      expect(prefColumns).not.toContain('hide_in_jellyfin');

      const migrationNames = db
        .query<{ version: number; name: string }, []>(
          'SELECT version, name FROM schema_migrations ORDER BY version',
        )
        .all();
      expect(migrationNames).toContainEqual({
        version: 3,
        name: '003_user_catalog_preferences',
      });
      expect(migrationNames).toContainEqual({
        version: 4,
        name: '004_request_credits_ledger',
      });
      expect(migrationNames).toContainEqual({
        version: 5,
        name: '005_notifications_and_targets',
      });
      expect(migrationNames).toContainEqual({
        version: 6,
        name: '006_session_client_type',
      });
      expect(migrationNames).toContainEqual({
        version: 7,
        name: '007_request_hiding_and_source_prefs',
      });
      expect(migrationNames).toContainEqual({
        version: 8,
        name: '008_download_subtitles',
      });

      const sessionColumns = db
        .query<{ name: string }, []>('PRAGMA table_info(sessions)')
        .all()
        .map((c) => c.name);
      expect(sessionColumns).toContain('client_type');

      expect(checkDatabaseHealth(db)).toEqual({ ok: true });
    } finally {
      db.close();
    }
  });

  test('migrations are idempotent on repeated openDatabase calls', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bro-watch.db');

    const db1 = openDatabase(dbPath, { backupDir: path.join(dir, 'backups') });
    const count1 = db1
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM schema_migrations')
      .get();
    db1.close();

    const db2 = openDatabase(dbPath, { backupDir: path.join(dir, 'backups') });
    const count2 = db2
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM schema_migrations')
      .get();
    db2.close();

    expect(count1?.count).toBeGreaterThanOrEqual(1);
    expect(count2?.count).toBe(count1?.count);
  });

  test('enforces UNIQUE(request_id, season_key, episode_key) including (-1, -1) movie sentinel and FK cascades', () => {
    const db = openDatabase(':memory:');
    const now = Date.now();

    try {
      const userId = Number(
        db
          .query(
            'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('alice', 'hash', 'user', now, now).lastInsertRowid,
      );

      const reqId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, 'movie', 'tt1375666', 'Inception', 'pending', 1, ?, ?)`,
          )
          .run(userId, now, now).lastInsertRowid,
      );

      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (?, -1, -1, 'pending', ?, ?)`,
      ).run(reqId, now, now);

      expect(() => {
        db.query(
          `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
           VALUES (?, -1, -1, 'pending', ?, ?)`,
        ).run(reqId, now, now);
      }).toThrow();

      // Episode keys (1, 1) and (1, 2) are distinct
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (?, 1, 1, 'pending', ?, ?)`,
      ).run(reqId, now, now);
      db.query(
        `INSERT INTO request_items (request_id, season_key, episode_key, status, created_at, updated_at)
         VALUES (?, 1, 2, 'pending', ?, ?)`,
      ).run(reqId, now, now);

      // Deleting user cascades to requests, request_items, and user_catalog_preferences
      db.query(
        `INSERT INTO user_catalog_preferences (user_id, shelves_json, updated_at)
         VALUES (?, '[]', ?)`,
      ).run(userId, now);

      db.query('DELETE FROM users WHERE id = ?').run(userId);
      const remainingItems = db
        .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM request_items')
        .get();
      expect(remainingItems?.count).toBe(0);

      const remainingPrefs = db
        .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_catalog_preferences')
        .get();
      expect(remainingPrefs?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  test('withImmediateTx commits, rolls back on error, supports nested savepoints, and rejects async callbacks before execution', async () => {
    const db = openDatabase(':memory:');
    const now = Date.now();

    try {
      withImmediateTx(db, () => {
        db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          'k1',
          '"v1"',
          now,
        );
      });

      expect(() => {
        withImmediateTx(db, () => {
          db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            'k2',
            '"v2"',
            now,
          );
          throw new Error('rollback outer');
        });
      }).toThrow('rollback outer');

      // Nested savepoint: inner error caught preserves outer work
      withImmediateTx(db, () => {
        db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          'k3',
          '"v3"',
          now,
        );

        try {
          withImmediateTx(db, () => {
            db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
              'k4',
              '"v4"',
              now,
            );
            throw new Error('rollback inner');
          });
        } catch {
          // caught inner failure
        }
      });

      // Async function must be rejected BEFORE starting tx so neither pre- nor post-await writes run
      expect(() => {
        withImmediateTx(db, (async () => {
          db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            'k5_before_await',
            '"v5"',
            now,
          );
          await Promise.resolve();
          db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            'k5_after_await',
            '"v5"',
            now,
          );
        }) as unknown as () => void);
      }).toThrow('withImmediateTx callback must be synchronous');

      // Plain function returning a rejected Promise must roll back cleanly without unhandled rejection
      expect(() => {
        withImmediateTx(db, (() => {
          db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            'k6_thenable',
            '"v6"',
            now,
          );
          return Promise.reject(new Error('late promise rejection'));
        }) as unknown as () => void);
      }).toThrow('withImmediateTx callback must be synchronous');

      // Flush microtasks to verify no post-await write occurred
      await Promise.resolve();
      await Promise.resolve();

      const keys = db
        .query<{ key: string }, []>('SELECT key FROM settings ORDER BY key')
        .all()
        .map((r) => r.key);
      expect(keys).toEqual(['k1', 'k3']);
    } finally {
      db.close();
    }
  });

  test('creates a VACUUM INTO pre-migration backup when applying pending migrations to an existing DB', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bro-watch.db');
    const backupDir = path.join(dir, 'backups');

    const db = openDatabase(dbPath, { backupDir });
    const now = Date.now();
    db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'marker',
      '"before-v2"',
      now,
    );

    const extraMigrations: Migration[] = [
      {
        version: 999,
        name: 'test_add_dummy_table',
        up(targetDb) {
          targetDb.run('CREATE TABLE dummy_test_v999 (id INTEGER PRIMARY KEY)');
        },
      },
    ];

    const applied = runMigrations(db, {
      dbPath,
      backupDir,
      extraMigrations,
    });
    db.close();

    expect(applied).toEqual([999]);
    expect(existsSync(backupDir)).toBe(true);
    const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
    expect(backups.length).toBe(1);

    const backupDb = new Database(path.join(backupDir, backups[0]!), { readonly: true });
    try {
      const marker = backupDb
        .query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?')
        .get('marker');
      expect(marker?.value_json).toBe('"before-v2"');

      const dummyTable = backupDb
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dummy_test_v999'",
        )
        .get();
      expect(dummyTable).toBeNull();
    } finally {
      backupDb.close();
    }
  });

  test('backupDatabase creates a readable online snapshot via VACUUM INTO', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'source.db');
    const snapshotPath = path.join(dir, 'snapshots', 'snap.db');
    const db = openDatabase(dbPath);
    db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)').run(
      'snapKey',
      'true',
      Date.now(),
    );

    backupDatabase(db, snapshotPath);
    db.close();

    const snap = new Database(snapshotPath, { readonly: true });
    try {
      const row = snap
        .query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?')
        .get('snapKey');
      expect(row?.value_json).toBe('true');
    } finally {
      snap.close();
    }
  });

  test('migration 004 enforces credit ledger constraints, single spend/refund unique partial indexes, FK cascades, and upgrades v3 DBs with backup', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v3-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v3Db = new Database(dbPath, { create: true });
    v3Db.run('PRAGMA foreign_keys = ON;');
    v3Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 3)) {
      migration.up(v3Db);
      v3Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }
    const adminId = Number(
      v3Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('admin', 'hash', 'admin', now, now).lastInsertRowid,
    );
    const aliceId = Number(
      v3Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('alice', 'hash', 'user', now, now).lastInsertRowid,
    );
    v3Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(backups[0]).toContain(`pre-v${latestVersion}`);

      expect(() => {
        db.query(
          'INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at) VALUES (?, -1, NULL, ?, ?)',
        ).run(aliceId, '2026-12-24', now);
      }).toThrow();

      expect(() => {
        db.query(
          'INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at) VALUES (?, 5, -1, ?, ?)',
        ).run(aliceId, '2026-12-24', now);
      }).toThrow();

      db.query(
        'INSERT INTO user_credits (user_id, balance, daily_allowance_override, last_refill_day, updated_at) VALUES (?, 5, 0, ?, ?)',
      ).run(aliceId, '2026-12-24', now);

      expect(() => {
        db.query(
          `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, created_at)
           VALUES (?, 0, 5, 'daily_refill', ?)`,
        ).run(aliceId, now);
      }).toThrow();

      expect(() => {
        db.query(
          `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, created_at)
           VALUES (?, -6, -1, 'admin_adjust', ?)`,
        ).run(aliceId, now);
      }).toThrow();

      const reqId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, 'movie', 'tt1375666', 'Inception', 'pending', 1, ?, ?)`,
          )
          .run(aliceId, now, now).lastInsertRowid,
      );

      db.query(
        `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, created_at)
         VALUES (?, -1, 4, 'request_spend', ?, ?, ?)`,
      ).run(aliceId, reqId, aliceId, now);

      expect(() => {
        db.query(
          `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, created_at)
           VALUES (?, -1, 3, 'request_spend', ?, ?, ?)`,
        ).run(aliceId, reqId, aliceId, now);
      }).toThrow();

      db.query(
        `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, created_at)
         VALUES (?, 1, 5, 'request_refund', ?, ?, ?)`,
      ).run(aliceId, reqId, adminId, now);

      expect(() => {
        db.query(
          `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, request_id, actor_user_id, created_at)
           VALUES (?, 1, 6, 'request_refund', ?, ?, ?)`,
        ).run(aliceId, reqId, adminId, now);
      }).toThrow();

      db.query('DELETE FROM users WHERE id = ?').run(adminId);
      const refundRow = db
        .query<{ actor_user_id: number | null }, [number]>(
          "SELECT actor_user_id FROM credit_ledger WHERE request_id = ? AND reason = 'request_refund'",
        )
        .get(reqId);
      expect(refundRow?.actor_user_id).toBeNull();

      db.query('DELETE FROM requests WHERE id = ?').run(reqId);
      const afterReqDelete = db
        .query<{ count: number }, []>(
          'SELECT COUNT(*) AS count FROM credit_ledger WHERE request_id IS NULL',
        )
        .get();
      expect(afterReqDelete?.count).toBe(2);

      db.query('DELETE FROM users WHERE id = ?').run(aliceId);
      expect(
        db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_credits').get()?.count,
      ).toBe(0);
      expect(
        db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM credit_ledger').get()?.count,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  test('migration 005 enforces channel-agnostic checks, NOCASE uniqueness, FK cascades, and upgrades v4 DBs with backup', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v4-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v4Db = new Database(dbPath, { create: true });
    v4Db.run('PRAGMA foreign_keys = ON;');
    v4Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 4)) {
      migration.up(v4Db);
      v4Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }
    const aliceId = Number(
      v4Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('alice', 'hash', 'user', now, now).lastInsertRowid,
    );
    v4Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(backups[0]).toContain(`pre-v${latestVersion}`);

      expect(() => {
        db.query(
          `INSERT INTO user_notification_targets (user_id, channel, target, created_at, updated_at)
           VALUES (?, '   ', 'alice@example.com', ?, ?)`,
        ).run(aliceId, now, now);
      }).toThrow();

      db.query(
        `INSERT INTO user_notification_targets (user_id, channel, target, is_default, receive_admin_alerts, created_at, updated_at)
         VALUES (?, 'email', 'Alice@Example.com', 1, 0, ?, ?)`,
      ).run(aliceId, now, now);

      expect(() => {
        db.query(
          `INSERT INTO user_notification_targets (user_id, channel, target, created_at, updated_at)
           VALUES (?, 'email', 'alice@example.com', ?, ?)`,
        ).run(aliceId, now, now);
      }).toThrow();

      db.query(
        `INSERT INTO user_notification_targets (user_id, channel, target, created_at, updated_at)
         VALUES (?, 'telegram', '123456789', ?, ?)`,
      ).run(aliceId, now, now);

      const reqId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
             VALUES (?, 'movie', 'tt1375666', 'Inception', 'pending', 1, ?, ?)`,
          )
          .run(aliceId, now, now).lastInsertRowid,
      );

      db.query(
        `INSERT INTO request_notification_targets (request_id, channel, target, created_at)
         VALUES (?, 'email', 'Alice@Example.com', ?)`,
      ).run(reqId, now);

      expect(() => {
        db.query(
          `INSERT INTO request_notification_targets (request_id, channel, target, created_at)
           VALUES (?, 'email', 'alice@example.com', ?)`,
        ).run(reqId, now);
      }).toThrow();

      const notifId = Number(
        db
          .query(
            `INSERT INTO notifications (user_id, category, request_id, title, body, metadata_json, created_at)
             VALUES (?, 'request_resolved', ?, 'Ready', 'Inception is ready', '{}', ?)`,
          )
          .run(aliceId, reqId, now).lastInsertRowid,
      );

      db.query(
        `INSERT INTO notification_deliveries (
           bucket_key, channel, recipient_user_id, target, notification_id, request_id,
           event_type, payload_json, status, created_at
         ) VALUES (?, 'email', ?, 'alice@example.com', ?, ?, 'request_resolved', '{}', 'pending', ?)`,
      ).run(`user:${aliceId}`, aliceId, notifId, reqId, now);

      db.query('DELETE FROM requests WHERE id = ?').run(reqId);
      expect(
        db
          .query<{ count: number }, []>(
            'SELECT COUNT(*) AS count FROM request_notification_targets',
          )
          .get()?.count,
      ).toBe(0);
      const notifAfterReqDelete = db
        .query<{ request_id: number | null }, [number]>(
          'SELECT request_id FROM notifications WHERE id = ?',
        )
        .get(notifId);
      expect(notifAfterReqDelete?.request_id).toBeNull();

      db.query('DELETE FROM users WHERE id = ?').run(aliceId);
      expect(
        db
          .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_notification_targets')
          .get()?.count,
      ).toBe(0);
      expect(
        db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM notifications').get()?.count,
      ).toBe(0);
      expect(
        db
          .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM notification_deliveries')
          .get()?.count,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  test('migration 006 adds client_type with CHECK constraint, backfills pre-existing sessions to web, and creates pre-v6 backup on v5 upgrade', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v5-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v5Db = new Database(dbPath, { create: true });
    v5Db.run('PRAGMA foreign_keys = ON;');
    v5Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 5)) {
      migration.up(v5Db);
      v5Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }
    const aliceId = Number(
      v5Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('alice', 'hash', 'user', now, now).lastInsertRowid,
    );
    v5Db
      .query(
        'INSERT INTO sessions (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(aliceId, 'legacy_token_hash_001', now + 86_400_000, now);
    v5Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(backups[0]).toContain(`pre-v${latestVersion}`);

      const backupDb = new Database(path.join(backupDir, backups[0]!), { readonly: true });
      try {
        const backupColumns = backupDb
          .query<{ name: string }, []>('PRAGMA table_info(sessions)')
          .all()
          .map((c) => c.name);
        expect(backupColumns).not.toContain('client_type');
      } finally {
        backupDb.close();
      }

      const backfilled = db
        .query<{ client_type: string }, [string]>(
          'SELECT client_type FROM sessions WHERE token_hash = ?',
        )
        .get('legacy_token_hash_001');
      expect(backfilled?.client_type).toBe('web');

      db.query(
        'INSERT INTO sessions (user_id, token_hash, client_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(aliceId, 'mobile_token_hash_001', 'mobile', now + 86_400_000, now);
      const mobileRow = db
        .query<{ client_type: string }, [string]>(
          'SELECT client_type FROM sessions WHERE token_hash = ?',
        )
        .get('mobile_token_hash_001');
      expect(mobileRow?.client_type).toBe('mobile');

      expect(() => {
        db.query(
          'INSERT INTO sessions (user_id, token_hash, client_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(aliceId, 'invalid_client_type_001', 'desktop', now + 86_400_000, now);
      }).toThrow();

      expect(() => {
        db.query(
          'INSERT INTO sessions (user_id, token_hash, client_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(aliceId, 'null_client_type_001', null, now + 86_400_000, now);
      }).toThrow();
    } finally {
      db.close();
    }
  });

  test('migration 007 creates user_hidden_requests and user_source_picker_preferences with CHECK constraints, cascades, and pre-v7 backup on v6 upgrade', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v6-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v6Db = new Database(dbPath, { create: true });
    v6Db.run('PRAGMA foreign_keys = ON;');
    v6Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 6)) {
      migration.up(v6Db);
      v6Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }
    const adminId = Number(
      v6Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('admin', 'hash', 'admin', now, now).lastInsertRowid,
    );
    const aliceId = Number(
      v6Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('alice', 'hash', 'user', now, now).lastInsertRowid,
    );
    const req1Id = Number(
      v6Db
        .query(
          `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
           VALUES (?, 'movie', 'tt1375666', 'Inception', 'available', 1, ?, ?)`,
        )
        .run(aliceId, now, now).lastInsertRowid,
    );
    const req2Id = Number(
      v6Db
        .query(
          `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
           VALUES (?, 'movie', 'tt0816692', 'Interstellar', 'available', 1, ?, ?)`,
        )
        .run(aliceId, now, now).lastInsertRowid,
    );
    v6Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(backups[0]).toContain(`pre-v${latestVersion}`);

      const backupDb = new Database(path.join(backupDir, backups[0]!), { readonly: true });
      try {
        const backupTables = backupDb
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user_hidden_requests', 'user_source_picker_preferences')",
          )
          .all();
        expect(backupTables).toHaveLength(0);
      } finally {
        backupDb.close();
      }

      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(aliceId, req1Id, now);
      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(adminId, req1Id, now);
      db.query(
        'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
      ).run(aliceId, req2Id, now);

      expect(() => {
        db.query(
          'INSERT INTO user_hidden_requests (user_id, request_id, hidden_at) VALUES (?, ?, ?)',
        ).run(aliceId, req1Id, now + 1);
      }).toThrow();

      expect(() => {
        db.query(
          `INSERT INTO user_source_picker_preferences (user_id, resolution, sort_order, cached_only, updated_at)
           VALUES (?, '4k', 'addon', 1, ?)`,
        ).run(adminId, now);
      }).toThrow();

      expect(() => {
        db.query(
          `INSERT INTO user_source_picker_preferences (user_id, resolution, sort_order, cached_only, updated_at)
           VALUES (?, '1080p', 'newest', 1, ?)`,
        ).run(adminId, now);
      }).toThrow();

      expect(() => {
        db.query(
          `INSERT INTO user_source_picker_preferences (user_id, resolution, sort_order, cached_only, updated_at)
           VALUES (?, '1080p', 'addon', 2, ?)`,
        ).run(adminId, now);
      }).toThrow();

      db.query(
        `INSERT INTO user_source_picker_preferences (user_id, resolution, sort_order, cached_only, updated_at)
         VALUES (?, '480p', 'size_asc', 0, ?)`,
      ).run(adminId, now);

      db.query('DELETE FROM requests WHERE id = ?').run(req1Id);
      const remainingHiddenAfterReqDelete = db
        .query<{ user_id: number; request_id: number }, []>(
          'SELECT user_id, request_id FROM user_hidden_requests',
        )
        .all();
      expect(remainingHiddenAfterReqDelete).toEqual([{ user_id: aliceId, request_id: req2Id }]);

      db.query('DELETE FROM users WHERE id = ?').run(aliceId);
      expect(
        db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM user_hidden_requests').get()
          ?.count,
      ).toBe(0);

      db.query('DELETE FROM users WHERE id = ?').run(adminId);
      expect(
        db
          .query<{ count: number }, []>(
            'SELECT COUNT(*) AS count FROM user_source_picker_preferences',
          )
          .get()?.count,
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  test('migration 009 adds origin with CHECK constraint, backfills pre-existing requests to request, and creates pre-v9 backup on v8 upgrade', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v8-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v8Db = new Database(dbPath, { create: true });
    v8Db.run('PRAGMA foreign_keys = ON;');
    v8Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 8)) {
      migration.up(v8Db);
      v8Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }
    const aliceId = Number(
      v8Db
        .query(
          'INSERT INTO users (username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('alice', 'hash', 'user', now, now).lastInsertRowid,
    );
    const legacyReqId = Number(
      v8Db
        .query(
          `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, created_at, updated_at)
           VALUES (?, 'movie', 'tt1375666', 'Inception', 'pending', 1, ?, ?)`,
        )
        .run(aliceId, now, now).lastInsertRowid,
    );
    v8Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const migrationNames = db
        .query<{ version: number; name: string }, []>(
          'SELECT version, name FROM schema_migrations ORDER BY version',
        )
        .all();
      expect(migrationNames).toContainEqual({
        version: 9,
        name: '009_request_origin',
      });

      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      const latestVersion = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(backups[0]).toContain(`pre-v${latestVersion}`);

      const backupDb = new Database(path.join(backupDir, backups[0]!), { readonly: true });
      try {
        const backupColumns = backupDb
          .query<{ name: string }, []>('PRAGMA table_info(requests)')
          .all()
          .map((c) => c.name);
        expect(backupColumns).not.toContain('origin');
      } finally {
        backupDb.close();
      }

      const backfilled = db
        .query<{ origin: string }, [number]>('SELECT origin FROM requests WHERE id = ?')
        .get(legacyReqId);
      expect(backfilled?.origin).toBe('request');

      const directReqId = Number(
        db
          .query(
            `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, origin, created_at, updated_at)
             VALUES (?, 'movie', 'tt0816692', 'Interstellar', 'downloading', 1, 'direct', ?, ?)`,
          )
          .run(aliceId, now, now).lastInsertRowid,
      );
      expect(
        db
          .query<{ origin: string }, [number]>('SELECT origin FROM requests WHERE id = ?')
          .get(directReqId)?.origin,
      ).toBe('direct');

      expect(() => {
        db.query(
          `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, origin, created_at, updated_at)
           VALUES (?, 'movie', 'tt0133093', 'Matrix', 'pending', 1, 'manual', ?, ?)`,
        ).run(aliceId, now, now);
      }).toThrow();

      expect(() => {
        db.query(
          `INSERT INTO requests (user_id, media_type, imdb_id, title, status, version, origin, created_at, updated_at)
           VALUES (?, 'movie', 'tt0133093', 'Matrix', 'pending', 1, NULL, ?, ?)`,
        ).run(aliceId, now, now);
      }).toThrow();
    } finally {
      db.close();
    }
  });

  test('migration 010 adds indexed source_provider, safely backfills NULL/corrupt/non-string fingerprints to aiostreams, and creates pre-v10 backup (V04)', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'v9-upgrade.db');
    const backupDir = path.join(dir, 'backups');

    const v9Db = new Database(dbPath, { create: true });
    v9Db.run('PRAGMA foreign_keys = ON;');
    v9Db.run(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 9)) {
      migration.up(v9Db);
      v9Db
        .query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, now);
    }

    const insertLegacyDownload = v9Db.query(
      `INSERT INTO downloads (
        media_type, imdb_id, title, season_key, episode_key, status,
        source_fingerprint_json, destination_root, destination_path, staging_dir,
        collision_policy, jellyfin_naming, created_at, updated_at
      ) VALUES ('movie', ?, ?, -1, -1, 'completed', ?, '/media', '/media/x.mkv', '/media/.incomplete/1', 'error', 1, ?, ?)`,
    );

    const nullFpId = Number(
      insertLegacyDownload.run('tt0000001', 'Null FP', null, now, now).lastInsertRowid,
    );
    const noProvId = Number(
      insertLegacyDownload.run('tt0000002', 'No Provider Key', '{"resolution":"1080p"}', now, now)
        .lastInsertRowid,
    );
    const corruptJsonId = Number(
      insertLegacyDownload.run('tt0000003', 'Corrupt JSON', '{not valid json', now, now)
        .lastInsertRowid,
    );
    const numericProvId = Number(
      insertLegacyDownload.run('tt0000004', 'Numeric Provider', '{"provider":123}', now, now)
        .lastInsertRowid,
    );
    const emptyProvId = Number(
      insertLegacyDownload.run('tt0000005', 'Whitespace Provider', '{"provider":"   "}', now, now)
        .lastInsertRowid,
    );
    const openlistId = Number(
      insertLegacyDownload.run('tt0000006', 'OpenList', '{"provider":"openlist"}', now, now)
        .lastInsertRowid,
    );
    const directId = Number(
      insertLegacyDownload.run('tt0000007', 'Direct', '{"provider":"direct_url"}', now, now)
        .lastInsertRowid,
    );
    const customId = Number(
      insertLegacyDownload.run('tt0000008', 'Custom', '{"provider":" webdav "}', now, now)
        .lastInsertRowid,
    );
    v9Db.close();

    const db = openDatabase(dbPath, { backupDir });
    try {
      const migrationNames = db
        .query<{ version: number; name: string }, []>(
          'SELECT version, name FROM schema_migrations ORDER BY version',
        )
        .all();
      expect(migrationNames).toContainEqual({
        version: 10,
        name: '010_download_source_provider',
      });

      const backups = readdirSync(backupDir).filter((file) => file.endsWith('.db'));
      expect(backups.length).toBe(1);
      expect(backups[0]).toContain('pre-v10');

      const backupDb = new Database(path.join(backupDir, backups[0]!), { readonly: true });
      try {
        const backupColumns = backupDb
          .query<{ name: string }, []>('PRAGMA table_info(downloads)')
          .all()
          .map((c) => c.name);
        expect(backupColumns).not.toContain('source_provider');
      } finally {
        backupDb.close();
      }

      const indexRow = db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_downloads_provider_status_created'",
        )
        .get();
      expect(indexRow?.name).toBe('idx_downloads_provider_status_created');

      const getProvider = (id: number) =>
        db
          .query<{ source_provider: string }, [number]>(
            'SELECT source_provider FROM downloads WHERE id = ?',
          )
          .get(id)?.source_provider;

      expect(getProvider(nullFpId)).toBe('aiostreams');
      expect(getProvider(noProvId)).toBe('aiostreams');
      expect(getProvider(corruptJsonId)).toBe('aiostreams');
      expect(getProvider(numericProvId)).toBe('aiostreams');
      expect(getProvider(emptyProvId)).toBe('aiostreams');
      expect(getProvider(openlistId)).toBe('openlist');
      expect(getProvider(directId)).toBe('direct_url');
      expect(getProvider(customId)).toBe('webdav');
    } finally {
      db.close();
    }
  });
});

describe('Secret redaction and host masking', () => {
  test('redactSecrets scrubs configured manifest URLs, stream tokens, headers, and query params', () => {
    const manifestUrl =
      'https://addon.example.com/secret-config-blob-xyz987/manifest.json?apikey=myAddonKey123';
    const jellyfinKey = 'jf_super_secret_api_key_999';

    const rawLog = [
      `Failed fetching ${manifestUrl}`,
      `Base prefix https://addon.example.com/secret-config-blob-xyz987/stream/movie/tt1375666.json`,
      `Stream URL https://cdn.example.net/dl/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6/movie.mkv?token=signedTok777&sig=hmac999`,
      `Proxy auth https://alice:s3cr3tPass@proxy.example.com:8080/path`,
      `Authorization: MediaBrowser Token="${jellyfinKey}"`,
      `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig`,
      `X-Emby-Token: ${jellyfinKey}`,
      `Cookie: bw_session=opaque_session_token_value_12345`,
      `{"x-emby-token":"${jellyfinKey}","authorization":"Bearer tok123"}`,
    ].join('\n');

    const scrubbed = redactSecrets(rawLog, [manifestUrl, jellyfinKey]);

    expect(scrubbed).not.toContain('secret-config-blob-xyz987');
    expect(scrubbed).not.toContain('myAddonKey123');
    expect(scrubbed).not.toContain('jf_super_secret_api_key_999');
    expect(scrubbed).not.toContain('signedTok777');
    expect(scrubbed).not.toContain('hmac999');
    expect(scrubbed).not.toContain('s3cr3tPass');
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(scrubbed).not.toContain('opaque_session_token_value_12345');
    expect(scrubbed).not.toContain('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6');
    expect(scrubbed).toContain('[REDACTED]');
  });

  test('sanitizeErrorMessage scrubs secrets from Error objects', () => {
    const secretKey = 'very-secret-jellyfin-key-888';
    const err = new Error(
      `Upstream 502 from https://media.example.org/Library/Refresh?api_key=${secretKey} (X-Emby-Token: ${secretKey})`,
    );

    const safe = sanitizeErrorMessage(err, [secretKey]);
    expect(safe).not.toContain(secretKey);
    expect(safe).toContain('[REDACTED]');
  });

  test('maskManifestHost extracts host safely without credentials, path, or query', () => {
    expect(
      maskManifestHost(
        'https://user:pass@addon.example.com:8443/very/secret/manifest.json?key=abc',
      ),
    ).toBe('addon.example.com:8443');
    expect(maskManifestHost('https://addon.example.com/secret/manifest.json')).toBe(
      'addon.example.com',
    );
    expect(maskManifestHost('not-a-valid-url')).toBeNull();
    expect(maskManifestHost('')).toBeNull();
    expect(maskManifestHost(null)).toBeNull();
  });
});
