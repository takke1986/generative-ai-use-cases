"""External services used as the user, through an AgentCore Gateway (#1882).

The gateway (published in the runtime config) takes the user's id token, which
the runtime has verified. For each user it uses the user's own token for the
service from AgentCore Identity. A user who has not consented yet gets a tool
result asking for consent, with a link (URL elicitation); the web client then
completes the consent.
"""

import logging

from mcp.client.streamable_http import streamablehttp_client
from strands.tools.mcp import MCPClient

logger = logging.getLogger(__name__)

GATEWAY_SYSTEM_PROMPT = """
Some of your tools use external services, such as GitHub, as the user.
If such a tool fails with "MCP Elicitation required" and a url, the user has not connected the service yet.
Then do not call the tool again: give the user that url as a Markdown link titled "Connect" with the service name.
Tell them that this chat sends the request again by itself once they have connected, so they do not need to send it again.
When the request comes again, call the tool again and just answer with its result.
The conversation does not keep the results of earlier tool calls, so do not comment on, correct or apologize for your earlier answers about connecting.
"""


def open_gateway(gateway_url: str, id_token: str) -> MCPClient | None:
    """An MCP client of the gateway, as the user of ``id_token``, or None."""
    try:
        client = MCPClient(lambda: streamablehttp_client(gateway_url, headers={"Authorization": f"Bearer {id_token}"}))
        client.start()
        return client
    except Exception as e:
        logger.warning(f"Could not connect to the gateway: {e}")
        return None


def close_gateway(client: MCPClient | None) -> None:
    if client is None:
        return
    try:
        client.stop(None, None, None)
    except Exception as e:
        logger.warning(f"Could not close the gateway client: {e}")
