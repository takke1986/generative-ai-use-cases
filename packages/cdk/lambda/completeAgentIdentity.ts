import { Request, Response } from 'express';
import {
  BedrockAgentCoreClient,
  CompleteResourceTokenAuthCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { idTokenFromRequest, sendJson } from './utils/http';
import { verifyToken } from './utils/auth';

/**
 * Completes a user's consent to an external service for agents (#1882).
 *
 * After the user approves access on the service's page, AgentCore Identity
 * sends the browser back to the web client with a session URI. The web client
 * posts it here, and this binds the session to the signed-in user: AgentCore
 * Identity checks that the user who started the flow (the gateway call with
 * the same user's id token) is the one completing it, then stores the user's
 * token for the service.
 */
export const handler = async (
  request: Request,
  response: Response
): Promise<void> => {
  const sessionUri = (request.body ?? {}).sessionUri;
  if (typeof sessionUri !== 'string' || !sessionUri) {
    return sendJson(response, 400, { error: 'sessionUri is required' });
  }
  const idToken = idTokenFromRequest(request);
  if (!idToken || !(await verifyToken(idToken))) {
    return sendJson(response, 401, { message: 'Unauthorized' });
  }

  const client = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
  try {
    await client.send(
      new CompleteResourceTokenAuthCommand({
        sessionUri,
        userIdentifier: { userToken: idToken },
      })
    );
  } catch (e) {
    console.error('CompleteResourceTokenAuth failed', e);
    // An expired session (10 minutes) or another user's session
    return sendJson(response, 400, {
      error: 'The consent could not be completed',
    });
  }
  return sendJson(response, 200, { completed: true });
};
