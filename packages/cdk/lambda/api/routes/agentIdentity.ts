import { Router } from 'express';
import { handler as completeAgentIdentityHandler } from '../../completeAgentIdentity';
import { route } from '../../utils/http';

export const router = Router();

// A user's consent to an external service for agents (#1882)
router.post('/complete', route(completeAgentIdentityHandler));
