"""Calls that send invitations wait for the user's approval button."""

import json
from types import SimpleNamespace

from src.approval import APPROVAL_BLOCK, CREATE_TASK, ApprovalHook, approved_call, run_approved_call, text_events

EVENT = {"subject": "Meeting", "attendees": [{"emailAddress": {"address": "hanako@example.com"}}]}


def before(hook, name, arguments):
    event = SimpleNamespace(tool_use={"name": name, "input": arguments}, cancel_tool=False)
    hook.before_tool_call(event)
    return event


def test_the_agent_cannot_create_an_event_itself():
    hook = ApprovalHook("nonce-1")
    event = before(hook, "microsoft365___createEvent", EVENT)
    assert event.cancel_tool and "button" in event.cancel_tool
    assert hook.pending == [{"tool": "microsoft365___createEvent", "input": EVENT}]


def test_other_tools_run_as_usual():
    hook = ApprovalHook("nonce-1")
    assert before(hook, "microsoft365___listMyEvents", {}).cancel_tool is False
    assert hook.pending == []


def test_without_the_screens_nonce_there_is_no_button_and_no_call():
    hook = ApprovalHook(None)
    assert before(hook, "microsoft365___createEvent", EVENT).cancel_tool
    assert hook.blocks() == []


def test_the_runtime_writes_the_button_with_the_nonce():
    hook = ApprovalHook("nonce-1")
    before(hook, "microsoft365___createEvent", EVENT)
    [block] = hook.blocks()
    assert block.strip().startswith(f"```{APPROVAL_BLOCK}")
    payload = json.loads(block.strip().splitlines()[1])
    assert payload == {"nonce": "nonce-1", "tool": "microsoft365___createEvent", "input": EVENT}
    # It reaches the screen as text of its own block
    assert [list(e["event"]) for e in text_events(block)] == [["contentBlockStart"], ["contentBlockDelta"], ["contentBlockStop"]]


def test_only_calls_that_need_approval_are_taken_back():
    assert approved_call({"tool": "microsoft365___createEvent", "input": EVENT}) == {"tool": "microsoft365___createEvent", "input": EVENT}
    assert approved_call({"tool": "microsoft365___createReplyDraft", "input": {}}) is None
    assert approved_call({"tool": "microsoft365___createEvent", "input": "x"}) is None
    assert approved_call(None) is None


def test_the_approved_call_runs_as_approved_and_is_reported():
    calls = []

    class FakeGateway:
        def call_tool_sync(self, tool_use_id, name, arguments):
            calls.append((name, arguments))
            return {"status": "success", "content": [{"text": '{"id": "e1"}'}]}

    note = run_approved_call(FakeGateway(), {"tool": "microsoft365___createEvent", "input": EVENT})
    assert calls == [("microsoft365___createEvent", EVENT)]
    assert "approval button" in note and '"id": "e1"' in note and "Do not call" in note


def test_a_teams_message_waits_for_approval_too():
    hook = ApprovalHook("nonce-1")
    message = {"chatId": "19:abc", "body": {"content": "Thanks"}}
    assert before(hook, "microsoft365teams___sendChatMessage", message).cancel_tool
    assert hook.pending == [{"tool": "microsoft365teams___sendChatMessage", "input": message}]
    assert before(hook, "microsoft365teams___listChatMessages", {"chatId": "19:abc"}).cancel_tool is False


def test_a_channel_post_waits_for_approval_too():
    hook = ApprovalHook("nonce-1")
    post = {"teamId": "t1", "channelId": "c1", "body": {"content": "Minutes"}}
    assert before(hook, "microsoft365teams___sendChannelMessage", post).cancel_tool
    assert before(hook, "microsoft365files___searchFiles", {"requests": []}).cancel_tool is False


class FakeGateway:
    """Answers the lookups the runtime makes for a held Teams message."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def call_tool_sync(self, tool_use_id, name, arguments):
        self.calls.append(name)
        return {"status": "success", "content": [{"text": json.dumps(self.answers[name])}]}


CHATS = {
    "value": [
        {
            "id": "19:chat-1",
            "topic": None,
            "members": [{"userId": "me", "displayName": "デモ 太郎"}, {"userId": "hanako", "displayName": "同僚 花子"}],
        }
    ]
}


def test_the_card_says_who_a_chat_message_goes_to():
    hook = ApprovalHook("nonce-1")
    before(hook, "microsoft365teams___sendChatMessage", {"chatId": "19:chat-1", "body": {"content": "OK"}})
    gateway = FakeGateway({"microsoft365teams___listMyChats": CHATS, "microsoft365___getMyProfile": {"id": "me"}})
    hook.describe_recipients(gateway)
    [block] = hook.blocks()
    payload = json.loads(block.split("\n", 3)[3].rsplit("```", 1)[0])
    assert payload["to"] == "同僚 花子"
    # The approved call itself is unchanged: only the ids go back
    assert payload["input"] == {"chatId": "19:chat-1", "body": {"content": "OK"}}


def test_the_card_names_the_team_and_channel():
    hook = ApprovalHook("nonce-1")
    before(hook, "microsoft365teams___sendChannelMessage", {"teamId": "t1", "channelId": "c1", "body": {"content": "OK"}})
    gateway = FakeGateway(
        {
            "microsoft365teams___listMyTeams": {"value": [{"id": "t1", "displayName": "TKマーケット"}]},
            "microsoft365teams___listTeamChannels": {"value": [{"id": "c1", "displayName": "General"}]},
        }
    )
    hook.describe_recipients(gateway)
    assert hook.pending[0]["to"] == "TKマーケット / General"


def test_a_failed_lookup_still_shows_the_card():
    class Failing:
        def call_tool_sync(self, **kwargs):
            raise RuntimeError("gateway down")

    hook = ApprovalHook("nonce-1")
    before(hook, "microsoft365teams___sendChatMessage", {"chatId": "19:chat-1", "body": {"content": "OK"}})
    hook.describe_recipients(Failing())
    assert "to" not in hook.pending[0]
    assert len(hook.blocks()) == 1


def test_the_approved_call_shows_in_the_trace():
    from src.approval import tool_use_events

    start, delta, stop = tool_use_events({"tool": "microsoft365teams___sendChatMessage", "input": {"chatId": "19:chat-1"}})
    assert start["event"]["contentBlockStart"]["start"]["toolUse"]["name"] == "microsoft365teams___sendChatMessage"
    assert json.loads(delta["event"]["contentBlockDelta"]["delta"]["toolUse"]["input"]) == {"chatId": "19:chat-1"}
    assert stop == {"event": {"contentBlockStop": {}}}


ASSIGNMENT = {"@odata.type": "#microsoft.graph.plannerAssignment", "orderHint": " !"}


def held_tasks():
    hook = ApprovalHook("nonce-1")
    assert before(hook, CREATE_TASK, {"planId": "p1", "title": "Prices", "dueDateTime": "2027-01-15T10:00:00Z", "assignments": {"u1": {}}}).cancel_tool
    assert before(hook, CREATE_TASK, {"planId": "p1", "title": "Contact point"}).cancel_tool
    return hook


def test_the_tasks_of_one_answer_share_one_button():
    [proposal] = held_tasks().pending
    assert proposal["input"]["tasks"] == [
        {"planId": "p1", "title": "Prices", "dueDateTime": "2027-01-15T10:00:00Z", "assignments": {"u1": ASSIGNMENT}},
        {"planId": "p1", "title": "Contact point"},
    ]
    assert len(held_tasks().blocks()) == 1


def test_the_card_names_the_plan_and_the_assignees():
    answers = {
        "microsoft365teams___listMyTeams": [{"id": "t1", "displayName": "TK"}],
        "microsoft365planner___listTeamPlans": [{"id": "p1", "title": "New service"}],
        "microsoft365directory___listColleagues": [{"id": "u1", "displayName": "Hanako"}, {"id": "u2", "displayName": "Jiro"}],
    }

    class FakeGateway:
        def call_tool_sync(self, tool_use_id, name, arguments):
            return {"status": "success", "content": [{"text": json.dumps({"value": answers[name]})}]}

    hook = held_tasks()
    hook.describe_recipients(FakeGateway())
    assert hook.pending[0]["to"] == "TK / New service"
    assert hook.pending[0]["names"] == {"u1": "Hanako"}


def test_approved_tasks_are_added_one_by_one_and_a_failure_is_reported():
    added = []

    class FakeGateway:
        def call_tool_sync(self, tool_use_id, name, arguments):
            added.append((name, arguments))
            if arguments["title"] == "Contact point":
                return {"status": "error", "content": [{"text": "Forbidden"}]}
            return {"status": "success", "content": [{"text": "{}"}]}

    call = approved_call({"tool": CREATE_TASK, "input": held_tasks().pending[0]["input"]})
    note = run_approved_call(FakeGateway(), call)
    assert [arguments["title"] for _, arguments in added] == ["Prices", "Contact point"]
    assert "Prices: added" in note and "Contact point: NOT added (Forbidden)" in note and "status: error" in note


def test_approved_tasks_must_be_a_list_of_tasks():
    for tasks in (None, [], "x", ["x"]):
        assert approved_call({"tool": CREATE_TASK, "input": {"tasks": tasks}}) is None


def test_event_changes_wait_for_approval_and_show_the_event_as_it_is():
    current = {"id": "e1", "subject": "Meeting", "start": {"dateTime": "2026-12-28T02:00:00.0000000", "timeZone": "UTC"}, "body": {"content": "<html>"}}

    class FakeGateway:
        def call_tool_sync(self, tool_use_id, name, arguments):
            assert (name, arguments) == ("microsoft365___getEvent", {"eventId": "e1"})
            return {"status": "success", "content": [{"text": json.dumps(current)}]}

    for tool in ("updateEvent", "cancelEvent", "deleteEvent"):
        hook = ApprovalHook("nonce-1")
        assert before(hook, f"microsoft365___{tool}", {"eventId": "e1"}).cancel_tool
        hook.describe_recipients(FakeGateway())
        assert hook.pending[0]["event"]["subject"] == "Meeting"
        assert "body" not in hook.pending[0]["event"]
        # What runs is only what was asked for
        assert approved_call(hook.pending[0]) == {"tool": f"microsoft365___{tool}", "input": {"eventId": "e1"}}
