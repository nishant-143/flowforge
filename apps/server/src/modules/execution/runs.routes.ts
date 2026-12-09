import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import { uuidParam } from '../../lib/http.js';
import { hashJson, readIdempotencyKey } from '../../lib/idempotency.js';
import { rateLimit, type RateLimiter } from '../../lib/rate-limit.js';
import { RATE_RULES } from '../../lib/rate-rules.js';
import type { TokenService } from '../../lib/tokens.js';
import type { RunService } from './runs.service.js';

const StartRunSchema = z.object({ input: z.record(z.string(), z.unknown()).default({}) });

export function runsRouter(runs: RunService, tokens: TokenService, limiter: RateLimiter): Router {
  const router = Router();
  const auth = authenticate(tokens); // per-route, so unknown /api/* paths still 404 rather than 401

  /**
   * 202 Accepted, not 200/201: the work has been ACCEPTED for asynchronous processing, not done.
   * The client follows Location (or the live event stream) to see progress.
   *
   * With an Idempotency-Key, a retry of the same request returns the SAME run with 200 and
   * `Idempotent-Replayed: true` (Stripe's header name) instead of starting a second one.
   */
  const perUser = rateLimit(limiter, RATE_RULES.startRun, (req) => requireAuth(req).userId, 'runs started');
  router.post('/workflows/:id/runs', auth, perUser, validateBody(StartRunSchema), async (req, res) => {
    const key = readIdempotencyKey(req);
    const { input } = req.body as z.infer<typeof StartRunSchema>;
    const { run, created } = await runs.start(requireAuth(req).userId, uuidParam(req, 'id'), input, {
      trigger: 'manual',
      idempotencyKey: key && `api:${key}`,
      requestHash: key && hashJson(input),
    });
    if (!created) res.setHeader('Idempotent-Replayed', 'true');
    res.status(created ? 202 : 200).location(`/api/runs/${run.id}`).json({ run });
  });

  router.get('/workflows/:id/runs', auth, async (req, res) => {
    res.json({ runs: await runs.listForWorkflow(requireAuth(req).userId, uuidParam(req, 'id')) });
  });

  router.get('/runs/:runId', auth, async (req, res) => {
    res.json(await runs.get(requireAuth(req).userId, uuidParam(req, 'runId')));
  });

  // Cancellation takes effect immediately in Postgres; executing tasks abort at their next heartbeat.
  router.post('/runs/:runId/cancel', auth, async (req, res) => {
    res.json(await runs.cancel(requireAuth(req).userId, uuidParam(req, 'runId')));
  });

  // 202: the failed part of the run has been re-queued and will execute asynchronously.
  router.post('/runs/:runId/resume', auth, async (req, res) => {
    res.status(202).json(await runs.resume(requireAuth(req).userId, uuidParam(req, 'runId')));
  });

  return router;
}
