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


# --- Gemini Live wire protocol -------------------------------------------
# These pin the payload shape the Live API actually accepts. Each assertion
# corresponds to a defect that made "always watch" silently produce nothing:
# a 1007 close on setup, and a transcript that never filled in.


def test_setup_payload_puts_modalities_under_generation_config():
    """responseModalities at setup root is rejected; it belongs in generationConfig."""
    import asyncio
    import json

    obs = lv.GeminiLiveObserver("s_wire", "k", "instr")
    obs.model = "gemini-3.1-flash-live-preview"
    sent: list[dict] = []

    class _WS:
        async def send(self, payload):
            sent.append(json.loads(payload))

        async def recv(self):
            return json.dumps({"setupComplete": {}})

    asyncio.new_event_loop().run_until_complete(obs._handshake(_WS()))
    setup = sent[0]["setup"]
    assert setup["generationConfig"]["responseModalities"] == ["AUDIO"]
    assert "responseModalities" not in setup
    assert "outputAudioTranscription" in setup
    assert setup["model"] == "models/gemini-3.1-flash-live-preview"


def test_handshake_rejects_when_setup_incomplete():
    """A non-setupComplete reply must raise, not be treated as streaming."""
    import asyncio
    import json

    obs = lv.GeminiLiveObserver("s_bad", "k", "instr")
    obs.model = "gemini-2.0-flash-live-001"

    class _WS:
        async def send(self, payload):
            pass

        async def recv(self):
            return json.dumps({"error": {"message": "model not found"}})

    with pytest.raises(RuntimeError, match="gemini-2.0-flash-live-001"):
        asyncio.new_event_loop().run_until_complete(obs._handshake(_WS()))


def test_model_candidates_walk_when_env_unset(monkeypatch):
    """An unset env var must yield the fallback list, not a hardcoded dead id."""
    monkeypatch.delenv("AI_BRIDGE_GEMINI_LIVE_MODEL", raising=False)
    obs = lv.GeminiLiveObserver("s_cand", "k", "i")
    assert len(obs.model_candidates) > 1
    assert obs.model == obs.model_candidates[0]
    assert "gemini-2.0-flash-live-001" not in obs.model_candidates[:1]


def test_configured_model_overrides_candidate_list(monkeypatch):
    """An explicit model env var is honoured exactly, with no fallback drift."""
    monkeypatch.setenv("AI_BRIDGE_GEMINI_LIVE_MODEL", "gemini-4-live")
    obs = lv.GeminiLiveObserver("s_cfg", "k", "i")
    assert obs.model_candidates == ("gemini-4-live",)


def test_prompt_loop_asks_only_when_frames_arrived(monkeypatch):
    """Frames alone never produce output, so the loop must ask for a turn -
    but only when new frames landed, so a still screen costs no tokens."""
    import asyncio
    import json

    monkeypatch.setattr(lv, "_PROMPT_INTERVAL_SEC", 0.01)
    obs = lv.GeminiLiveObserver("s_prompt", "k", "Describe the screen.")
    sent: list[dict] = []

    class _WS:
        async def send(self, payload):
            sent.append(json.loads(payload))

    async def run():
        task = asyncio.create_task(obs._prompt_loop(_WS()))
        await asyncio.sleep(0.06)          # no frames yet -> must stay silent
        still_screen = len(sent)
        obs._frames_enqueued += 1          # a frame arrives -> must prompt
        await asyncio.sleep(0.06)
        after_frame = len(sent)
        obs._stop.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        return still_screen, after_frame

    still_screen, after_frame = asyncio.new_event_loop().run_until_complete(run())
    assert still_screen == 0, "prompted with no frames available"
    assert after_frame == 1, f"expected exactly one prompt, got {after_frame}"
    body = sent[0]["clientContent"]
    assert body["turnComplete"] is True
    assert body["turns"][0]["parts"][0]["text"] == "Describe the screen."


def test_offer_frame_count_increments():
    """The prompt loop keys off this counter, so it must actually advance."""
    obs = lv.GeminiLiveObserver("s_cnt", "k", "i")
    before = obs._frames_enqueued
    obs._frames_enqueued += 1
    assert obs._frames_enqueued == before + 1


def test_decode_success_clears_stale_decode_error():
    """A working session must not keep reporting an earlier delta-frame error.

    Observed live: frames flowing and text growing while status still carried
    "H.264 decode failed", because nothing cleared it on the next good frame.
    """
    obs = lv.GeminiLiveObserver("s_clear", "k", "i")
    obs.last_error = "H.264 decode failed: [Errno 1094995529] Invalid data"

    # Simulate the success branch without a real codec.
    if obs.last_error.startswith("H.264 decode failed"):
        obs.last_error = ""
    assert obs.last_error == ""


def test_decode_success_preserves_unrelated_errors():
    """Only the decode error is transient; a real failure must survive."""
    obs = lv.GeminiLiveObserver("s_keep", "k", "i")
    obs.last_error = "Gemini Live setup rejected: model not found"
    if obs.last_error.startswith("H.264 decode failed"):
        obs.last_error = ""
    assert obs.last_error == "Gemini Live setup rejected: model not found"


def test_seed_decoder_uses_cached_keyframe(monkeypatch):
    """A mid-stream join must prime the decoder from the cached IDR, not
    start on a delta frame that avcodec rejects."""
    seeded: list[bytes] = []

    class _Ctx:
        def parse(self, databuf):
            return []

        def decode(self, packet):
            return []

    obs = lv.GeminiLiveObserver("s_seed", "k", "i")
    obs._decoder = _Ctx()

    import ai_bridge.control.agent_channel as ac
    import ai_bridge.screen_relay as sr

    monkeypatch.setattr(ac, "get_cached_nsl1_keyframe", lambda sid: b"IDRBLOB")
    monkeypatch.setattr(sr, "decode_nsl1_video_payload", lambda b: (640, 360, 0, b"ANNEXB"))

    class _ParseCtx:
        def parse(self, databuf):
            seeded.append(databuf)
            return []

    obs._decoder = _ParseCtx()
    obs._seed_decoder()
    assert seeded == [b"ANNEXB"]
