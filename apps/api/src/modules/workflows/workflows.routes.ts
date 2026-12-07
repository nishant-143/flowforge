import { Router } from 'express';
import { authenticate, requireAuth } from '../../middleware/authenticate.js';
import { validateBody } from '../../middleware/validate.js';
import { parseQuery, positiveIntParam, requireIfMatch, setEtag, uuidParam } from '../../lib/http.js';
import type { TokenService } from '../../lib/tokens.js';
import type { WorkflowService } from './workflows.service.js';
import {
  CreateWorkflowSchema,
  ListWorkflowsQuerySchema,
  SaveDefinitionSchema,
  UpdateWorkflowSchema,
  type CreateWorkflowInput,
  type SaveDefinitionInput,
  type UpdateWorkflowInput,
} from './workflows.schemas.js';

/** Routes stay thin: parse HTTP → call service → shape HTTP. All rules live in the service. */
export function workflowsRouter(service: WorkflowService, tokens: TokenService): Router {
  const router = Router();
  router.use(authenticate(tokens)); // every workflow endpoint requires a logged-in user

  router.post('/', validateBody(CreateWorkflowSchema), async (req, res) => {
    const workflow = await service.create(requireAuth(req).userId, req.body as CreateWorkflowInput);
    setEtag(res, workflow.revision);
    res.status(201).location(`/api/workflows/${workflow.id}`).json({ workflow });
  });

  router.get('/', async (req, res) => {
    res.json(await service.list(requireAuth(req).userId, parseQuery(ListWorkflowsQuerySchema, req)));
  });

  router.get('/:id', async (req, res) => {
    const workflow = await service.get(requireAuth(req).userId, uuidParam(req, 'id'));
    setEtag(res, workflow.revision);
    res.json({ workflow });
  });

  router.patch('/:id', validateBody(UpdateWorkflowSchema), async (req, res) => {
    const id = uuidParam(req, 'id');
    const workflow = await service.update(requireAuth(req).userId, id, requireIfMatch(req), req.body as UpdateWorkflowInput);
    setEtag(res, workflow.revision);
    res.json({ workflow });
  });

  router.put('/:id/definition', validateBody(SaveDefinitionSchema), async (req, res) => {
    const id = uuidParam(req, 'id');
    const { definition } = req.body as SaveDefinitionInput;
    const workflow = await service.saveDefinition(requireAuth(req).userId, id, requireIfMatch(req), definition);
    setEtag(res, workflow.revision);
    res.json({ workflow });
  });

  router.get('/:id/versions', async (req, res) => {
    res.json({ versions: await service.listVersions(requireAuth(req).userId, uuidParam(req, 'id')) });
  });

  router.get('/:id/versions/:version', async (req, res) => {
    const version = await service.getVersion(requireAuth(req).userId, uuidParam(req, 'id'), positiveIntParam(req, 'version'));
    // Versions are immutable → safe for browsers/CDNs to cache forever.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.json({ version });
  });

  router.post('/:id/versions/:version/restore', async (req, res) => {
    const workflow = await service.restoreVersion(
      requireAuth(req).userId,
      uuidParam(req, 'id'),
      positiveIntParam(req, 'version'),
      requireIfMatch(req),
    );
    setEtag(res, workflow.revision);
    res.json({ workflow });
  });

  router.post('/:id/duplicate', async (req, res) => {
    const workflow = await service.duplicate(requireAuth(req).userId, uuidParam(req, 'id'));
    setEtag(res, workflow.revision);
    res.status(201).location(`/api/workflows/${workflow.id}`).json({ workflow });
  });

  return router;
}
