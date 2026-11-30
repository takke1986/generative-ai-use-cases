import base64
import json

from src.account_check import Mismatch, check_microsoft_account, email_of, uses_microsoft365, without_microsoft365
from src.gateway import FORCE_AUTHENTICATION


def token(claims):
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"header.{body}.signature"


class Tool:
    def __init__(self, name):
        self.tool_name = name


class Gateway:
    """Answers getMyProfile with a profile, and a consent link when forced."""

    def __init__(self, profile=None, status="success"):
        self.profile = profile
        self.status = status
        self.calls = []

    def call_tool_sync(self, tool_use_id, name, arguments=None, meta=None):
        self.calls.append((name, meta))
        if meta == FORCE_AUTHENTICATION:
            return {"status": "error", "content": [{"text": "MCP Elicitation required: https://example.com/authorize?request_uri=x"}]}
        if self.status == "error":
            return {"status": "error", "content": [{"text": "MCP Elicitation required: https://example.com/authorize?request_uri=y"}]}
        return {"status": "success", "content": [{"text": json.dumps(self.profile)}]}


def test_email_of_reads_the_email_claim():
    assert email_of(token({"email": " Demo.Me@Example.com "})) == "demo.me@example.com"
    assert email_of(token({"sub": "1"})) is None
    assert email_of("not a token") is None
    assert email_of(None) is None


def test_the_users_own_account_passes():
    gateway = Gateway({"mail": "Demo.Me@example.com", "userPrincipalName": "demo.me@example.com"})
    assert check_microsoft_account(gateway, "demo.me@example.com") is None
    assert gateway.calls == [("microsoft365___getMyProfile", None)]


def test_another_persons_account_is_refused_with_a_new_consent_link():
    gateway = Gateway({"mail": "demo.other@example.com", "userPrincipalName": "demo.other@example.com"})
    mismatch = check_microsoft_account(gateway, "demo.me@example.com")
    assert isinstance(mismatch, Mismatch)
    assert mismatch.connected == "demo.other@example.com"
    assert "request_uri=x" in mismatch.consent
    assert gateway.calls[-1] == ("microsoft365___getMyProfile", FORCE_AUTHENTICATION)
    prompt = mismatch.system_prompt()
    assert "demo.other@example.com" in prompt and "demo.me@example.com" in prompt and "request_uri=x" in prompt


def test_not_connected_yet_or_no_email_is_left_to_the_usual_flow():
    assert check_microsoft_account(Gateway(status="error"), "demo.me@example.com") is None
    gateway = Gateway({"mail": "demo.other@example.com"})
    assert check_microsoft_account(gateway, None) is None
    assert gateway.calls == []


def test_microsoft365_tools_are_found_and_left_out():
    tools = [Tool("microsoft365___listMyEvents"), Tool("microsoft365teams___listMyChats"), Tool("github___list_issues"), Tool("current_datetime")]
    assert uses_microsoft365(tools)
    assert [t.tool_name for t in without_microsoft365(tools)] == ["github___list_issues", "current_datetime"]
    assert not uses_microsoft365(tools[2:])


def test_with_a_consent_portal_the_user_connects_again_there():
    gateway = Gateway({"mail": "demo.other@example.com", "userPrincipalName": "demo.other@example.com"})
    portal = "https://gw.consent-portal.bedrock-agentcore.ap-northeast-1.amazonaws.com"
    mismatch = check_microsoft_account(gateway, "demo.me@example.com", portal)
    # The kept token is still dropped, so the portal asks for consent again
    assert gateway.calls[-1] == ("microsoft365___getMyProfile", FORCE_AUTHENTICATION)
    prompt = mismatch.system_prompt()
    assert portal in prompt and "demo.me@example.com" in prompt
    # The gateway's own link only works from the portal
    assert "request_uri=x" not in prompt
