import type { Database } from 'bun:sqlite';
import path from 'node:path';
import type { AppConfig } from '../config';
import type { EventJobRow } from '../db';
import type { DomainEventBus } from '../events/bus';
import { enqueueOutboxJob, type OutboxWorker } from '../events/outbox';
import { getRawSettings } from '../routes/settings';
import { getEffectiveMediaRoots } from '../services/filesystem';
import {
  mapContainerToJellyfinPath,
  notifyJellyfinLibrary,
  type JellyfinAvailabilityCache,
  type JellyfinFetchOptions,
} from '../services/jellyfin';

export const JELLYFIN_REFRESH_EVENT = 'jellyfin.refresh';
export const DEFAULT_JELLYFIN_DEBOUNCE_MS = 5_000;

export interface EnqueueJellyfinRefreshInput {
  containerPath: string;
  mountRoot?: string | null;
  debounceMs?: number;
  now?: number;
}

export interface JellyfinRefreshJobPayload {
  targetPath: string;
  rootId: string | null;
  mountRoot: string | null;
}

export interface RegisterJellyfinListenerDeps extends JellyfinFetchOptions {
  db: Database;
  config?: AppConfig;
  denylistedSystemRoots?: readonly string[];
  eventBus: DomainEventBus;
  outboxWorker: OutboxWorker;
  availabilityCache?: JellyfinAvailabilityCache;
  debounceMs?: number;
}

function normalizePosix(p: string): string {
  const clean = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  return clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
}

function computeCommonAncestor(pathA: string, pathB: string, boundaryRoot?: string | null): string {
  const segsA = normalizePosix(pathA).split('/').filter(Boolean);
  const segsB = normalizePosix(pathB).split('/').filter(Boolean);
  const common: string[] = [];

  const minLen = Math.min(segsA.length, segsB.length);
  for (let i = 0; i < minLen; i++) {
    if (segsA[i] === segsB[i]) {
      common.push(segsA[i]!);
    } else {
      break;
    }
  }

  const candidate = common.length > 0 ? `/${common.join('/')}` : '/';
  if (boundaryRoot) {
    const normRoot = normalizePosix(boundaryRoot);
    if (candidate.length < normRoot.length && normRoot.startsWith(candidate)) {
      return normRoot;
    }
  }
  return candidate;
}

function inferFolderPath(containerPath: string): string {
  const normalized = normalizePosix(containerPath);
  const ext = path.posix.extname(normalized);
  if (ext && /^\.[a-z0-9]{2,5}$/i.test(ext)) {
    return normalizePosix(path.posix.dirname(normalized));
  }
  return normalized;
}

export function enqueueJellyfinRefresh(
  db: Database,
  input: EnqueueJellyfinRefreshInput,
): EventJobRow {
  const now = input.now ?? Date.now();
  const debounceMs = Math.max(0, input.debounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS);
  const folderPath = inferFolderPath(input.containerPath);
  const rawSettings = getRawSettings(db);
  const mapped = mapContainerToJellyfinPath(folderPath, rawSettings.libraryRoots);

  const matchedRoot = mapped.matchedRootId
    ? rawSettings.libraryRoots.find((r) => r.id === mapped.matchedRootId)
    : undefined;

  const boundaryRoot = matchedRoot?.containerPath
    ? normalizePosix(matchedRoot.containerPath)
    : input.mountRoot
      ? normalizePosix(input.mountRoot)
      : null;

  const dedupeKey = matchedRoot
    ? `jellyfin:refresh:root:${matchedRoot.id}`
    : boundaryRoot
      ? `jellyfin:refresh:mount:${boundaryRoot}`
      : `jellyfin:refresh:dir:${folderPath}`;

  let targetPath = folderPath;
  const existingPending = db
    .query<EventJobRow, [string]>(
      "SELECT * FROM event_jobs WHERE dedupe_key = ? AND status = 'pending' LIMIT 1",
    )
    .get(dedupeKey);

  if (existingPending) {
    try {
      const prevPayload = JSON.parse(
        existingPending.payload_json,
      ) as Partial<JellyfinRefreshJobPayload>;
      if (typeof prevPayload.targetPath === 'string' && prevPayload.targetPath.length > 0) {
        targetPath = computeCommonAncestor(prevPayload.targetPath, folderPath, boundaryRoot);
      }
    } catch {
      // Ignore malformed previous payload and use current folderPath
    }
  }

  const payload: JellyfinRefreshJobPayload = {
    targetPath,
    rootId: matchedRoot?.id ?? null,
    mountRoot: boundaryRoot,
  };

  return enqueueOutboxJob(db, {
    eventType: JELLYFIN_REFRESH_EVENT,
    dedupeKey,
    payload,
    delayMs: debounceMs,
    now,
  });
}

export function registerJellyfinListener(deps: RegisterJellyfinListenerDeps): () => void {
  const {
    db,
    config,
    denylistedSystemRoots,
    eventBus,
    outboxWorker,
    availabilityCache,
    fetchFn,
    timeoutMs,
    debounceMs,
  } = deps;

  outboxWorker.registerHandler(JELLYFIN_REFRESH_EVENT, async (_job, payload) => {
    const parsed = (payload ?? {}) as Partial<JellyfinRefreshJobPayload>;
    const targetPath =
      typeof parsed.targetPath === 'string' && parsed.targetPath.trim().length > 0
        ? parsed.targetPath.trim()
        : '/';
    await notifyJellyfinLibrary(db, targetPath, { fetchFn, timeoutMs });
    availabilityCache?.clear();
  });

  const unsubscribeFulfilled = eventBus.on('request.fulfilled', (payload) => {
    if (
      !payload.triggerJellyfinRefresh ||
      payload.method === 'download' ||
      payload.jellyfinRefreshQueuedInTx
    ) {
      return;
    }
    const settings = getRawSettings(db);
    if (!settings.jellyfinEnabled) {
      return;
    }
    const effectiveRoots = config ? getEffectiveMediaRoots(db, config, denylistedSystemRoots) : [];
    const defaultRoot = settings.libraryRoots[0]?.containerPath ?? effectiveRoots[0];
    if (!defaultRoot) {
      return;
    }
    enqueueJellyfinRefresh(db, {
      containerPath: defaultRoot,
      mountRoot: defaultRoot,
      debounceMs: debounceMs ?? DEFAULT_JELLYFIN_DEBOUNCE_MS,
    });
  });

  const unsubscribeCompleted = eventBus.on('download.completed', () => {
    availabilityCache?.clear();
  });

  return () => {
    unsubscribeFulfilled();
    unsubscribeCompleted();
  };
}
