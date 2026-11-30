"""Agents reach the gateway only as the verified user (#1882)."""

import asyncio

from strands.tools.mcp import MCPClient

from src import agent as agent_module
from src.gateway import FORCE_AUTHENTICATION, GATEWAY_SYSTEM_PROMPT, MICROSOFT365_SYSTEM_PROMPT, GatewayClient, service_system_prompts

URL = "https://gw.example/mcp"


class FakeGatewayClient:
    def __init__(self):
        self.closed = False

    def list_tools_sync(self):
        return ["github___get_me"]


def run(monkeypatch, **kwargs):
    seen = {"opened": []}
    client = FakeGatewayClient()

    def fake_open(url, token):
        seen["opened"].append((url, token))
        return client

    class FakeStrandsAgent:
        def __init__(self, system_prompt, messages, model, tools, callback_handler, hooks=None):
            seen["system_prompt"] = system_prompt
            seen["tools"] = list(tools)

        async def stream_async(self, prompt):
            yield {"event": {"contentBlockDelta": {"delta": {"text": "ok"}}}}

    monkeypatch.setattr(agent_module, "open_gateway", fake_open)
    monkeypatch.setattr(agent_module, "close_gateway", lambda c: setattr(c, "closed", True) if c else None)
    monkeypatch.setattr(agent_module, "StrandsAgent", FakeStrandsAgent)
    monkeypatch.setattr(agent_module, "BedrockModel", lambda **kw: None)
    manager = agent_module.AgentManager()
    monkeypatch.setattr(manager.tool_manager, "get_tools_with_options", lambda **kw: [])

    async def go():
        async for _ in manager.process_request_streaming(messages=[], system_prompt="Help.", prompt="hi", model_info={"modelId": "m", "region": "ap-northeast-1"}, **kwargs):
            pass

    asyncio.run(go())
    return seen, client


def test_the_gateway_tools_come_with_the_users_token_and_are_closed(monkeypatch):
    seen, client = run(monkeypatch, gateway_enabled=True, id_token="user-token", file_config={"gatewayUrl": URL})
    assert seen["opened"] == [(URL, "user-token")]
    assert seen["tools"] == ["github___get_me"]
    assert GATEWAY_SYSTEM_PROMPT in seen["system_prompt"]
    assert client.closed


def test_no_gateway_without_the_option_a_gateway_or_a_verified_token(monkeypatch):
    for kwargs in (
        {"gateway_enabled": False, "id_token": "t", "file_config": {"gatewayUrl": URL}},
        {"gateway_enabled": True, "id_token": None, "file_config": {"gatewayUrl": URL}},
        {"gateway_enabled": True, "id_token": "t", "file_config": {}},
    ):
        seen, _ = run(monkeypatch, **kwargs)
        assert seen["opened"] == []
        assert GATEWAY_SYSTEM_PROMPT not in seen["system_prompt"]


def error(text):
    return {"status": "error", "toolUseId": "t1", "content": [{"text": text}]}


STALE = error("McpException - MCP invocation failed: Authorization error when sending message")
CONSENT = error("MCP Elicitation required: ... https://bedrock-agentcore.ap-northeast-1.amazonaws.com/identities/oauth2/authorize?request_uri=x")


def call(monkeypatch, answers):
    metas = []

    async def fake_call(self, tool_use_id, name, arguments=None, read_timeout_seconds=None, meta=None, **kwargs):
        metas.append(meta)
        return answers[len(metas) - 1]

    monkeypatch.setattr(MCPClient, "call_tool_async", fake_call)
    client = GatewayClient.__new__(GatewayClient)
    result = asyncio.run(client.call_tool_async("t1", "github___get_me", {}))
    return result, metas


def test_a_refused_token_is_dropped_and_a_new_consent_link_comes_back(monkeypatch):
    result, metas = call(monkeypatch, [STALE, CONSENT])
    assert metas == [None, FORCE_AUTHENTICATION]
    assert result == CONSENT


def test_other_results_are_not_called_again(monkeypatch):
    ok = {"status": "success", "toolUseId": "t1", "content": [{"text": '{"login": "octocat"}'}]}
    for answer in (ok, CONSENT, error("Not Found")):
        result, metas = call(monkeypatch, [answer])
        assert metas == [None]
        assert result == answer


def test_forced_authentication_is_tried_only_once(monkeypatch):
    result, metas = call(monkeypatch, [STALE, STALE])
    assert metas == [None, FORCE_AUTHENTICATION]
    assert result == STALE


def test_microsoft365_tools_bring_their_instructions():
    # Drafts only, and a confirmation before invitations go out
    assert service_system_prompts(["microsoft365___createReplyDraft"]) == [MICROSOFT365_SYSTEM_PROMPT]
    assert service_system_prompts(["github___get_me"]) == []
    assert "never sent" in MICROSOFT365_SYSTEM_PROMPT and "approve each call with a button" in MICROSOFT365_SYSTEM_PROMPT
    # No claims about the calendar or mail without checking them
    assert "without checking" in MICROSOFT365_SYSTEM_PROMPT and "listColleagues" in MICROSOFT365_SYSTEM_PROMPT
    # The reply follows the event that was actually created
    assert "create the event first" in MICROSOFT365_SYSTEM_PROMPT
    # Whether the calendar can have Teams meetings at all
    assert "allowedOnlineMeetingProviders" in MICROSOFT365_SYSTEM_PROMPT


def test_with_a_consent_portal_the_agent_sends_users_there():
    from src.config import get_system_prompt

    portal = "https://gw.consent-portal.bedrock-agentcore.ap-northeast-1.amazonaws.com"
    prompt = get_system_prompt(gateway_enabled=True, consent_portal_url=portal)
    assert portal in prompt
    assert GATEWAY_SYSTEM_PROMPT not in prompt
    assert GATEWAY_SYSTEM_PROMPT in get_system_prompt(gateway_enabled=True)
