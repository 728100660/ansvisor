import { Router } from 'express';
import {
  assertBrandAccess,
  assertRole,
  MANAGER_ROLES,
  assertPromptAccess,
  brandAccessOf,
} from '../lib/access.js';
import { CollectionError } from '../lib/tobeseen/collection-service.js';
import { collectionService } from '../lib/tobeseen/runtime.js';

const router = Router();
const requireOrganization = async (req) => {
  const organizationId = req.user?.id ? (await brandAccessOf(req.user.id)).orgId : null;
  if (!organizationId)
    throw new CollectionError(
      'authenticated organization is required',
      401,
      'organization_required',
    );
  return organizationId;
};
async function requireWritableBrand(req, brandId) {
  const access = await assertBrandAccess(brandId, req.user?.id);
  await assertRole(
    req.user?.id,
    MANAGER_ROLES,
    'Only admins and managers can start or retry paid collection.',
  );
  return access.orgId;
}
async function requirePromptBrand(req, promptId, brandId) {
  const [prompt] = await assertPromptAccess(promptId, req.user?.id);
  if (prompt.prompt_sets?.brand_id !== brandId) {
    throw new CollectionError(
      'prompt does not belong to the requested brand',
      403,
      'prompt_brand_mismatch',
    );
  }
}
const handleError = (res, error) => {
  if (error instanceof CollectionError)
    return res.status(error.status).json({ error: error.code, message: error.message });
  if (error?.status)
    return res
      .status(error.status)
      .json({ error: error.code ?? 'forbidden', message: error.message });
  return res.status(500).json({ error: 'server_error', message: error.message });
};

router.post('/batches', async (req, res) => {
  try {
    await requireOrganization(req);
    const organizationId = await requireWritableBrand(req, req.body?.brandId);
    if (req.body?.promptId) await requirePromptBrand(req, req.body.promptId, req.body.brandId);
    const batch = await collectionService.createBatch({
      ...req.body,
      organizationId,
      createdBy: req.user?.id,
    });
    await collectionService.dispatchBatch(batch.id);
    return res.status(202).json(collectionService.status(batch.id, organizationId));
  } catch (error) {
    return handleError(res, error);
  }
});

router.get('/batches/:id', async (req, res) => {
  try {
    const batch = collectionService.status(req.params.id, await requireOrganization(req));
    await assertBrandAccess(batch.brandId, req.user?.id);
    return res.json(batch);
  } catch (error) {
    return handleError(res, error);
  }
});

router.post('/batches/:id/retry-failed', async (req, res) => {
  try {
    const organizationId = await requireOrganization(req);
    const batch = collectionService.status(req.params.id, organizationId);
    await requireWritableBrand(req, batch.brandId);
    return res.status(202).json(await collectionService.retryFailed(batch.id));
  } catch (error) {
    return handleError(res, error);
  }
});

router.post('/sync', async (req, res) => {
  try {
    const serviceRole =
      req.user?.role === 'service_role' || req.user?.app_metadata?.role === 'service_role';
    if (!serviceRole)
      throw new CollectionError(
        'sync is restricted to the collection worker',
        403,
        'sync_forbidden',
      );
    return res.json(await collectionService.sync());
  } catch (error) {
    return handleError(res, error);
  }
});

export default router;
