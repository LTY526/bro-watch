import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE_NAME } from '../src/auth';
import { loadConfig } from '../src/config';
import { openDatabase } from '../src/db';
import { DomainEventBus } from '../src/events/bus';
import { createAppRuntime, type AppRuntime } from '../src/index';
import type {
  AddDownloadTaskInput,
  DownloadTaskStatus,
  DownloaderAdapter,
  GlobalDownloaderOptions,
} from '../src/services/aria2';
import {
  CreditsService,
  getLocalDayKey,
  getNextLocalMidnightMs,
  type CreditLedgerEntryDTO,
  type CreditSummaryDTO,
} from '../src/services/credits';
import { RequestsService } from '../src/services/requests';

function extractCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = header.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match?.[1]) throw new Error('Missing cookie');
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

async function readChunksUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<{ text: string; done: boolean }> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ timeout: true }>((resolve) =>
        setTimeout(() => resolve({ timeout: true }), remaining),
      ),
    ]);

    if ('timeout' in result) {
      return { text: accumulated, done: false };
    }
    if (result.done) {
      return { text: accumulated, done: true };
    }
    accumulated += decoder.decode(result.value, { stream: true });
    if (predicate(accumulated)) {
      return { text: accumulated, done: false };
    }
  }
  return { text: accumulated, done: false };
}

class MockDownloaderAdapter implements DownloaderAdapter {
  public tasks = new Map<string, DownloadTaskStatus>();
  public failAddUri = false;
  private nextId = 1;

  async addUri(input: AddDownloadTaskInput): Promise<string> {
    if (this.failAddUri) {
      throw new Error('Upstream engine failure');
    }
    const gid = `gid-${this.nextId++}`;
    this.tasks.set(gid, {
      gid,
      status: 'active',
      totalLength: 4096,
      completedLength: 512,
      downloadSpeed: 256,
      files: [{ path: path.join(input.dir, input.out ?? 'media.mkv'), length: 4096, completedLength: 512, selected: true }],
    });
    return gid;
  }

  async tellStatus(gid: string): Promise<DownloadTaskStatus | null> {
    return this.tasks.get(gid) ?? null;
  }

  async pause(): Promise<void> {}
  async unpause(): Promise<void> {}
  async forceRemove(gid: string): Promise<void> {
    this.tasks.delete(gid);
  }
  async ping(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    return { ok: true, version: '1.37.0-mock' };
  }
  async changeGlobalOption(_options: GlobalDownloaderOptions): Promise<void> {}
}

describe('T01: Request Credits Ledger, DST Refills, Atomic Spend/Refund, and HTTP API', () => {
  let tempRoot: string;
  let moviesRoot: string;
  let tvRoot: string;
  const runtimes: AppRuntime[] = [];

  beforeEach(() => {
    tempRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'bro-watch-credits-')));
    moviesRoot = path.join(tempRoot, 'movies');
    tvRoot = path.join(tempRoot, 'tv');
    mkdirSync(moviesRoot, { recursive: true });
    mkdirSync(tvRoot, { recursive: true });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.close();
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function createTestEnv(options?: {
    clock?: () => number;
    adapter?: MockDownloaderAdapter;
  }) {
    const adapter = options?.adapter ?? new MockDownloaderAdapter();
    const config = loadConfig({
      CONFIG_DIR: path.join(tempRoot, 'config'),
      MEDIA_ROOTS: `${moviesRoot},${tvRoot}`,
    });
    const db = openDatabase(':memory:');
    const eventBus = new DomainEventBus();
    const creditsService = new CreditsService({
      db,
      config,
      eventBus,
      now: options?.clock,
    });

    const runtime = createAppRuntime({
      config,
      db,
      eventBus,
      creditsService,
      downloaderAdapter: adapter,
      sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
    });
    // Replace requestsService when custom clock is supplied so createRequest/refund share clock
    if (options?.clock) {
      const clockRequestsService = new RequestsService({
        db,
        config,
        downloadManager: runtime.downloadManager,
        eventBus,
        creditsService,
        now: options.clock,
      });
      // Re-create runtime with custom requestsService sharing db/creditsService/eventBus
      runtime.close();
      const clockRuntime = createAppRuntime({
        config,
        db,
        eventBus,
        creditsService,
        downloadManager: runtime.downloadManager,
        requestsService: clockRequestsService,
        downloaderAdapter: adapter,
        sseOptions: { heartbeatIntervalMs: 60_000, revalidateIntervalMs: 60_000 },
      });
      runtimes.push(clockRuntime);
      return await seedUsers(clockRuntime, adapter);
    }

    runtimes.push(runtime);
    return await seedUsers(runtime, adapter);
  }

  async function seedUsers(runtime: AppRuntime, adapter: MockDownloaderAdapter) {
    const { app } = runtime;
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123!' }),
    });
    expect(setupRes.status).toBe(201);
    const adminCookie = extractCookie(setupRes);
    const adminId = ((await setupRes.json()) as { user: { id: number } }).user.id;

    const createAlice = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!', role: 'user' }),
    });
    expect(createAlice.status).toBe(201);
    const aliceId = ((await createAlice.json()) as { user: { id: number } }).user.id;

    const createBob = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!', role: 'user' }),
    });
    expect(createBob.status).toBe(201);
    const bobId = ((await createBob.json()) as { user: { id: number } }).user.id;

    const aliceLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePassword123!' }),
    });
    const aliceCookie = extractCookie(aliceLogin);

    const bobLogin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'BobPassword123!' }),
    });
    const bobCookie = extractCookie(bobLogin);

    return {
      runtime,
      adapter,
      adminCookie,
      aliceCookie,
      bobCookie,
      adminId,
      aliceId,
      bobId,
    };
  }

  test('computes DST-safe local day keys and exact next-midnight nextRefillAt across spring-forward and fall-back in America/New_York', () => {
    const tz = 'America/New_York';

    // Standard EST winter day (UTC-5): 2026-01-15 12:00 UTC -> 07:00 EST -> next midnight 2026-01-16 05:00 UTC
    const winter = Date.UTC(2026, 0, 15, 12, 0, 0);
    expect(getLocalDayKey(winter, tz)).toBe('2026-01-15');
    const winterNext = getNextLocalMidnightMs(winter, tz);
    expect(winterNext).toBe(Date.UTC(2026, 0, 16, 5, 0, 0));
    expect(getLocalDayKey(winterNext - 1, tz)).toBe('2026-01-15');
    expect(getLocalDayKey(winterNext, tz)).toBe('2026-01-16');

    // Spring-forward day in 2026 is March 8 (02:00 EST -> 03:00 EDT, 23-hour day).
    // 2026-03-08 05:30 UTC is 00:30 EST (before 2am jump); next midnight is 2026-03-09 04:00 UTC (EDT, UTC-4).
    const springBeforeJump = Date.UTC(2026, 2, 8, 5, 30, 0);
    expect(getLocalDayKey(springBeforeJump, tz)).toBe('2026-03-08');
    const springNext = getNextLocalMidnightMs(springBeforeJump, tz);
    expect(springNext).toBe(Date.UTC(2026, 2, 9, 4, 0, 0));
    expect(getLocalDayKey(springNext - 1, tz)).toBe('2026-03-08');
    expect(getLocalDayKey(springNext, tz)).toBe('2026-03-09');

    // Fall-back day in 2026 is November 1 (02:00 EDT -> 01:00 EST, 25-hour day).
    // 2026-11-01 04:30 UTC is 00:30 EDT (before 2am jump); next midnight is 2026-11-02 05:00 UTC (EST, UTC-5), 24.5h later!
    const fallBeforeJump = Date.UTC(2026, 10, 1, 4, 30, 0);
    expect(getLocalDayKey(fallBeforeJump, tz)).toBe('2026-11-01');
    const fallNext = getNextLocalMidnightMs(fallBeforeJump, tz);
    expect(fallNext).toBe(Date.UTC(2026, 10, 2, 5, 0, 0));
    expect(getLocalDayKey(fallNext - 1, tz)).toBe('2026-11-01');
    expect(getLocalDayKey(fallNext, tz)).toBe('2026-11-02');

    // Fractional offset timezone: Asia/Kolkata (+05:30)
    const india = Date.UTC(2026, 5, 10, 20, 0, 0); // 2026-06-11 01:30 IST
    expect(getLocalDayKey(india, 'Asia/Kolkata')).toBe('2026-06-11');
    const indiaNext = getNextLocalMidnightMs(india, 'Asia/Kolkata');
    expect(indiaNext).toBe(Date.UTC(2026, 5, 11, 18, 30, 0));
    expect(getLocalDayKey(indiaNext - 1, 'Asia/Kolkata')).toBe('2026-06-11');
    expect(getLocalDayKey(indiaNext, 'Asia/Kolkata')).toBe('2026-06-12');
  });

  test('handles 0-allowance init/refill without CHECK constraint errors, bonus preservation, mid-day deduction, and mid-day allowance raise on next day', async () => {
    let nowMs = Date.UTC(2026, 2, 8, 12, 0, 0); // 2026-03-08 America/New_York
    const { runtime, adminCookie, aliceCookie, aliceId } = await createTestEnv({
      clock: () => nowMs,
    });
    const { app, db } = runtime;

    // Configure America/New_York timezone
    const tzRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ serverTimezone: 'America/New_York', defaultDailyCredits: 5 }),
    });
    expect(tzRes.status).toBe(200);

    // 1) Zero-allowance user creation & next-day refill (must never violate CHECK (delta != 0))
    const setZeroDefault = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ defaultDailyCredits: 0 }),
    });
    expect(setZeroDefault.status).toBe(200);

    const createZeroUser = await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'zero_user', password: 'ZeroPassword123!', role: 'user' }),
    });
    expect(createZeroUser.status).toBe(201);
    const zeroBody = (await createZeroUser.json()) as {
      user: { id: number; credits: CreditSummaryDTO };
    };
    expect(zeroBody.user.credits.balance).toBe(0);
    expect(zeroBody.user.credits.dailyAllowance).toBe(0);
    expect(zeroBody.user.credits.lastRefillDay).toBe('2026-03-08');

    const zeroLedgerCount1 = db
      .query<{ count: number }, [number]>(
        'SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id = ?',
      )
      .get(zeroBody.user.id)!.count;
    expect(zeroLedgerCount1).toBe(0);

    // Advance past spring-forward midnight (2026-03-09 04:00:01 UTC -> 2026-03-09 in NY)
    nowMs = Date.UTC(2026, 2, 9, 4, 0, 1);
    const zeroUserCreditsNextDay = await app.request(`/api/users/${zeroBody.user.id}/credits`, {
      headers: { Cookie: adminCookie },
    });
    expect(zeroUserCreditsNextDay.status).toBe(200);
    const zeroNextBody = (await zeroUserCreditsNextDay.json()) as CreditSummaryDTO & {
      entries: CreditLedgerEntryDTO[];
    };
    expect(zeroNextBody.balance).toBe(0);
    expect(zeroNextBody.lastRefillDay).toBe('2026-03-09');
    expect(zeroNextBody.entries).toHaveLength(0);

    // Restore defaultDailyCredits = 5 for remaining scenarios
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ defaultDailyCredits: 5 }),
    });

    // 2) Bonus preservation: Alice has 5, admin grants +3 -> balance 8; next day stays 8 (no refill row)
    const addBonus = await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: 3, note: 'VIP bonus' }),
    });
    expect(addBonus.status).toBe(200);
    expect(((await addBonus.json()) as { creditSummary: CreditSummaryDTO }).creditSummary.balance).toBe(8);

    nowMs = Date.UTC(2026, 2, 10, 5, 0, 0); // 2026-03-10 NY
    const aliceAfterBonusDay = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO & { entries: CreditLedgerEntryDTO[] };
    expect(aliceAfterBonusDay.balance).toBe(8);
    expect(aliceAfterBonusDay.lastRefillDay).toBe('2026-03-10');
    expect(aliceAfterBonusDay.entries.filter((e) => e.reason === 'daily_refill')).toHaveLength(0);

    // 3) Mid-day deduction holds until next day, then tops up to daily allowance
    const deductRes = await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: -6, note: 'Correction' }),
    });
    expect(deductRes.status).toBe(200);
    expect(((await deductRes.json()) as { creditSummary: CreditSummaryDTO }).creditSummary.balance).toBe(2);

    // Same day later -> still 2
    nowMs = Date.UTC(2026, 2, 10, 23, 0, 0);
    const aliceSameDay = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO;
    expect(aliceSameDay.balance).toBe(2);

    // Next day -> tops up +3 to 5
    nowMs = Date.UTC(2026, 2, 11, 5, 0, 0); // 2026-03-11 NY
    const aliceRefilled = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO & { entries: CreditLedgerEntryDTO[] };
    expect(aliceRefilled.balance).toBe(5);
    expect(aliceRefilled.lastRefillDay).toBe('2026-03-11');
    expect(aliceRefilled.entries[0]?.reason).toBe('daily_refill');
    expect(aliceRefilled.entries[0]?.delta).toBe(3);

    // 4) Mid-day override/default raise applies on NEXT calendar day, not immediately
    await app.request(`/api/users/${aliceId}/credits`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dailyAllowanceOverride: 2 }),
    });
    await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: -5, note: 'Drain to zero' }),
    });

    // Clear override & raise global default to 9 mid-day -> balance remains 0 today!
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ defaultDailyCredits: 9 }),
    });
    const clearOverride = await app.request(`/api/users/${aliceId}/credits`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dailyAllowanceOverride: null }),
    });
    expect(clearOverride.status).toBe(200);
    const clearedSummary = ((await clearOverride.json()) as { creditSummary: CreditSummaryDTO })
      .creditSummary;
    expect(clearedSummary.balance).toBe(0);
    expect(clearedSummary.dailyAllowance).toBe(9);
    expect(clearedSummary.dailyAllowanceOverride).toBeNull();

    // Next day -> refills +9 to 9
    nowMs = Date.UTC(2026, 2, 12, 5, 0, 0); // 2026-03-12 NY
    const aliceNextDayRaise = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO & { entries: CreditLedgerEntryDTO[] };
    expect(aliceNextDayRaise.balance).toBe(9);
    expect(aliceNextDayRaise.entries[0]?.reason).toBe('daily_refill');
    expect(aliceNextDayRaise.entries[0]?.delta).toBe(9);
  });

  test('enforces 1 credit = 1 request, 0 for addedCount=0, idempotency, 409 INSUFFICIENT_CREDITS, admin unlimited, and 1-credit concurrent race', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie, aliceId, bobId } = await createTestEnv();
    const { app, db } = runtime;

    // Admin GET /api/credits/me returns unlimited: true
    const adminMe = (await (
      await app.request('/api/credits/me', { headers: { Cookie: adminCookie } })
    ).json()) as CreditSummaryDTO & { entries: CreditLedgerEntryDTO[] };
    expect(adminMe.unlimited).toBe(true);
    expect(adminMe.enabled).toBe(true);
    expect(adminMe.balance).toBeNull();
    expect(adminMe.entries).toEqual([]);

    // Admin POST /api/requests bypasses credits and writes no ledger rows
    const adminReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt0000001',
        title: 'Admin Movie',
      }),
    });
    expect(adminReq.status).toBe(201);
    const adminReqBody = (await adminReq.json()) as { creditSummary: CreditSummaryDTO };
    expect(adminReqBody.creditSummary.unlimited).toBe(true);
    const adminLedger = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM credit_ledger WHERE reason = 'request_spend'",
      )
      .get()!.count;
    expect(adminLedger).toBe(0);

    // Alice spends 1 credit for a 5-episode series request (1 credit = 1 request regardless of episode count)
    const seriesReq = await app.request('/api/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: aliceCookie,
        'Idempotency-Key': 'series-idem-1',
      },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt1000001',
        title: 'Big Series',
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
          { season: 1, episode: 4 },
          { season: 1, episode: 5 },
        ],
      }),
    });
    expect(seriesReq.status).toBe(201);
    const seriesBody = (await seriesReq.json()) as {
      request: { id: number };
      addedCount: number;
      creditSummary: CreditSummaryDTO;
    };
    expect(seriesBody.addedCount).toBe(5);
    expect(seriesBody.creditSummary.balance).toBe(4);

    // Replay with same Idempotency-Key returns cached 201 and does NOT double-spend
    const seriesReplay = await app.request('/api/requests', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: aliceCookie,
        'Idempotency-Key': 'series-idem-1',
      },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt1000001',
        title: 'Big Series',
        episodes: [
          { season: 1, episode: 1 },
          { season: 1, episode: 2 },
          { season: 1, episode: 3 },
          { season: 1, episode: 4 },
          { season: 1, episode: 5 },
        ],
      }),
    });
    expect(seriesReplay.status).toBe(201);
    const aliceMeAfterReplay = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO;
    expect(aliceMeAfterReplay.balance).toBe(4);

    // Duplicate request with addedCount === 0 costs 0 credits
    const dupReq = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'series',
        imdbId: 'tt1000001',
        title: 'Big Series',
        episodes: [{ season: 1, episode: 1 }],
      }),
    });
    expect(dupReq.status).toBe(200);
    const dupBody = (await dupReq.json()) as {
      addedCount: number;
      creditSummary: CreditSummaryDTO;
    };
    expect(dupBody.addedCount).toBe(0);
    expect(dupBody.creditSummary.balance).toBe(4);

    // Spend remaining 4 credits (movies 2..5)
    for (let i = 2; i <= 5; i += 1) {
      const res = await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          mediaType: 'movie',
          imdbId: `tt100000${i}`,
          title: `Movie ${i}`,
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { creditSummary: CreditSummaryDTO };
      expect(body.creditSummary.balance).toBe(5 - i);
    }

    // 6th request rejected with 409 Conflict and exact top-level INSUFFICIENT_CREDITS fields
    const sixthRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({
        mediaType: 'movie',
        imdbId: 'tt1000006',
        title: 'Movie 6',
      }),
    });
    expect(sixthRes.status).toBe(409);
    const sixthBody = (await sixthRes.json()) as {
      error: string;
      code: string;
      balance: number;
      required: number;
      dailyAllowance: number;
      nextRefillAt: number;
    };
    expect(sixthBody.code).toBe('INSUFFICIENT_CREDITS');
    expect(sixthBody.balance).toBe(0);
    expect(sixthBody.required).toBe(1);
    expect(sixthBody.dailyAllowance).toBe(5);
    expect(typeof sixthBody.nextRefillAt).toBe('number');
    expect(sixthBody.nextRefillAt).toBeGreaterThan(Date.now());

    // Confirm Alice only has 5 requests created in DB
    const aliceReqCount = db
      .query<{ count: number }, [number]>('SELECT COUNT(*) AS count FROM requests WHERE user_id = ?')
      .get(aliceId)!.count;
    expect(aliceReqCount).toBe(5);

    // 1-credit concurrent race: reduce Bob to 1 credit and submit two distinct movies simultaneously
    const drainBob = await app.request(`/api/users/${bobId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: -4, note: 'Leave 1 credit for race test' }),
    });
    expect(drainBob.status).toBe(200);

    const [raceA, raceB] = await Promise.all([
      app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000001', title: 'Race Movie A' }),
      }),
      app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt2000002', title: 'Race Movie B' }),
      }),
    ]);

    const statuses = [raceA.status, raceB.status].sort();
    expect(statuses).toEqual([201, 409]);

    const rejectedRes = raceA.status === 409 ? raceA : raceB;
    const rejectedBody = (await rejectedRes.json()) as { code: string; balance: number };
    expect(rejectedBody.code).toBe('INSUFFICIENT_CREDITS');
    expect(rejectedBody.balance).toBe(0);

    const bobSpends = db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id = ? AND reason = 'request_spend'",
      )
      .get(bobId)!.count;
    expect(bobSpends).toBe(1);

    const bobBalance = db
      .query<{ balance: number }, [number]>('SELECT balance FROM user_credits WHERE user_id = ?')
      .get(bobId)!.balance;
    expect(bobBalance).toBe(0);
  });

  test('handles auto-refunds on cancel/decline, skips partial & failed-only requests, and enforces reopen-then-decline single-refund guard', async () => {
    let nowMs = Date.UTC(2026, 4, 1, 12, 0, 0);
    const adapter = new MockDownloaderAdapter();
    const { runtime, adminCookie, aliceCookie, aliceId } = await createTestEnv({
      clock: () => nowMs,
      adapter,
    });
    const { app, db } = runtime;

    const getAliceBalance = async () => {
      const res = await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } });
      return ((await res.json()) as CreditSummaryDTO).balance!;
    };

    // 1) Requester pending cancel -> auto-refund +1
    const r1 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt3000001', title: 'Cancel Me' }),
      })
    ).json()) as { request: { id: number } };
    expect(await getAliceBalance()).toBe(4);

    const cancelR1 = await app.request(`/api/requests/${r1.request.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(cancelR1.status).toBe(200);
    expect(await getAliceBalance()).toBe(5);

    // 2) Full admin decline via /decline -> +1 refund, then reopen + decline again -> NO second refund,
    //    then reopen + fulfill-external -> NO charge, NO second refund
    const r2 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt3000002', title: 'Decline Reopen' }),
      })
    ).json()) as { request: { id: number } };
    expect(await getAliceBalance()).toBe(4);

    const declineR2 = await app.request(`/api/requests/${r2.request.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Not available' }),
    });
    expect(declineR2.status).toBe(200);
    expect(await getAliceBalance()).toBe(5);

    const reopenR2 = await app.request(`/api/requests/${r2.request.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(reopenR2.status).toBe(200);
    expect(await getAliceBalance()).toBe(5); // no re-charge

    const declineR2Again = await app.request(`/api/requests/${r2.request.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Still not available' }),
    });
    expect(declineR2Again.status).toBe(200);
    expect(await getAliceBalance()).toBe(5); // single-refund guard!

    const r2Refunds = db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM credit_ledger WHERE request_id = ? AND reason = 'request_refund'",
      )
      .get(r2.request.id)!.count;
    expect(r2Refunds).toBe(1);

    await app.request(`/api/requests/${r2.request.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    const extR2 = await app.request(`/api/requests/${r2.request.id}/fulfill-external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ note: 'Found later' }),
    });
    expect(extR2.status).toBe(200);
    expect(await getAliceBalance()).toBe(5);

    // 3) Full admin decline via /fulfill -> +1 refund
    const r3 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt3000003', title: 'Fulfill Decline' }),
      })
    ).json()) as { request: { id: number; items: Array<{ id: number }> } };
    expect(await getAliceBalance()).toBe(4);

    const fulfillDecline = await app.request(`/api/requests/${r3.request.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: r3.request.items[0]!.id,
            action: 'decline',
            reason: 'Declined via atomic fulfill',
          },
        ],
      }),
    });
    expect(fulfillDecline.status).toBe(200);
    expect(await getAliceBalance()).toBe(5);

    // 4) Partially fulfilled series (1 external available + 1 declined -> status partial) -> NO refund;
    //    admin cancel of partially fulfilled series (counts.available === 1) -> NO refund
    const r4 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({
          mediaType: 'series',
          imdbId: 'tt3000004',
          title: 'Partial Show',
          episodes: [
            { season: 1, episode: 1 },
            { season: 1, episode: 2 },
          ],
        }),
      })
    ).json()) as { request: { id: number; items: Array<{ id: number }> } };
    expect(await getAliceBalance()).toBe(4);

    const partialFulfill = await app.request(`/api/requests/${r4.request.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          { requestItemId: r4.request.items[0]!.id, action: 'external', note: 'Added E01' },
          { requestItemId: r4.request.items[1]!.id, action: 'decline', reason: 'Missing E02' },
        ],
      }),
    });
    expect(partialFulfill.status).toBe(200);
    expect(await getAliceBalance()).toBe(4); // partial -> NO refund

    const cancelPartial = await app.request(`/api/requests/${r4.request.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(cancelPartial.status).toBe(200);
    expect(await getAliceBalance()).toBe(4); // counts.available === 1 -> NO refund

    // 5) Failed download does NOT auto-refund; subsequent admin cancel with counts.available === 0 DOES refund +1
    adapter.failAddUri = true;
    const r5 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt3000005', title: 'Failed Movie' }),
      })
    ).json()) as { request: { id: number; items: Array<{ id: number }> } };
    expect(await getAliceBalance()).toBe(3);

    const failedFulfill = await app.request(`/api/requests/${r5.request.id}/fulfill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        dispositions: [
          {
            requestItemId: r5.request.items[0]!.id,
            action: 'download',
            stream: { url: 'https://cdn.example.invalid/movie.mkv' },
            destination: { dir: moviesRoot },
          },
        ],
      }),
    });
    expect(failedFulfill.status).toBe(200);
    const failedBody = (await failedFulfill.json()) as { request: { status: string } };
    expect(failedBody.request.status).toBe('failed');
    expect(await getAliceBalance()).toBe(3); // failed alone -> NO auto-refund

    const adminCancelFailed = await app.request(`/api/requests/${r5.request.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(adminCancelFailed.status).toBe(200);
    expect(await getAliceBalance()).toBe(4); // counts.available === 0 -> refunded +1!

    // 6) Cross-day refund runs daily refill first so refund is preserved (+1 above daily allowance)
    const r6 = (await (
      await app.request('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
        body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt3000006', title: 'Cross Day' }),
      })
    ).json()) as { request: { id: number } };
    expect(await getAliceBalance()).toBe(3);

    nowMs = Date.UTC(2026, 4, 2, 12, 0, 0); // Next day
    const declineCrossDay = await app.request(`/api/requests/${r6.request.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Declined next day' }),
    });
    expect(declineCrossDay.status).toBe(200);
    // Refilled 3 -> 5, then refunded +1 -> 6
    expect(await getAliceBalance()).toBe(6);

    const aliceEntries = db
      .query<{ reason: string; delta: number; balance_after: number }, [number]>(
        'SELECT reason, delta, balance_after FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 2',
      )
      .all(aliceId);
    expect(aliceEntries).toEqual([
      { reason: 'request_refund', delta: 1, balance_after: 6 },
      { reason: 'daily_refill', delta: 2, balance_after: 5 },
    ]);
  });

  test('supports toggling creditsEnabled off/on (D14): bypasses checks, preserves history, broadcasts SSE, and prevents phantom refunds', async () => {
    let nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const { runtime, adminCookie, aliceCookie, aliceId } = await createTestEnv({
      clock: () => nowMs,
    });
    const { app, db } = runtime;

    // Drain Alice to 0 credits while enabled
    await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: -5, note: 'Drain' }),
    });
    expect(
      ((await (await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })).json()) as CreditSummaryDTO)
        .balance,
    ).toBe(0);

    // Open Alice SSE stream to observe credits.config_updated broadcasts
    const aliceSse = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    const aliceReader = aliceSse.body!.getReader();
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));

    // Disable credits
    const disableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ creditsEnabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const sseOff = await readChunksUntil(aliceReader, (s) =>
      s.includes('event: credits.config_updated'),
    );
    expect(sseOff.text).toContain('{"enabled":false}');

    // GET /api/credits/me returns enabled: false and preserves existing balance & ledger
    const meDisabled = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO & { entries: CreditLedgerEntryDTO[] };
    expect(meDisabled.enabled).toBe(false);
    expect(meDisabled.balance).toBe(0);
    expect(meDisabled.entries.length).toBeGreaterThanOrEqual(2);

    // Even with balance 0, Alice can submit requests while disabled with zero spend rows
    const disabledReqRes = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt4000001', title: 'Free Movie 1' }),
    });
    expect(disabledReqRes.status).toBe(201);
    const disabledReq1 = ((await disabledReqRes.json()) as { request: { id: number } }).request;

    const disabledReqRes2 = await app.request('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
      body: JSON.stringify({ mediaType: 'movie', imdbId: 'tt4000002', title: 'Free Movie 2' }),
    });
    expect(disabledReqRes2.status).toBe(201);
    const disabledReq2 = ((await disabledReqRes2.json()) as { request: { id: number } }).request;

    const spendCountWhileDisabled = db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id = ? AND reason = 'request_spend'",
      )
      .get(aliceId)!.count;
    expect(spendCountWhileDisabled).toBe(0);

    // Re-enable credits on the same day
    const enableRes = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ creditsEnabled: true }),
    });
    expect(enableRes.status).toBe(200);

    const sseOn = await readChunksUntil(aliceReader, (s) =>
      s.includes('{"enabled":true}'),
    );
    expect(sseOn.text).toContain('event: credits.config_updated');
    expect(sseOn.text).toContain('{"enabled":true}');
    await aliceReader.cancel();

    // Cancelling or declining requests created while disabled NEVER mints phantom refunds!
    const cancelFree = await app.request(`/api/requests/${disabledReq1.id}`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    });
    expect(cancelFree.status).toBe(200);

    const declineFree = await app.request(`/api/requests/${disabledReq2.id}/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Declined after re-enable' }),
    });
    expect(declineFree.status).toBe(200);

    const phantomRefunds = db
      .query<{ count: number }, [number]>(
        "SELECT COUNT(*) AS count FROM credit_ledger WHERE user_id = ? AND reason = 'request_refund'",
      )
      .get(aliceId)!.count;
    expect(phantomRefunds).toBe(0);

    const meReenabled = (await (
      await app.request('/api/credits/me', { headers: { Cookie: aliceCookie } })
    ).json()) as CreditSummaryDTO;
    expect(meReenabled.enabled).toBe(true);
    expect(meReenabled.balance).toBe(0);
  });

  test('enforces admin RBAC, validation, pagination, and per-user SSE isolation on credit endpoints', async () => {
    const { runtime, adminCookie, aliceCookie, bobCookie, adminId, aliceId } =
      await createTestEnv();
    const { app } = runtime;

    // Unauthenticated -> 401
    expect((await app.request('/api/credits/me')).status).toBe(401);
    expect((await app.request(`/api/users/${aliceId}/credits`)).status).toBe(401);

    // Non-admin -> 403 on admin endpoints
    expect(
      (await app.request(`/api/users/${aliceId}/credits`, { headers: { Cookie: aliceCookie } }))
        .status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/users/${aliceId}/credits/adjust`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ delta: 2 }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/users/${aliceId}/credits`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: aliceCookie },
          body: JSON.stringify({ dailyAllowanceOverride: 10 }),
        })
      ).status,
    ).toBe(403);

    // Validation rejections: delta === 0, admin target, negative resulting balance, unknown user
    expect(
      (
        await app.request(`/api/users/${aliceId}/credits/adjust`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ delta: 0 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request(`/api/users/${adminId}/credits/adjust`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ delta: 5 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request(`/api/users/${adminId}/credits`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ dailyAllowanceOverride: 10 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request(`/api/users/${aliceId}/credits/adjust`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ delta: -6 }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await app.request('/api/users/999999/credits', {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(404);

    // Open Alice and Bob SSE streams, adjust Alice's credits -> ONLY Alice receives credits.updated
    const aliceStream = await app.request('/api/requests/events', {
      headers: { Cookie: aliceCookie },
    });
    const bobStream = await app.request('/api/requests/events', {
      headers: { Cookie: bobCookie },
    });
    const aliceReader = aliceStream.body!.getReader();
    const bobReader = bobStream.body!.getReader();
    await readChunksUntil(aliceReader, (s) => s.includes(': connected\n\n'));
    await readChunksUntil(bobReader, (s) => s.includes(': connected\n\n'));

    const adj1 = await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: 3, note: 'Bonus 1' }),
    });
    expect(adj1.status).toBe(200);
    const adj1Body = (await adj1.json()) as {
      creditSummary: CreditSummaryDTO;
      entry: CreditLedgerEntryDTO;
    };
    expect(adj1Body.creditSummary.balance).toBe(8);
    expect(adj1Body.entry.actorUsername).toBe('admin');
    expect(adj1Body.entry.note).toBe('Bonus 1');

    const aliceSseOut = await readChunksUntil(aliceReader, (s) =>
      s.includes('event: credits.updated'),
    );
    expect(aliceSseOut.text).toContain('"balance":8');

    // Give Bob a short window to verify no leak
    const bobSseOut = await readChunksUntil(bobReader, (s) => s.includes('credits.updated'), 150);
    expect(bobSseOut.text).not.toContain('credits.updated');

    await aliceReader.cancel();
    await bobReader.cancel();

    // Pagination on /api/credits/me and /api/users/:id/credits
    await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: -1, note: 'Adjust 2' }),
    });
    await app.request(`/api/users/${aliceId}/credits/adjust`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ delta: 2, note: 'Adjust 3' }),
    });

    // Alice now has 4 ledger entries: initial_grant(+5), Bonus 1(+3), Adjust 2(-1), Adjust 3(+2)
    const page1Res = await app.request('/api/credits/me?page=1&pageSize=2', {
      headers: { Cookie: aliceCookie },
    });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as CreditSummaryDTO & {
      entries: CreditLedgerEntryDTO[];
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };
    expect(page1.balance).toBe(9);
    expect(page1.pagination).toEqual({ page: 1, pageSize: 2, total: 4, totalPages: 2 });
    expect(page1.entries.map((e) => e.note)).toEqual(['Adjust 3', 'Adjust 2']);

    const adminPage2Res = await app.request(`/api/users/${aliceId}/credits?page=2&pageSize=2`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminPage2Res.status).toBe(200);
    const adminPage2 = (await adminPage2Res.json()) as CreditSummaryDTO & {
      user: { id: number; username: string; role: string };
      entries: CreditLedgerEntryDTO[];
      pagination: { page: number; pageSize: number; total: number; totalPages: number };
    };
    expect(adminPage2.user.username).toBe('alice');
    expect(adminPage2.pagination).toEqual({ page: 2, pageSize: 2, total: 4, totalPages: 2 });
    expect(adminPage2.entries.map((e) => e.reason)).toEqual(['admin_adjust', 'initial_grant']);

    // Invalid pagination returns 400
    expect(
      (await app.request('/api/credits/me?page=0', { headers: { Cookie: aliceCookie } })).status,
    ).toBe(400);
    expect(
      (
        await app.request(`/api/users/${aliceId}/credits?pageSize=999`, {
          headers: { Cookie: adminCookie },
        })
      ).status,
    ).toBe(400);
  });
});
