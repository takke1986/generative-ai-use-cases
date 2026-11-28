// A user connects an external service for agents in another tab (#1882).
// When the connection completes there, the chat tab sends the request again.
const CHANNEL = 'genu-agent-identity';

type ConnectedEvent = { type: 'connected' };

/** Tells the other tabs that the user has connected a service */
export const notifyConnected = (): void => {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ type: 'connected' } satisfies ConnectedEvent);
  channel.close();
};

/** Calls onConnected when the user connects a service in another tab */
export const subscribeConnected = (onConnected: () => void): (() => void) => {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (e: MessageEvent<ConnectedEvent>) => {
    if (e.data?.type === 'connected') onConnected();
  };
  return () => channel.close();
};

// The consent link of AgentCore Identity that the agent shows
const CONNECT_LINK =
  /https:\/\/bedrock-agentcore\.[a-z0-9-]+\.amazonaws\.com\//;

/**
 * The request to send again after connecting: the user's last request, when
 * the agent answered it with a link to connect. Otherwise null.
 */
export const requestToResend = (
  messages: { role: string; content: string }[]
): string | null => {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant' || !CONNECT_LINK.test(last.content)) {
    return null;
  }
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content;
  }
  return null;
};
