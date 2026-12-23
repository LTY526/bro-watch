import type { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import {
  createRequireAdmin,
  createRequireAuth,
  type AuthVariables,
} from '../auth';
import type { EventJobStatus } from '../db';
import {
  VALID_OUTBOX_STATUSES,
  listOutboxJobs,
  retryOutboxJob,
} from '../events/outbox';

export interface OutboxRouterDeps {
  db: Database;
}

const VALID_STATUS_SET = new Set<string>(VALID_OUTBOX_STATUSES);

function parseJobId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function createOutboxRouter(deps: OutboxRouterDeps): Hono<{ Variables: AuthVariables }> {
  const { db } = deps;
  const router = new Hono<{ Variables: AuthVariables }>();
  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin();

  router.use('*', requireAuth, requireAdmin);

  router.get('/', (c) => {
    const rawStatus = c.req.query('status');
    let statuses: EventJobStatus[] = ['pending', 'failed', 'dead'];

    if (rawStatus !== undefined && rawStatus.trim().length > 0) {
      const requested = rawStatus
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0);

      if (requested.length === 0) {
        return c.json({ error: 'Invalid status filter' }, 400);
      }

      for (const status of requested) {
        if (!VALID_STATUS_SET.has(status)) {
          return c.json(
            {
              error: `Invalid status "${status}". Allowed: ${VALID_OUTBOX_STATUSES.join(', ')}`,
            },
            400,
          );
        }
      }
      statuses = requested as EventJobStatus[];
    }

    const jobs = listOutboxJobs(db, statuses);
    return c.json({ jobs }, 200);
  });

  router.post('/:id/retry', (c) => {
    const jobId = parseJobId(c.req.param('id'));
    if (jobId === null) {
      return c.json({ error: 'Invalid job ID' }, 400);
    }

    const outcome = retryOutboxJob(db, jobId);
    if (outcome.kind === 'not_found') {
      return c.json({ error: 'Outbox job not found' }, 404);
    }
    if (outcome.kind === 'invalid_state') {
      return c.json(
        { error: `Cannot retry job in "${outcome.status}" state` },
        409,
      );
    }
    if (outcome.kind === 'duplicate_pending') {
      return c.json(
        {
          error: 'A pending job with the same dedupe key is already queued',
          pendingJobId: outcome.pendingJobId,
        },
        409,
      );
    }

    return c.json({ job: outcome.job }, 200);
  });

  return router;
}
