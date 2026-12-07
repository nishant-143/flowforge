import { CredentialInputSchema, type CredentialInput } from '@flowforge/shared';
import { Router } from 'express';
import { uuidParam } from '../../lib/http.js';
import type { TokenService } from '../../lib/tokens.js';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import type { CredentialService } from './credentials.service.js';

/**
 * Write-only secrets: you can create, replace and delete a credential, and list metadata, but no
 * endpoint returns a secret. Not even to its owner — a stolen session token must not be enough to
 * exfiltrate every API key the user ever stored.
 */
export function credentialsRouter(service: CredentialService, tokens: TokenService): Router {
  const router = Router();
  router.use(authenticate(tokens));

  router.get('/', async (req, res) => {
    res.json({ credentials: await service.list(requireAuth(req).userId) });
  });

  router.post('/', validateBody(CredentialInputSchema), async (req, res) => {
    const credential = await service.create(requireAuth(req).userId, req.body as CredentialInput);
    res.status(201).location(`/api/credentials/${credential.id}`).json({ credential });
  });

  router.put('/:id', validateBody(CredentialInputSchema), async (req, res) => {
    res.json({ credential: await service.replace(requireAuth(req).userId, uuidParam(req, 'id'), req.body as CredentialInput) });
  });

  router.delete('/:id', async (req, res) => {
    await service.delete(requireAuth(req).userId, uuidParam(req, 'id'));
    res.status(204).end();
  });

  return router;
}
