// A link to the AgentCore Identity consent page, written by an agent when a
// Gateway tool needs the user to connect a service ("Connect").
const CONNECT_LINK =
  /\]\(https:\/\/bedrock-agentcore\.[a-z0-9-]+\.amazonaws\.com\/identities\/oauth2\/authorize\?/;

/**
 * Keep only the first Connect link of an agent's answer.
 *
 * When the agent calls several tools of one service at once, each Gateway
 * target returns its own consent link, though one consent covers them all.
 * The links cannot tell which service they are for, so later ones are
 * dropped with their line; another service still needing a connection
 * shows its link in the answer to the request sent again after connecting.
 */
export const keepFirstConnectLink = (markdown: string): string => {
  let seen = false;
  return markdown
    .split('\n')
    .filter((line) => {
      if (!CONNECT_LINK.test(line)) return true;
      if (seen) return false;
      seen = true;
      return true;
    })
    .join('\n');
};
