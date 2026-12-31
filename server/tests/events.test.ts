import { afterEach, describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { withImmediateTx } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { OutboxWorker, enqueueOutboxJob } from '../src/events/outbox';
import { createAppRuntime, type AppRuntime } from '../src/index';

const runtimes: AppRuntime[] = [];

function makeRuntime(): AppRuntime {
  const runtime = createAppRuntime({
    config: loadConfig({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'AdminPassword123!',
    }),
    dbPath: ':memory:',
  });
  runtimes.push(runtime);
  return runtime;
}

async function loginAs(
  app: AppRuntime['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return `${SESSION_COOKIE_NAME}=${match![1]}`;
}

afterEach(() => {
  while (runtimes.length > 0) {
    runtimes.pop()?.close();
  }
});

describe('DomainEventBus', () => {
  test('delivers typed events, supports unsubscribe, isolates sync/async listener failures, and redacts errors', async () => {
    const loggedErrors: string[] = [];
    const secretToken = 'super_secret_event_token_987';
    const bus = new DomainEventBus({
      getSecrets: () => [secretToken],
      onError(_event, redactedMessage) {
        loggedErrors.push(redactedMessage);
      },
    });

    const received: number[] = [];

    bus.on('download.completed', () => {
      throw new Error(`Sync boom with ${secretToken}`);
    });
    bus.on('download.completed', async () => {
      throw new Error(`Async boom with X-Emby-Token: ${secretToken}`);
    });
    const unsubscribe = bus.on('download.completed', (payload) => {
      received.push(payload.downloadId);
    });

    bus.emit('download.completed', { downloadId: 42, destinationPath: '/media/movies/test.mkv' });
    // Flush microtasks for async listener rejection
    await Promise.resolve();
    await Promise.resolve();

    expect(received).toEqual([42]);
    expect(loggedErrors.length).toBe(2);
    for (const msg of loggedErrors) {
      expect(msg).not.toContain(secretToken);
      expect(msg).toContain('[REDACTED]');
    }

    unsubscribe();
    bus.emit('download.completed', { downloadId: 99 });
    expect(received).toEqual([42]);
  });
});

describe('SQLite OutboxWorker and /api/outbox admin endpoints', () => {
  test('enqueueOutboxJob participates in caller transaction and coalesces pending dedupe keys', () => {
    const { db } = makeRuntime();

    // Rolled-back transaction rolls back event_jobs insert
    expect(() => {
      withImmediateTx(db, () => {
        enqueueOutboxJob(db, {
          eventType: 'jellyfin.refresh',
          dedupeKey: 'jellyfin:/media/tv',
          payload: { root: '/media/tv', episode: 1 },
        });
        throw new Error('abort domain tx');
      });
    }).toThrow('abort domain tx');

    const afterRollback = db
      .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM event_jobs')
      .get();
    expect(afterRollback?.count).toBe(0);

    // Committed tx persists and coalesces pending dedupe_key
    let firstId = 0;
    let secondId = 0;
    withImmediateTx(db, () => {
      const first = enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/tv',
        payload: { root: '/media/tv', count: 1 },
        delayMs: 5000,
      });
      firstId = first.id;

      const second = enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/tv',
        payload: { root: '/media/tv', count: 2 },
        delayMs: 5000,
      });
      secondId = second.id;
    });

    expect(secondId).toBe(firstId);
    const jobs = db
      .query<{ id: number; payload_json: string }, []>('SELECT id, payload_json FROM event_jobs')
      .all();
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0]!.payload_json)).toEqual({ root: '/media/tv', count: 2 });
  });

  test('recovers stale running jobs on boot, retries with exponential backoff, redacts errors, and dead-letters', async () => {
    const { db } = makeRuntime();
    let currentTime = 1_700_000_000_000;
    const secretKey = 'jf_outbox_secret_456';

    const worker = new OutboxWorker({
      db,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
      getSecrets: () => [secretKey],
      now: () => currentTime,
    });

    // Seed a stale 'running' job as if process crashed mid-execution
    const staleJob = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'notify.test',
        payload: { hello: 'world' },
        maxAttempts: 3,
        now: currentTime - 30_000,
      }),
    );
    db.query("UPDATE event_jobs SET status = 'running', locked_at = ? WHERE id = ?").run(
      currentTime - 30_000,
      staleJob.id,
    );

    const recovered = worker.recoverStaleJobs(0);
    expect(recovered).toBe(1);

    const afterRecover = db
      .query<{ status: string; locked_at: number | null }, [number]>(
        'SELECT status, locked_at FROM event_jobs WHERE id = ?',
      )
      .get(staleJob.id);
    expect(afterRecover).toEqual({ status: 'pending', locked_at: null });

    let attemptsSeen = 0;
    worker.registerHandler('notify.test', async () => {
      attemptsSeen += 1;
      throw new Error(`Jellyfin rejected X-Emby-Token: ${secretKey}`);
    });

    // Attempt 1 -> failed, backoff = 1000ms
    expect(await worker.processNext()).toBe(true);
    let row = db
      .query<
        { status: string; attempts: number; next_run_at: number; last_error: string | null },
        [number]
      >('SELECT status, attempts, next_run_at, last_error FROM event_jobs WHERE id = ?')
      .get(staleJob.id)!;
    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(1);
    expect(row.next_run_at).toBe(currentTime + 1000);
    expect(row.last_error).not.toContain(secretKey);
    expect(row.last_error).toContain('[REDACTED]');

    // Not due yet
    expect(await worker.processNext()).toBe(false);

    // Advance 1000ms -> Attempt 2 -> failed, backoff = 2000ms
    currentTime += 1000;
    expect(await worker.processNext()).toBe(true);
    row = db
      .query<
        { status: string; attempts: number; next_run_at: number; last_error: string | null },
        [number]
      >('SELECT status, attempts, next_run_at, last_error FROM event_jobs WHERE id = ?')
      .get(staleJob.id)!;
    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(2);
    expect(row.next_run_at).toBe(currentTime + 2000);

    // Advance 2000ms -> Attempt 3 (maxAttempts = 3) -> dead
    currentTime += 2000;
    expect(await worker.processNext()).toBe(true);
    row = db
      .query<
        { status: string; attempts: number; next_run_at: number; last_error: string | null },
        [number]
      >('SELECT status, attempts, next_run_at, last_error FROM event_jobs WHERE id = ?')
      .get(staleJob.id)!;
    expect(row.status).toBe('dead');
    expect(row.attempts).toBe(3);
    expect(attemptsSeen).toBe(3);

    // Dead jobs are not picked up automatically
    currentTime += 60_000;
    expect(await worker.processNext()).toBe(false);
  });

  test('admin GET /api/outbox and POST /api/outbox/:id/retry enforce RBAC and requeue dead jobs', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'normal', password: 'NormalPassword123!', role: 'user' }),
    });
    const userCookie = await loginAs(app, 'normal', 'NormalPassword123!');

    expect((await app.request('/api/outbox')).status).toBe(401);
    expect((await app.request('/api/outbox', { headers: { Cookie: userCookie } })).status).toBe(
      403,
    );

    const deadJob = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        payload: { root: '/media/movies' },
        maxAttempts: 1,
      }),
    );
    db.query(
      "UPDATE event_jobs SET status = 'dead', attempts = 1, last_error = 'Upstream unavailable' WHERE id = ?",
    ).run(deadJob.id);

    const doneJob = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        payload: { root: '/media/tv' },
      }),
    );
    db.query("UPDATE event_jobs SET status = 'completed' WHERE id = ?").run(doneJob.id);

    // Default GET /api/outbox returns pending/failed/dead (excludes completed)
    const listRes = await app.request('/api/outbox', {
      headers: { Cookie: adminCookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      jobs: Array<{ id: number; status: string; lastError: string | null }>;
    };
    expect(listBody.jobs.map((j) => j.id)).toEqual([deadJob.id]);
    expect(listBody.jobs[0]?.status).toBe('dead');

    // Filter by status=completed
    const completedRes = await app.request('/api/outbox?status=completed', {
      headers: { Cookie: adminCookie },
    });
    expect(completedRes.status).toBe(200);
    const completedBody = (await completedRes.json()) as { jobs: Array<{ id: number }> };
    expect(completedBody.jobs.map((j) => j.id)).toEqual([doneJob.id]);

    // Invalid status returns 400
    expect(
      (await app.request('/api/outbox?status=bogus', { headers: { Cookie: adminCookie } })).status,
    ).toBe(400);

    // Normal user cannot retry
    expect(
      (
        await app.request(`/api/outbox/${deadJob.id}/retry`, {
          method: 'POST',
          headers: { Cookie: userCookie },
        })
      ).status,
    ).toBe(403);

    // Cannot retry completed job -> 409
    expect(
      (
        await app.request(`/api/outbox/${doneJob.id}/retry`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(409);

    // Admin retries dead job -> status becomes pending, attempts reset to 0
    const retryRes = await app.request(`/api/outbox/${deadJob.id}/retry`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as {
      job: { id: number; status: string; attempts: number; lastError: string | null };
    };
    expect(retryBody.job.status).toBe('pending');
    expect(retryBody.job.attempts).toBe(0);
    expect(retryBody.job.lastError).toBeNull();

    // Processing the retried job with a working handler completes it cleanly
    const handledRoots: string[] = [];
    const worker = new OutboxWorker({ db });
    worker.registerHandler('jellyfin.refresh', (_job, payload) => {
      handledRoots.push((payload as { root: string }).root);
    });
    expect(await worker.drain()).toBe(1);
    expect(handledRoots).toEqual(['/media/movies']);

    const finalState = db
      .query<{ status: string }, [number]>('SELECT status FROM event_jobs WHERE id = ?')
      .get(deadJob.id);
    expect(finalState?.status).toBe('completed');
  });

  test('recoverStaleJobs and retryOutboxJob handle dedupe_key collisions with existing pending jobs cleanly', async () => {
    const { app, db } = makeRuntime();
    const adminCookie = await loginAs(app, 'admin', 'AdminPassword123!');

    // Scenario A: stale running job + newer pending job with same dedupe_key
    const staleRunning = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/anime',
        payload: { root: '/media/anime', batch: 1 },
        maxAttempts: 5,
      }),
    );
    db.query("UPDATE event_jobs SET status = 'running', locked_at = ? WHERE id = ?").run(
      Date.now() - 30_000,
      staleRunning.id,
    );

    const newerPending = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/anime',
        payload: { root: '/media/anime', batch: 2 },
        maxAttempts: 3,
        delayMs: 10_000,
      }),
    );
    expect(newerPending.id).not.toBe(staleRunning.id);

    const worker = new OutboxWorker({ db });
    expect(() => worker.start()).not.toThrow();
    worker.stop();

    // Only the coalesced pending job remains, ready to run promptly with preserved latest payload
    const remainingAnimeJobs = db
      .query<{ id: number; status: string; payload_json: string; max_attempts: number }, []>(
        "SELECT id, status, payload_json, max_attempts FROM event_jobs WHERE dedupe_key = 'jellyfin:/media/anime'",
      )
      .all();
    expect(remainingAnimeJobs).toHaveLength(1);
    expect(remainingAnimeJobs[0]?.id).toBe(newerPending.id);
    expect(remainingAnimeJobs[0]?.status).toBe('pending');
    expect(remainingAnimeJobs[0]?.max_attempts).toBe(5);
    expect(JSON.parse(remainingAnimeJobs[0]!.payload_json)).toEqual({
      root: '/media/anime',
      batch: 2,
    });

    // Scenario B: retrying a failed/dead job when a pending duplicate already exists returns 409 (not 500)
    const failedDup = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/docs',
        payload: { root: '/media/docs', batch: 1 },
      }),
    );
    db.query("UPDATE event_jobs SET status = 'failed', last_error = 'timeout' WHERE id = ?").run(
      failedDup.id,
    );

    const activePendingDup = withImmediateTx(db, () =>
      enqueueOutboxJob(db, {
        eventType: 'jellyfin.refresh',
        dedupeKey: 'jellyfin:/media/docs',
        payload: { root: '/media/docs', batch: 2 },
      }),
    );

    const retryConflict = await app.request(`/api/outbox/${failedDup.id}/retry`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(retryConflict.status).toBe(409);
    const conflictBody = (await retryConflict.json()) as {
      error: string;
      pendingJobId: number;
    };
    expect(conflictBody.pendingJobId).toBe(activePendingDup.id);
  });
});
