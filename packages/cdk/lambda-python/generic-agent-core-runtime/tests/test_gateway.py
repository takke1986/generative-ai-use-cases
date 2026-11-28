"""Agents reach the gateway only as the verified user (#1882)."""

import asyncio

from src import agent as agent_module
from src.gateway import GATEWAY_SYSTEM_PROMPT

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
