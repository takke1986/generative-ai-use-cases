// A user connects an external service for agents in a popup window (#1882).
// When the connection completes there, the chat sends the request again.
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

export const isConnectLink = (href: string): boolean =>
  /^https:\/\/bedrock-agentcore\.[a-z0-9-]+\.amazonaws\.com\//.test(href);

const POPUP_WIDTH = 600;
const POPUP_HEIGHT = 720;

/** Opens the consent page in a popup over the chat, or a new tab when popups are blocked */
export const openConnectPopup = (href: string): void => {
  const left = window.screenX + (window.outerWidth - POPUP_WIDTH) / 2;
  const top = window.screenY + (window.outerHeight - POPUP_HEIGHT) / 2;
  const popup = window.open(
    href,
    'genu-agent-identity',
    `popup,width=${POPUP_WIDTH},height=${POPUP_HEIGHT},left=${left},top=${top}`
  );
  if (popup) {
    popup.focus();
  } else {
    window.open(href, '_blank', 'noopener');
  }
};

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
