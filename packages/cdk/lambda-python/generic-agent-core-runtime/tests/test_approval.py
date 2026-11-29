"""Calls that send invitations wait for the user's approval button."""

import json
from types import SimpleNamespace

from src.approval import APPROVAL_BLOCK, ApprovalHook, approved_call, run_approved_call, text_events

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
