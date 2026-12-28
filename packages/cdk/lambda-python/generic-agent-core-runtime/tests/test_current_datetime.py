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
    assert "1/16 Fri" in text
    assert "2026: 1/19 Mon" in text
    assert "3/8 Sun" in text  # the end of the eighth week
    assert "This week: 2026-01-12 (Monday) to 2026-01-18 (Sunday)" in text
    assert "Next week: 2026-01-19 (Monday) to 2026-01-25 (Sunday)" in text


def test_on_a_sunday_next_week_starts_the_next_day():
    # 2026-11-29 is a Sunday: next week is Monday 11/30 to Sunday 12/6
    now = lambda: datetime(2026, 11, 29, 15, 0, tzinfo=TOKYO)  # noqa: E731
    text = current_datetime_tool(TOKYO, now=now)()
    assert "Next week: 2026-11-30 (Monday) to 2026-12-06 (Sunday)" in text


def test_the_weekdays_are_right_across_the_new_year():
    # An agent once gave 2027 dates the weekdays of 2026
    now = lambda: datetime(2026, 12, 28, 12, 0, tzinfo=TOKYO)  # noqa: E731
    text = current_datetime_tool(TOKYO, now=now)()
    assert "2027: 1/11 Mon, 1/12 Tue, 1/13 Wed, 1/14 Thu, 1/15 Fri" in text
    assert "1/20 Wed" in text


def test_an_unknown_or_missing_time_zone_is_utc():
    assert resolve_time_zone(None).key == "UTC"
    assert resolve_time_zone("Not/AZone").key == "UTC"
    assert resolve_time_zone("Asia/Tokyo").key == "Asia/Tokyo"


def test_every_agent_has_the_tool_and_is_told_to_use_it():
    tools = ToolManager().get_tools_with_options(mcp_servers=[], time_zone="Asia/Tokyo")
    assert "get_current_datetime" in [t.tool_name for t in tools]
    assert "get_current_datetime" in get_system_prompt("Help.")
