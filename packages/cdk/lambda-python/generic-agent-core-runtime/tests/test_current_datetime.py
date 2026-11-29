"""Agents learn today's date and weekday from a tool, in the user's time zone."""

from datetime import datetime
from zoneinfo import ZoneInfo

from src.config import get_system_prompt
from src.tools import ToolManager, current_datetime_tool, resolve_time_zone

TOKYO = ZoneInfo("Asia/Tokyo")


def test_tells_the_weekday_and_lists_the_coming_days():
    # 2026-01-15 is a Thursday; 23:30 UTC on the 14th is already the 15th in Tokyo
    now = lambda: datetime(2026, 1, 14, 23, 30, tzinfo=ZoneInfo("UTC"))  # noqa: E731
    text = current_datetime_tool(TOKYO, now=now)()
    assert text.startswith("Now: 2026-01-15 (Thursday) 08:30 Asia/Tokyo (UTC+09:00)")
    assert "- 2026-01-16 Friday" in text
    assert "- 2026-01-19 Monday" in text
    assert "- 2026-01-29 Thursday" in text  # two weeks ahead


def test_an_unknown_or_missing_time_zone_is_utc():
    assert resolve_time_zone(None).key == "UTC"
    assert resolve_time_zone("Not/AZone").key == "UTC"
    assert resolve_time_zone("Asia/Tokyo").key == "Asia/Tokyo"


def test_every_agent_has_the_tool_and_is_told_to_use_it():
    tools = ToolManager().get_tools_with_options(mcp_servers=[], time_zone="Asia/Tokyo")
    assert "get_current_datetime" in [t.tool_name for t in tools]
    assert "get_current_datetime" in get_system_prompt("Help.")
