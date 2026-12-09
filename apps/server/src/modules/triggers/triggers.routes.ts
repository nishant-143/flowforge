import { ScheduleInputSchema, type ScheduleInput } from '@flowforge/shared';
import express, { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { uuidParam } from '../../lib/http.js';
import { readIdempotencyKey } from '../../lib/idempotency.js';
import type { TokenService } from '../../lib/tokens.js';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import { SIGNATURE_HEADER } from './signature.js';
import { rateLimit, type RateLimiter } from '../../lib/rate-limit.js';
import { RATE_RULES } from '../../lib/rate-rules.js';
import type { TriggerService } from './triggers.service.js';

const EnabledSchema = z.object({ enabled: z.boolean() });
const TypeSchema = z.enum(['webhook', 'schedule']);

/** Management endpoints, mounted under /api/workflows/:id/triggers (signed-in owner only). */
export function triggersRouter(service: TriggerService, tokens: TokenService): Router {
  const router = Router({ mergeParams: true });
  router.use(authenticate(tokens));
  const workflowId = (req: express.Request) => uuidParam(req, 'id');
  const typeParam = (req: express.Request) => {
    const parsed = TypeSchema.safeParse(req.params.type);
    if (!parsed.success) throw notFound();
    return parsed.data;
  };

  router.get('/', async (req, res) => {
    res.json(await service.get(requireAuth(req).userId, workflowId(req)));
  });

  router.put('/schedule', validateBody(ScheduleInputSchema), async (req, res) => {
    res.json({ schedule: await service.setSchedule(requireAuth(req).userId, workflowId(req), req.body as ScheduleInput) });
  });

  // 201 the first time, 200 on rotation. The only response that ever contains the secret.
  router.post('/webhook', async (req, res) => {
    const result = await service.createOrRotateWebhook(requireAuth(req).userId, workflowId(req));
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.created ? 201 : 200).json({ webhook: result.webhook, secret: result.secret });
  });

  router.patch('/:type', validateBody(EnabledSchema), async (req, res) => {
    const { enabled } = req.body as z.infer<typeof EnabledSchema>;
    res.json(await service.setEnabled(requireAuth(req).userId, workflowId(req), typeParam(req), enabled));
  });

  router.delete('/:type', async (req, res) => {
    await service.remove(requireAuth(req).userId, workflowId(req), typeParam(req));
    res.status(204).end();
  });

  return router;
}

/**
 * The PUBLIC receiver: no session, the signature is the authentication. Mounted BEFORE express.json(),
 * because the HMAC is over the exact bytes received and a JSON parser would consume and discard them.
 */
export function webhookReceiverRouter(service: TriggerService, limiter: RateLimiter): Router {
  const router = Router();
  // Per trigger, and BEFORE reading the body or checking the signature: rejecting a flood must be cheaper
  // than serving it. (An HMAC check and a 256 KB read are cheap, but not free, and floods are large.)
  const perTrigger = rateLimit(limiter, RATE_RULES.webhook, (req) => String(req.params.triggerId), 'requests to this webhook');
  router.post('/:triggerId', perTrigger, express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
    const { run, created } = await service.receive(uuidParam(req, 'triggerId'), {
      rawBody: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      contentType: req.get('content-type'),
      headers: req.headers,
      signature: req.get(SIGNATURE_HEADER),
      idempotencyKey: readIdempotencyKey(req),
    });
    if (!created) res.setHeader('Idempotent-Replayed', 'true');
    // Only the run id: the caller is a machine that proved it knows the secret, not a signed-in user,
    // so it gets no window into the run's data.
    res.status(created ? 202 : 200).json({ runId: run.id });
  });
  return router;
}
