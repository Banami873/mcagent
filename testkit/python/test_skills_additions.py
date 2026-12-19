"""testkit 补充单测：follow 轮询（注入 sleep/monotonic）、flee、interact 白名单。

运行（不要求改插件仓库 tests）：
  PYTHONPATH=<plugin> .venv/Scripts/python.exe -m pytest -q -p no:cacheprovider \
    --basetemp=E:/tmp/mcagent-pytest-testkit-<ts> testkit/python/test_skills_additions.py
"""
from __future__ import annotations

import asyncio
import os
import pathlib
import sys
from types import SimpleNamespace

import pytest

PLUGIN = os.environ.get("MCAGENT_PLUGIN_DIR", "E:/mcagent/astrbot-plugin")
if PLUGIN not in sys.path:
    sys.path.insert(0, PLUGIN)

from mcagent.player_client import PlayerClientError  # noqa: E402
from mcagent.skills import CharacterSkills  # noqa: E402
from mcagent.state import StateStore  # noqa: E402
from mcagent.tasks import TaskManager  # noqa: E402


def make_cfg(**pc):
    base = dict(
        max_move_distance=256.0,
        nav_timeout_seconds=65.0,
        timeout_seconds=5.0,
        follow_interval_seconds=2.0,
        follow_distance=3.0,
        follow_timeout_seconds=120.0,
        interact_targets=(),
    )
    base.update(pc)
    return SimpleNamespace(player_client=SimpleNamespace(**base), limits=SimpleNamespace(chat_max_length=256))


def connected(motion=None, **extra):
    data = {
        "state": "connected",
        "connected": True,
        "self": {"x": 0.0, "y": 111.0, "z": 5.0, "health": 20, "food": 20},
        "players": ["TestFollower"],
        "motion": motion,
    }
    data.update(extra)
    return data


class FakeClient:
    def __init__(self, statuses=None, flee_result=None, flee_exc=None):
        self._statuses = list(statuses or [connected()])
        self.calls = []
        self.flee_result = flee_result if flee_result is not None else {"fled": False, "reason": "no_threat"}
        self.flee_exc = flee_exc

    async def status(self):
        current = self._statuses[0] if len(self._statuses) == 1 else self._statuses.pop(0)
        if isinstance(current, Exception):
            raise current
        return current

    async def follow(self, player, *, range_radius=2, timeout_ms=60000, request_id=None):
        self.calls.append(("follow", player, range_radius, timeout_ms, request_id))
        return {"following": True, "player": player}

    async def flee(self, *, timeout_ms=5000, request_id=None):
        self.calls.append(("flee", timeout_ms, request_id))
        if self.flee_exc is not None:
            raise self.flee_exc
        return self.flee_result

    async def stop(self, request_id=None):
        self.calls.append(("stop", request_id))
        return {"stopped": True}

    async def interact(self, x, y, z):
        self.calls.append(("interact", x, y, z))
        return {"interacted": {"name": "lever", "x": x, "y": y, "z": z}}


class FakeAudit:
    def __init__(self):
        self.records = []

    def write(self, record):
        self.records.append(record)


def make_skills(tmp_path, client, cfg=None, *, db_name="s.sqlite3", total=10.0, interval=2.0, audit=None):
    st = StateStore(tmp_path / db_name)
    mgr = TaskManager(st)
    clock = {"t": 0.0}

    async def fake_sleep(seconds):
        clock["t"] += float(seconds)

    def fake_monotonic():
        return clock["t"]

    skills = CharacterSkills(
        client, mgr, config=cfg or make_cfg(), audit=audit,
        sleep=fake_sleep, monotonic=fake_monotonic,
    )
    return skills, mgr, st, clock


def run(coro):
    return asyncio.run(coro)


def test_follow_completes_after_two_consecutive_close_readings(tmp_path):
    statuses = [
        connected(),
        connected(motion={"type": "follow", "distance": 2.0}),
        connected(motion={"type": "follow", "distance": 1.0}),
    ]
    client = FakeClient(statuses)
    audit = FakeAudit()
    skills, mgr, st, clock = make_skills(tmp_path, client, audit=audit, total=10.0)
    try:
        out = run(skills.follow("TestFollower", task_id="tk-f1", timeout_seconds=10.0))
        assert "已跟上" in out
        assert mgr.get("tk-f1")["status"] == "completed"
        assert clock["t"] == 4.0, "两次轮询各 2 秒后完成"
        assert ("stop", "tk-f1") in client.calls
        assert audit.records[-1]["kind"] == "character.follow.completed"
    finally:
        st.close()


def test_follow_streak_resets_when_distance_grows(tmp_path):
    statuses = [
        connected(),
        connected(motion={"type": "follow", "distance": 1.0}),
        connected(motion={"type": "follow", "distance": 8.0}),
        connected(motion={"type": "follow", "distance": 1.0}),
        connected(motion={"type": "follow", "distance": 1.0}),
    ]
    client = FakeClient(statuses)
    skills, mgr, st, clock = make_skills(tmp_path, client, total=20.0)
    try:
        out = run(skills.follow("TestFollower", task_id="tk-f2", timeout_seconds=20.0))
        assert "已跟上" in out
        assert clock["t"] == 8.0, "第 2 次远离应清空连续计数"
        assert mgr.get("tk-f2")["status"] == "completed"
    finally:
        st.close()


def test_follow_timeout_fails_and_stops(tmp_path):
    client = FakeClient([connected()] + [connected(motion={"type": "follow", "distance": 9.0}) for _ in range(5)])
    skills, mgr, st, clock = make_skills(tmp_path, client, total=4.0)
    try:
        out = run(skills.follow("TestFollower", task_id="tk-f3", timeout_seconds=4.0))
        assert "跟随超时" in out
        assert mgr.get("tk-f3")["status"] == "failed"
        assert any(c[0] == "stop" for c in client.calls)
        assert clock["t"] >= 4.0
    finally:
        st.close()


def test_follow_disconnect_and_target_left_fail(tmp_path):
    offline = FakeClient([connected(), {"state": "disconnected", "connected": False, "players": []}])
    s1, m1, st1, _ = make_skills(tmp_path, offline, db_name="s1.sqlite3", total=10.0)
    try:
        assert "断线" in run(s1.follow("TestFollower", task_id="tk-f4", timeout_seconds=10.0))
        assert m1.get("tk-f4")["status"] == "failed"
    finally:
        st1.close()

    left = FakeClient([
        connected(),
        connected(motion=None, last_follow={"reason": "player_left"}),
    ])
    s2, m2, st2, _ = make_skills(tmp_path, left, db_name="s2.sqlite3", total=10.0)
    try:
        out = run(s2.follow("TestFollower", task_id="tk-f5", timeout_seconds=10.0))
        assert "中断" in out and "player_left" in out
        assert m2.get("tk-f5")["status"] == "failed"
    finally:
        st2.close()


def test_flee_reports_threat_no_threat_and_error(tmp_path):
    client = FakeClient(flee_result={"fled": True, "threat": {"x": -1, "y": 111, "z": 5}, "result": "arrived"})
    audit = FakeAudit()
    skills, _, st, _ = make_skills(tmp_path, client, audit=audit)
    try:
        assert "已避开危险" in run(skills.flee())
        assert audit.records[-1]["kind"] == "character.flee"
        assert client.calls[-1][0] == "flee"
    finally:
        st.close()

    client2 = FakeClient()
    skills2, _, st2, _ = make_skills(tmp_path, client2)
    try:
        assert "附近没有检测到" in run(skills2.flee())
    finally:
        st2.close()

    client3 = FakeClient(flee_exc=PlayerClientError("not_connected"))
    skills3, _, st3, _ = make_skills(tmp_path, client3)
    try:
        assert "避险失败" in run(skills3.flee())
    finally:
        st3.close()


def test_interact_whitelist_denies_empty_neighbor_and_allows_exact(tmp_path):
    client = FakeClient()
    audit = FakeAudit()
    skills, _, st, _ = make_skills(
        tmp_path, client, cfg=make_cfg(interact_targets=("0,111,5",)), audit=audit
    )
    try:
        assert "不在授权交互白名单" in run(skills.interact(0, 112, 5))
        assert client.calls == []
        assert "已操作 lever" in run(skills.interact(0.2, 111, 5))
        assert client.calls[-1] == ("interact", 0, 111, 5)
        assert "不在授权交互白名单" in run(skills.interact(1, 111, 5))
        assert len([c for c in client.calls if c[0] == "interact"]) == 1
        assert audit.records[-1]["kind"] == "character.interact.denied"
    finally:
        st.close()
