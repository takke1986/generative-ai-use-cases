import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import useHttp from '../hooks/useHttp';
import { notifyConnected } from '../utils/agentIdentity';

type Status = 'completing' | 'completed' | 'failed';

/**
 * Where a user comes back after approving an external service for agents
 * (#1882). The session in the URL is bound to the signed-in user on the
 * server, which then keeps the user's token for the service.
 */
const OAuthCallbackPage: React.FC = () => {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const http = useHttp();
  const [status, setStatus] = useState<Status>('completing');
  // Completed once, also under React's development double effects
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const sessionUri =
      searchParams.get('session_id') ?? searchParams.get('session_uri');
    if (!sessionUri) {
      setStatus('failed');
      return;
    }
    http
      .post('/agent-identity/complete', { sessionUri })
      .then(() => {
        setStatus('completed');
        // The chat sends the request again
        notifyConnected();
        // Closes only the popup the chat opened; a normal tab stays open
        setTimeout(() => window.close(), 1500);
      })
      .catch(() => setStatus('failed'));
  }, [http, searchParams]);

  return (
    <div className="flex h-screen flex-col items-center justify-center gap-4 p-4 text-center">
      <p className="text-lg font-semibold">
        {t(`agent_builder.oauth_${status}`)}
      </p>
      {status !== 'completing' && (
        <Link to="/agent-builder" className="text-aws-smile hover:underline">
          {t('agent_builder.oauth_back')}
        </Link>
      )}
    </div>
  );
};

export default OAuthCallbackPage;
