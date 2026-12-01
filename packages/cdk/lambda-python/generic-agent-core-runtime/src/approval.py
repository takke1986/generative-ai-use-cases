"""Actions that wait for the user's approval in the screen.

Some tools act outside the user's own data at once, such as an event that
sends invitations. The agent cannot call them: the call is cancelled, and
the runtime itself (not the model) writes a block that the screen shows as
an approval button. The block carries the request's nonce, which the screen
made for this request and the model has not seen, so a block that the model
writes (for example when an email tells it to) gets no button. When the user
presses the button, the screen sends the approved call back and the runtime
runs exactly it, without the model choosing the arguments again.
"""

import json
import logging
import uuid
from typing import Any

from strands.hooks import BeforeToolCallEvent, HookProvider, HookRegistry

logger = logging.getLogger(__name__)

# Tools whose call waits for the user's approval
APPROVAL_TOOLS = {"microsoft365___createEvent", "microsoft365teams___sendChatMessage", "microsoft365teams___sendChannelMessage"}
# The language of the code block that the screen shows as approval buttons
APPROVAL_BLOCK = "genuapproval"

CANCELLED = "Not done yet. GenU shows the user a button to approve this with the details you gave. Tell the user to check the details and press the button; do not call this tool again in this turn."
NOT_AVAILABLE = "This needs the user's approval, which this screen cannot ask for. Tell the user to do it themselves."


class ApprovalHook(HookProvider):
    """Cancels the calls that need approval and keeps what was asked for."""

    def __init__(self, nonce: str | None):
        self.nonce = nonce
        self.pending: list[dict[str, Any]] = []

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        registry.add_callback(BeforeToolCallEvent, self.before_tool_call)

    def before_tool_call(self, event: BeforeToolCallEvent) -> None:
        name = event.tool_use.get("name")
        if name not in APPROVAL_TOOLS:
            return
        if not self.nonce:
            event.cancel_tool = NOT_AVAILABLE
            return
        self.pending.append({"tool": name, "input": event.tool_use.get("input") or {}})
        event.cancel_tool = CANCELLED

    def blocks(self) -> list[str]:
        """The approval blocks for the calls asked for in this request."""
        return [approval_block(self.nonce, proposal) for proposal in self.pending] if self.nonce else []

    def describe_recipients(self, gateway_client) -> None:
        """Say who each held Teams message goes to, from Microsoft 365 itself.

        The approved call carries only ids. The runtime looks the names up, so the
        card does not rely on the model's word for who will get the message.
        """
        if gateway_client is None:
            return
        for proposal in self.pending:
            try:
                proposal["to"] = recipient_of(gateway_client, proposal)
            except Exception as e:
                logger.warning(f"Could not look up who {proposal['tool']} goes to: {e}")


def _json_result(gateway_client, tool: str, arguments: dict[str, Any]) -> Any:
    result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=tool, arguments=arguments)
    for content in result.get("content", []):
        if isinstance(content, dict) and content.get("text"):
            return json.loads(content["text"])
    return None


def recipient_of(gateway_client, proposal: dict[str, Any]) -> str | None:
    """The chat's topic or members, or the team and channel names, of a held message."""
    tool, arguments = proposal["tool"], proposal["input"]
    if tool == "microsoft365teams___sendChatMessage":
        chats = _json_result(gateway_client, "microsoft365teams___listMyChats", {"expand": "members"}) or {}
        me = _json_result(gateway_client, "microsoft365___getMyProfile", {}) or {}
        for chat in chats.get("value", []):
            if chat.get("id") != arguments.get("chatId"):
                continue
            names = [m.get("displayName") for m in chat.get("members", []) if m.get("userId") != me.get("id") and m.get("displayName")]
            return chat.get("topic") or ", ".join(names) or None
        return None
    if tool == "microsoft365teams___sendChannelMessage":
        teams = _json_result(gateway_client, "microsoft365teams___listMyTeams", {}) or {}
        team = next((t for t in teams.get("value", []) if t.get("id") == arguments.get("teamId")), None)
        if team is None:
            return None
        channels = _json_result(gateway_client, "microsoft365teams___listTeamChannels", {"teamId": team["id"]}) or {}
        channel = next((c for c in channels.get("value", []) if c.get("id") == arguments.get("channelId")), None)
        return f"{team.get('displayName')} / {channel.get('displayName')}" if channel else team.get("displayName")
    return None


def approval_block(nonce: str, proposal: dict[str, Any]) -> str:
    payload = json.dumps({"nonce": nonce, **proposal}, ensure_ascii=False)
    return f"\n\n```{APPROVAL_BLOCK}\n{payload}\n```\n"


def tool_use_events(call: dict[str, Any]) -> list[dict[str, Any]]:
    """Stream events that show the approved call in the answer's trace, like the model's own calls."""
    tool_use_id = f"approved-{uuid.uuid4()}"
    return [
        {"event": {"contentBlockStart": {"start": {"toolUse": {"name": call["tool"], "toolUseId": tool_use_id}}}}},
        {"event": {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(call["input"], ensure_ascii=False)}}}}},
        {"event": {"contentBlockStop": {}}},
    ]


def text_events(text: str) -> list[dict[str, Any]]:
    """Stream events that put text in the answer as a block of its own."""
    return [
        {"event": {"contentBlockStart": {"start": {"text": ""}}}},
        {"event": {"contentBlockDelta": {"delta": {"text": text}}}},
        {"event": {"contentBlockStop": {}}},
    ]


def approved_call(value: Any) -> dict[str, Any] | None:
    """The approved call sent back by the screen, if it is one that needs approval."""
    if not isinstance(value, dict):
        return None
    tool, arguments = value.get("tool"), value.get("input")
    if tool not in APPROVAL_TOOLS or not isinstance(arguments, dict):
        return None
    return {"tool": tool, "input": arguments}


def run_approved_call(gateway_client, call: dict[str, Any]) -> str:
    """Run the approved call through the gateway and describe the result for the model."""
    try:
        result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=call["tool"], arguments=call["input"])
        texts = [c.get("text", "") for c in result.get("content", []) if isinstance(c, dict)]
        status = result.get("status", "success")
        outcome = "\n".join(t for t in texts if t)[:4000]
    except Exception as e:
        logger.warning(f"The approved call failed: {e}")
        status, outcome = "error", str(e)
    return f"The user pressed the approval button, and GenU ran {call['tool']} with the approved details (status: {status}). Its result:\n{outcome}\nReport the outcome to the user from this result, with times in the user's time zone. Do not call {call['tool']} again for this."
