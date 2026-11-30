"""Whether the Microsoft account connected for a user is the user's own.

The Connect link opens Microsoft's sign-in, where any account signed in to
the browser can be picked. The gateway then keeps that account's token for
the GenU user, and the agent would read and act on another person's mail and
calendar. Before Microsoft 365 tools are used, the connected account is
compared with the email of the GenU sign-in; on a mismatch the tools are
left out of the request and the gateway is asked for a new consent link, so
the user can connect their own account.
"""

import base64
import json
import logging
import uuid
from dataclasses import dataclass
from typing import Any

from .gateway import FORCE_AUTHENTICATION

logger = logging.getLogger(__name__)

PROFILE_TOOL = "microsoft365___getMyProfile"
MICROSOFT365_PREFIX = "microsoft365"


def email_of(id_token: str | None) -> str | None:
    """The email claim of an id token the runtime has verified, lower-cased."""
    try:
        payload = (id_token or "").split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (IndexError, ValueError):
        return None
    email = claims.get("email")
    return email.strip().lower() if isinstance(email, str) and email.strip() else None


def tool_name(tool: Any) -> str:
    return str(getattr(tool, "tool_name", tool))


def uses_microsoft365(tools: list[Any]) -> bool:
    return any(tool_name(t).startswith(MICROSOFT365_PREFIX) for t in tools)


def without_microsoft365(tools: list[Any]) -> list[Any]:
    return [t for t in tools if not tool_name(t).startswith(MICROSOFT365_PREFIX)]


def _texts(result: dict[str, Any]) -> str:
    return "\n".join(c.get("text") or "" for c in result.get("content", []) if isinstance(c, dict))


@dataclass
class Mismatch:
    connected: str
    expected: str
    # The gateway's answer asking for a new consent, with its link
    consent: str
    # Where the user connects again, when the deployment has a consent portal
    portal_url: str | None = None

    def system_prompt(self) -> str:
        if self.portal_url:
            return f"""
The Microsoft account connected for this user is {self.connected}, but the user signed in to GenU as {self.expected}.
GenU does not act as another person, so the Microsoft 365 tools are off for this request.
Tell the user this first, in their language. Then ask them to connect their own account ({self.expected}) again on the consent portal, as a Markdown link titled "Connect" with the service name: {self.portal_url}
Tell them to pick {self.expected} on Microsoft's sign-in page. Do not show any other link.
If the portal still shows {self.connected}, tell them to ask an administrator to revoke the app's access for {self.connected} in Microsoft Entra, then connect again.
"""
        return f"""
The Microsoft account connected for this user is {self.connected}, but the user signed in to GenU as {self.expected}.
GenU does not act as another person, so the Microsoft 365 tools are off for this request.
Tell the user this first, in their language. Then let them connect their own account ({self.expected}) from the link below, as a Markdown link titled "Connect" with the service name, and tell them to pick {self.expected} on Microsoft's sign-in page.
The gateway's answer with the link:
{self.consent[:2000]}
If it has no link, tell them to ask an administrator to revoke the app's access for {self.connected} in Microsoft Entra, then connect again.
"""


def check_microsoft_account(gateway_client: Any, expected: str | None, portal_url: str | None = None) -> Mismatch | None:
    """A Mismatch when the connected Microsoft account is not ``expected``.

    None when it matches, when the user has not connected yet (the agent asks
    them as usual), or when it cannot be checked.
    """
    if not expected:
        logger.info("No email in the id token, the Microsoft account is not checked")
        return None
    try:
        result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=PROFILE_TOOL, arguments={})
        if result.get("status") == "error":
            return None
        profile = json.loads(_texts(result))
    except Exception as e:
        logger.warning(f"Could not check the Microsoft account: {e}")
        return None
    addresses = {a.strip().lower() for a in (profile.get("mail"), profile.get("userPrincipalName")) if isinstance(a, str) and a.strip()}
    if not addresses or expected in addresses:
        return None
    connected = profile.get("userPrincipalName") or profile.get("mail")
    logger.warning("The connected Microsoft account is not the signed-in user's, asking for a new consent")
    try:
        consent = _texts(gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=PROFILE_TOOL, arguments={}, meta=FORCE_AUTHENTICATION))
    except Exception as e:
        logger.warning(f"Could not ask for a new consent: {e}")
        consent = ""
    return Mismatch(connected=connected, expected=expected, consent=consent, portal_url=portal_url)
