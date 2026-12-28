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
CREATE_TASK = "microsoft365planner___createTask"
# Changes to an event that is already in the calendar
EVENT_CHANGES = {"microsoft365___updateEvent", "microsoft365___cancelEvent", "microsoft365___deleteEvent"}
APPROVAL_TOOLS = {"microsoft365___createEvent", *EVENT_CHANGES, "microsoft365teams___sendChatMessage", "microsoft365teams___sendChannelMessage", CREATE_TASK}
# The only value of select that listColleagues takes
DIRECTORY_FIELDS = "id,displayName,mail,userPrincipalName,jobTitle,department,companyName,officeLocation"
# The language of the code block that the screen shows as approval buttons
APPROVAL_BLOCK = "genuapproval"

CANCELLED = "Not done yet. GenU shows the user a button to approve this with the details you gave. Tell the user to check the details and press the button; do not call this tool again in this turn."
TASK_CANCELLED = "Not added yet. GenU shows the user one button to approve all the tasks you ask for in this turn. Call this tool for the tasks that remain, once each, then tell the user to check them and press the button."
NOT_AVAILABLE = "This needs the user's approval, which this screen cannot ask for. Tell the user to do it themselves."


def planner_task(arguments: dict[str, Any]) -> dict[str, Any]:
    """The task with its assignments in the form Planner takes.

    The model only names the assignees (the keys).
    """
    task = {key: arguments[key] for key in ("planId", "title", "dueDateTime") if arguments.get(key)}
    assignees = arguments.get("assignments")
    if isinstance(assignees, dict) and assignees:
        task["assignments"] = {user: {"@odata.type": "#microsoft.graph.plannerAssignment", "orderHint": " !"} for user in assignees}
    return task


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
        arguments = event.tool_use.get("input") or {}
        if name == CREATE_TASK:
            # The button works once per answer, so the tasks share one
            event.cancel_tool = TASK_CANCELLED
            held = next((p for p in self.pending if p["tool"] == CREATE_TASK), None)
            if held is None:
                held = {"tool": CREATE_TASK, "input": {"tasks": []}}
                self.pending.append(held)
            held["input"]["tasks"].append(planner_task(arguments))
            return
        self.pending.append({"tool": name, "input": arguments})
        event.cancel_tool = CANCELLED

    def blocks(self) -> list[str]:
        """The approval blocks for the calls asked for in this request."""
        return [approval_block(self.nonce, proposal) for proposal in self.pending] if self.nonce else []

    def describe_recipients(self, gateway_client) -> None:
        """Say who each held message or task goes to, from Microsoft 365 itself.

        The approved call carries only ids. The runtime looks the names up, so the
        card does not rely on the model's word for who will get the message.
        """
        if gateway_client is None:
            return
        for proposal in self.pending:
            try:
                if proposal["tool"] in EVENT_CHANGES:
                    proposal["event"] = current_event(gateway_client, proposal["input"].get("eventId"))
                    continue
                proposal["to"] = recipient_of(gateway_client, proposal)
                if proposal["tool"] == CREATE_TASK:
                    proposal["names"] = assignee_names(gateway_client, proposal["input"]["tasks"])
            except Exception as e:
                logger.warning(f"Could not look up who {proposal['tool']} goes to: {e}")


def _json_result(gateway_client, tool: str, arguments: dict[str, Any]) -> Any:
    result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=tool, arguments=arguments)
    for content in result.get("content", []):
        if isinstance(content, dict) and content.get("text"):
            return json.loads(content["text"])
    return None


def current_event(gateway_client, event_id: Any) -> dict[str, Any] | None:
    """What the event to change or cancel is now, for the card."""
    event = _json_result(gateway_client, "microsoft365___getEvent", {"eventId": event_id}) or {}
    if not event.get("start"):
        return None
    return {key: event.get(key) for key in ("subject", "start", "end", "location", "attendees")}


def plan_titles(gateway_client, plan_ids: set[str]) -> str | None:
    """The titles of the plans, with their teams, that held tasks go to."""
    teams = _json_result(gateway_client, "microsoft365teams___listMyTeams", {}) or {}
    titles = {}
    for team in teams.get("value", []):
        plans = _json_result(gateway_client, "microsoft365planner___listTeamPlans", {"teamId": team["id"]}) or {}
        titles.update({p["id"]: f"{team.get('displayName')} / {p.get('title')}" for p in plans.get("value", []) if p.get("id") in plan_ids})
        if len(titles) == len(plan_ids):
            break
    return ", ".join(titles.values()) or None


def assignee_names(gateway_client, tasks: list[dict[str, Any]]) -> dict[str, str]:
    """The names of the people the held tasks are assigned to, by user id."""
    ids = {user for task in tasks for user in task.get("assignments", {})}
    if not ids:
        return {}
    people = _json_result(gateway_client, "microsoft365directory___listColleagues", {"select": DIRECTORY_FIELDS}) or {}
    return {p["id"]: p["displayName"] for p in people.get("value", []) if p.get("id") in ids and p.get("displayName")}


def recipient_of(gateway_client, proposal: dict[str, Any]) -> str | None:
    """The chat, channel or plan that a held message or task goes to."""
    tool, arguments = proposal["tool"], proposal["input"]
    if tool == CREATE_TASK:
        return plan_titles(gateway_client, {task["planId"] for task in arguments["tasks"] if task.get("planId")})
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
    if tool == CREATE_TASK:
        tasks = arguments.get("tasks")
        if not isinstance(tasks, list) or not tasks or not all(isinstance(task, dict) for task in tasks):
            return None
    return {"tool": tool, "input": arguments}


def run_approved_call(gateway_client, call: dict[str, Any]) -> str:
    """Run the approved call through the gateway and describe the result for the model."""
    if call["tool"] == CREATE_TASK:
        status, outcome = _create_tasks(gateway_client, call["input"]["tasks"])
        return _report(call["tool"], status, outcome)
    try:
        result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=call["tool"], arguments=call["input"])
        texts = [c.get("text", "") for c in result.get("content", []) if isinstance(c, dict)]
        status = result.get("status", "success")
        outcome = "\n".join(t for t in texts if t)[:4000]
    except Exception as e:
        logger.warning(f"The approved call failed: {e}")
        status, outcome = "error", str(e)
    return _report(call["tool"], status, outcome)


def _create_tasks(gateway_client, tasks: list[dict[str, Any]]) -> tuple[str, str]:
    """Add the approved tasks one by one, so that one failure does not hide the others."""
    outcomes = []
    for task in tasks:
        try:
            result = gateway_client.call_tool_sync(tool_use_id=str(uuid.uuid4()), name=CREATE_TASK, arguments=task)
            ok = result.get("status", "success") == "success"
            detail = "" if ok else " ".join(c.get("text", "") for c in result.get("content", []) if isinstance(c, dict))[:500]
        except Exception as e:
            logger.warning(f"An approved task could not be added: {e}")
            ok, detail = False, str(e)[:500]
        outcomes.append((ok, f"- {task.get('title')}: {'added' if ok else f'NOT added ({detail})'}"))
    return "success" if all(ok for ok, _ in outcomes) else "error", "\n".join(text for _, text in outcomes)


def _report(tool: str, status: str, outcome: str) -> str:
    return f"The user pressed the approval button, and GenU ran {tool} with the approved details (status: {status}). Its result:\n{outcome}\nReport the outcome to the user from this result, with times in the user's time zone. Do not call {tool} again for this."
