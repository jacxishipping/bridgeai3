"""Always-watch regression tests for live_vision cross-worker frame feeding.

The bug these lock down: the control plane runs several Gunicorn workers and
an observer only saw frames when it happened to share a worker with the
device screen-relay WebSocket. These tests assert the feed path and the
cross-worker bookkeeping behave, without touching a real Gemini endpoint.
"""
from __future__ import annotations

import asyncio
import base64
import json
import sys
import types

import pytest

from ai_bridge import screen_relay as sr
from ai_bridge.control import live_vision as lv


def _install_fake_redis(monkeypatch, client_factory) -> None:
    """Inject a minimal ``redis.asyncio`` so the feed can be driven offline.

    ``redis`` is a base dependency in production, but the unit environment
    does not necessarily have it installed; the feed tests only need the
    async surface the loop actually calls.
    """
    asyncio_mod = types.ModuleType("redis.asyncio")
    asyncio_mod.from_url = client_factory  # type: ignore[attr-defined]
    redis_mod = types.ModuleType("redis")
    redis_mod.asyncio = asyncio_mod  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "redis", redis_mod)
    monkeypatch.setitem(sys.modules, "redis.asyncio", asyncio_mod)


def _video_envelope(annexb: bytes, origin: str = "other-worker") -> str:
    raw = sr.encode_nsl1_video_frame(
        annexb, width=1366, height=768, timestamp_us=1000, is_keyframe=True, seq=3
    )
    return json.dumps({"b64": base64.b64encode(raw).decode("ascii"), "origin": origin})


class _FakeObserver:
    status = "streaming"

    def __init__(self) -> None:
        self.frames: list[bytes] = []

    def publish_h264(self, payload: bytes) -> None:
        self.frames.append(payload)

    def stop(self) -> None:
        self.status = "stopped"

    def snapshot(self) -> dict:
        return {"session_id": "s1", "status": self.status}


def _run_feed_once(monkeypatch, envelope: str, observer, session_id: str = "s1") -> None:
    """Drive one iteration of the feed loop body without real Redis."""
    lv._SESSIONS[session_id] = observer

    class _FakePubSub:
        def __init__(self) -> None:
            self._sent = False

        async def psubscribe(self, _pattern):  # noqa: D401
            return None

        async def subscribe(self, _channel):
            return None

        async def close(self):
            return None

        async def get_message(self, ignore_subscribe_messages=True, timeout=1.0):
            if self._sent:
                # Stop the loop from inside the consumer so it exits instead
                # of reconnecting forever through the fake client.
                lv._feed_stop.set()
                return None
            self._sent = True
            return {
                "type": "pmessage",
                "channel": lv._NSL1_CHANNEL_PREFIX + session_id,
                "data": envelope,
            }

    class _FakeClient:
        def __init__(self) -> None:
            self.pubsub_returned = _FakePubSub()

        def pubsub(self):
            return self.pubsub_returned

        async def ping(self):
            return True

        async def close(self):
            return None

    class _FakeRedis:
        @staticmethod
        def from_url(*_a, **_kw):
            return _FakeClient()

    _install_fake_redis(monkeypatch, _FakeRedis.from_url)
    monkeypatch.setattr(lv, "_redis_url", lambda: "redis://fake")
    lv._feed_stop.clear()
    try:
        asyncio.run(lv._feed_loop())
    finally:
        lv._SESSIONS.pop(session_id, None)
        lv._feed_stop.clear()


def test_feed_delivers_frames_published_by_peer_worker(monkeypatch):
    """An observer on worker B must see frames the device sent to worker A.

    This is the actual "always watch" bug: before the feed existed, an
    observer only saw frames from a co-located device WebSocket.
    """
    observer = _FakeObserver()
    annexb = bytes([0, 0, 0, 1, 0x65, 0x88])

    _run_feed_once(monkeypatch, _video_envelope(annexb), observer)

    assert len(observer.frames) == 1
    _w, _h, _ts, annexb_body = sr.decode_nsl1_video_payload(observer.frames[0])
    assert annexb_body == annexb


def test_feed_skips_own_worker_frames(monkeypatch):
    """Frames this worker published are already fed in-process; no double decode."""
    observer = _FakeObserver()
    annexb = bytes([0, 0, 0, 1, 0x65, 0x99])

    _run_feed_once(monkeypatch, _video_envelope(annexb, origin=lv._WORKER_ID), observer)

    assert observer.frames == []


def test_feed_ignores_non_video_frames(monkeypatch):
    observer = _FakeObserver()
    raw = sr.encode_nsl1_frame(0x99, b"cursor-bytes")  # non-video msg type
    envelope = json.dumps({"b64": base64.b64encode(raw).decode("ascii")})

    _run_feed_once(monkeypatch, envelope, observer)

    assert observer.frames == []


def test_feed_skips_session_without_observer(monkeypatch):
    """Frames for a session this worker does not observe must not raise."""
    observer = _FakeObserver()
    annexb = bytes([0, 0, 0, 1, 0x65])
    _run_feed_once(monkeypatch, _video_envelope(annexb), observer, session_id="other")


def test_stop_command_stops_local_observer():
    observer = _FakeObserver()
    lv._SESSIONS["s_cmd"] = observer
    try:
        lv._handle_command(json.dumps({"action": "stop", "session_id": "s_cmd"}))
        assert observer.status == "stopped"
    finally:
        lv._SESSIONS.pop("s_cmd", None)


def test_stop_command_ignores_unknown_session():
    lv._handle_command(json.dumps({"action": "stop", "session_id": "nope"}))
    lv._handle_command("not-json")


def test_status_falls_back_to_not_running_without_redis(monkeypatch):
    monkeypatch.setattr(lv, "_get_sync_redis", lambda: None)
    assert lv.status("absent")["status"] == "not_running"


def test_status_reads_peer_snapshot(monkeypatch):
    """A worker that does not host the observer must report the owner's state."""

    class _Client:
        def get(self, key):
            return json.dumps({"session_id": "s_peer", "status": "streaming", "worker": "other"})

    monkeypatch.setattr(lv, "_get_sync_redis", lambda: _Client())
    snap = lv.status("s_peer")
    assert snap["status"] == "streaming"
    assert "worker" not in snap  # local-only detail must not leak into the API view


def test_status_does_not_mirror_remote_snapshot(monkeypatch):
    """Reading a peer's snapshot must not make this worker claim ownership."""
    written: list[str] = []

    class _Client:
        def get(self, key):
            return json.dumps({"session_id": "s_peer", "status": "streaming"})

        def setex(self, key, ttl, value):
            written.append(key)

    monkeypatch.setattr(lv, "_get_sync_redis", lambda: _Client())
    lv.status("s_peer")
    assert written == []


def test_start_requires_optional_deps(monkeypatch):
    """start() must fail loudly, not silently degrade, when av/PIL are absent."""
    import builtins

    real_import = builtins.__import__

    def _fake_import(name, *a, **kw):
        if name == "av":
            raise ImportError("no av")
        return real_import(name, *a, **kw)

    monkeypatch.setattr(builtins, "__import__", _fake_import)
    with pytest.raises(RuntimeError, match="live-vision"):
        lv.start("s_dep", "key", "instruction")
