import { Router } from 'express';
import { collectionCallbackEndpointRef, collectionService } from '../lib/tobeseen/runtime.js';
import { CollectionError } from '../lib/tobeseen/collection-service.js';

const router = Router();
router.post('/:endpointRef', async (req, res) => {
  try {
    const expectedEndpoint = collectionCallbackEndpointRef;
    if (req.params.endpointRef !== expectedEndpoint) {
      return res.status(404).json({ error: 'unknown_callback_endpoint' });
    }
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'invalid_payload' });
    const result = await collectionService.callback({ rawBody: req.body, headers: req.headers });
    return res.status(result.staged ? 202 : 200).json({ received: true });
  } catch (error) {
    if (error instanceof CollectionError)
      return res.status(error.status).json({ error: error.code, message: error.message });
    return res.status(500).json({ error: 'server_error', message: error.message });
  }
});
export default router;
