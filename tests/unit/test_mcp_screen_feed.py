"""MCP view-only relay subscriber tests."""
from __future__ import annotations

import asyncio
import fractions
import io
import json
import queue
import threading
import time

import pytest
from PIL import Image

from ai_bridge import mcp_screen_feed, screen_relay, server
from ai_bridge.policy import Policy, decide


def _encoded_frames(width=64, height=48):
    av = pytest.importorskip("av")
    encoder = av.CodecContext.create("libx264", "w")
    encoder.width = width
    encoder.height = height
    encoder.pix_fmt = "yuv420p"
    encoder.time_base = fractions.Fraction(1, 30)
    encoder.options = {"preset": "ultrafast", "tune": "zerolatency"}
    encoder.open()
    packets = []
    for i, color in enumerate(("red", "blue", "green")):
        frame = av.VideoFrame.from_image(Image.new("RGB", (width, height), color))
        frame.pts = i
        packets.extend(encoder.encode(frame))
    assert len(packets) == 3
    return [
        screen_relay.encode_nsl1_video_frame(
            bytes(packet), width=width, height=height, timestamp_us=i * 33333, is_keyframe=packet.is_keyframe, seq=i + 1
        )
        for i, packet in enumerate(packets)
    ]


def test_real_h264_latest_frame_and_stale_rejection(monkeypatch):
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    packets = _encoded_frames()
    feed._accept_video(packets[0])
    with pytest.raises(RuntimeError, match="No decoded"):
        feed.latest()  # A cached keyframe alone does not establish freshness.
    feed._accept_video(packets[1])
    image, _, metadata = feed.latest()
    assert Image.open(io.BytesIO(image)).size == (64, 48)
    assert metadata["source_width"] == metadata["width"] == 64
    monkeypatch.setattr(mcp_screen_feed.time, "monotonic", lambda: feed._captured_at + 6)
    with pytest.raises(RuntimeError, match="stale"):
        feed.latest()


def test_large_frames_are_scaled_with_source_geometry():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    for packet in _encoded_frames(1920, 1080)[:2]:
        feed._accept_video(packet)
    image, _, metadata = feed.latest()
    assert Image.open(io.BytesIO(image)).size == (1280, 720)
    assert (metadata["source_width"], metadata["source_height"]) == (1920, 1080)


def test_snapshots_use_newest_frame_without_sampling_delay():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    packets = _encoded_frames()
    feed._accept_video(packets[0])
    feed._accept_video(packets[1])
    first, _, _ = feed.latest()
    assert feed.latest()[0] is first
    feed._accept_video(packets[2])
    newest, _, _ = feed.latest()
    assert newest != first
    assert feed.latest()[0] is newest


def test_bursts_keep_recent_distinct_frames_and_support_roi():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    now = time.monotonic()
    fingerprints = {"red": 1, "blue": 2, "green": 3}
    samples = [
        mcp_screen_feed.ScreenFrame(
            image=Image.new("RGB", (320, 240), color=color),
            captured_at=now + index * 0.05,
            metadata={"source_width": 320, "source_height": 240, "transport_frame_bytes": 100},
            fingerprint=fingerprints[color],
        )
        for index, color in enumerate(("red", "blue", "blue", "green", "green"))
    ]
    feed._history.extend(samples)
    frames = feed.burst(
        count=4,
        interval_ms=50,
        unique_only=True,
        max_dimension=160,
        roi=(80, 60, 160, 120),
    )
    assert len(frames) == 3
    assert [frame["captured_at"] for frame in frames] == pytest.approx([now, now + 0.05, now + 0.15])
    assert Image.open(io.BytesIO(__import__("base64").b64decode(frames[0]["base64_data"]))).size == (160, 120)
    assert (frames[0]["crop_x"], frames[0]["crop_y"]) == (80, 60)
    assert (frames[0]["crop_source_width"], frames[0]["crop_source_height"]) == (160, 120)


def test_burst_before_action_prefers_recent_history():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    now = time.monotonic()
    for index, color in enumerate(("red", "green", "blue")):
        feed._history.append(mcp_screen_feed.ScreenFrame(
            image=Image.new("RGB", (64, 48), color=color),
            captured_at=now + index,
            metadata={"source_width": 64, "source_height": 48, "transport_frame_bytes": 100},
            fingerprint=index + 1,
        ))
    frames = feed.burst(count=2, interval_ms=25, before=now + 2.5)
    assert [frame["captured_at"] for frame in frames] == pytest.approx([now + 1, now + 2])


def test_post_action_frame_wait_and_coordinate_mapping():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    packets = _encoded_frames(1920, 1080)
    feed._accept_video(packets[0])
    feed._accept_video(packets[1])
    with pytest.raises(RuntimeError, match="Read a live frame"):
        feed.source_coordinates(640, 360)
    feed.latest()
    assert feed.source_coordinates(640, 360) == (960, 540)
    after = time.monotonic()
    with pytest.raises(RuntimeError, match="after the action"):
        feed.latest(after=after)
    producer = threading.Thread(target=lambda: (time.sleep(0.02), feed._accept_video(packets[2])))
    producer.start()
    try:
        feed.wait_after(after)
        assert feed.latest(after=after)[0]
    finally:
        producer.join()
    with pytest.raises(RuntimeError, match="Timed out"):
        feed.wait_after(time.monotonic(), timeout=0.02)


def test_live_interaction_maps_coordinates_and_uses_feed(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_BRIDGE_DESKTOP_ENABLED", "1")
    monkeypatch.setenv("AI_BRIDGE_ALLOW_TIER3", "1")
    monkeypatch.setenv("AI_BRIDGE_MCP_AUDIT_FILE", str(tmp_path / "audit.jsonl"))
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1", "device_1")
    for packet in _encoded_frames(1920, 1080)[:2]:
        feed._accept_video(packet)
    feed.latest()
    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", feed)
    monkeypatch.setattr(server, "_SCREEN_FEED_STDIO_ENABLED", True)
    monkeypatch.setattr(server, "_resolve_target_device", lambda device: device)
    moves = []
    monkeypatch.setattr(server, "mouse_move", lambda **kw: moves.append(kw) or {"ok": True})

    def wait_after(after):
        assert moves
        feed._captured_at = after + 0.001

    monkeypatch.setattr(feed, "wait_after", wait_after)
    monkeypatch.setattr(server, "capture_desktop_frame", lambda **kw: pytest.fail("Must use relay, not capture"))
    result = server.interact_and_view_screen("move", x=640, y=360, live_feed=True, settle_ms=0, frame_count=1)
    assert moves == [{"x": 960, "y": 540, "device": "device_1"}]
    assert result[0].type == "image"
    assert json.loads(result[-1].text)["action_result"]["ok"] is True
    with pytest.raises(ValueError, match="does not match"):
        server.interact_and_view_screen("move", x=10, y=10, device="wrong_device", live_feed=True, settle_ms=0)
    assert len(moves) == 1


def test_live_interaction_denied_before_input(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_BRIDGE_MCP_AUDIT_FILE", str(tmp_path / "audit.jsonl"))
    monkeypatch.setenv("AI_BRIDGE_DESKTOP_ENABLED", "1")
    monkeypatch.setenv("AI_BRIDGE_ALLOW_TIER3", "0")
    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", object())
    monkeypatch.setattr(server, "_SCREEN_FEED_STDIO_ENABLED", True)
    monkeypatch.setattr(server, "mouse_move", lambda **kw: pytest.fail("Input must not run"))
    with pytest.raises(PermissionError, match="APPROVAL_REQUIRED"):
        server.interact_and_view_screen("move", x=10, y=10, live_feed=True, settle_ms=0)


def test_live_interaction_returns_pre_and_post_frame_burst(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_BRIDGE_DESKTOP_ENABLED", "1")
    monkeypatch.setenv("AI_BRIDGE_ALLOW_TIER3", "1")
    monkeypatch.setenv("AI_BRIDGE_MCP_AUDIT_FILE", str(tmp_path / "audit.jsonl"))
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1", "device_1")
    feed.latest = lambda **kwargs: (b"image", 0.0, {"width": 64, "height": 48, "source_width": 64, "source_height": 48})
    feed.source_coordinates = lambda x, y: (x, y)
    feed.wait_after = lambda after: None
    calls = []

    def burst(**kwargs):
        calls.append(kwargs)
        kind = "pre" if kwargs.get("before") is not None else "post"
        return [{
            "base64_data": __import__("base64").b64encode(kind.encode()).decode(),
            "mime_type": "image/jpeg",
            "captured_at": kwargs.get("before") or kwargs.get("after") or 0.0,
            "decoded_age_ms": 1,
            "width": 32,
            "height": 24,
            "source_width": 64,
            "source_height": 48,
        }]

    feed.burst = burst
    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", feed)
    monkeypatch.setattr(server, "_SCREEN_FEED_STDIO_ENABLED", True)
    monkeypatch.setattr(server, "_resolve_target_device", lambda device: device)
    monkeypatch.setattr(server, "mouse_move", lambda **kw: {"ok": True})

    result = server.interact_and_view_screen(
        "move",
        x=1,
        y=2,
        live_feed=True,
        settle_ms=0,
        frame_count=4,
        roi_x=0,
        roi_y=0,
        roi_width=32,
        roi_height=24,
    )
    assert len([item for item in result if item.type == "image"]) == 2
    assert calls[0]["before"] is not None
    assert calls[1]["after"] is not None
    assert calls[0]["roi"] == calls[1]["roi"] == (0, 0, 32, 24)
    assert json.loads(result[-1].text)["action_result"]["action_executed"] == "move"


def test_sequence_gap_discards_image_until_new_frame():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    packets = _encoded_frames()
    feed._accept_video(packets[0])
    feed._accept_video(packets[1])
    assert feed.latest()[0]
    feed._accept_video(screen_relay.encode_nsl1_video_frame(b"\x00", width=64, height=48, timestamp_us=3, is_keyframe=False, seq=9))
    # A missing frame can invalidate the decoder and previously decoded image.
    with pytest.raises(RuntimeError):
        feed.latest()


def test_policy_requires_desktop_and_sensitive_opt_in():
    for tool in ("attach_mcp_screen_feed", "get_mcp_screen_frame", "get_mcp_screen_frames"):
        assert not decide(Policy(), tool).allowed
        assert not decide(Policy(desktop_enabled=True), tool).allowed
        assert decide(Policy(desktop_enabled=True, allow_tier3=True), tool).allowed
    assert decide(Policy(), "detach_mcp_screen_feed").allowed


def test_tools_validate_session_and_do_not_log_image(monkeypatch):
    monkeypatch.setenv("AI_BRIDGE_DESKTOP_ENABLED", "1")
    monkeypatch.setenv("AI_BRIDGE_ALLOW_TIER3", "1")
    monkeypatch.setattr(server, "_SCREEN_FEED_STDIO_ENABLED", True)
    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", None)
    monkeypatch.setattr(server, "_admin_token", lambda: "secret")
    monkeypatch.setattr(server, "_control_api_request", lambda *a, **k: {"mode": "ai_assisted", "transport": "screen_relay"})
    with pytest.raises(ValueError, match="view-only"):
        server.attach_mcp_screen_feed("session_1")

    class FakeFeed:
        def latest(self):
            return b"private-image", 0.1, {"width": 64, "source_width": 64}

        def stop(self):
            pass

    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", FakeFeed())
    image = server.get_mcp_screen_frame()
    assert image[0].type == "image"
    assert json.loads(image[1].text)["decoded_age_ms"] == 100
    assert image[0].data not in server._summarize_result(image)

    class BurstFeed(FakeFeed):
        def burst(self, **kwargs):
            return [{
                "base64_data": __import__("base64").b64encode(b"private-frame").decode(),
                "mime_type": "image/jpeg",
                "captured_at": 1.0,
                "decoded_age_ms": 10,
                "width": 64,
                "height": 48,
                "source_width": 64,
                "source_height": 48,
            }]

    monkeypatch.setattr(server, "_MCP_SCREEN_FEED", BurstFeed())
    frames = server.get_mcp_screen_frames(count=4, roi_x=1, roi_y=2, roi_width=3, roi_height=4)
    assert len([item for item in frames if item.type == "image"]) == 1
    assert frames[0].data not in server._summarize_result(frames)
    assert server.detach_mcp_screen_feed()["status"] == "detached"


def test_stopped_feed_is_not_readable():
    feed = mcp_screen_feed.ScreenFeed("http://localhost:8000", "secret", "session_1")
    feed._image = b"old"
    feed._captured_at = time.monotonic()
    feed._stop.set()
    with pytest.raises(RuntimeError, match="stopped"):
        feed.latest()


@pytest.mark.parametrize(
    ("end_event", "error"),
    [
        ({"type": "session_terminated"}, "stopped"),
        ({"type": "session_updated", "session": {"mode": "ai_assisted", "transport": "screen_relay"}}, "disconnected"),
    ],
)
def test_websocket_delivery_and_session_termination(end_event, error):
    from websockets.legacy.server import serve

    packets = _encoded_frames()
    ready = queue.Queue()
    terminate = threading.Event()
    received = []

    async def handler(ws, path):
        received.append((path, ws.request_headers["X-Admin-Token"]))
        await ws.send(json.dumps({"type": "session_snapshot", "session": {"mode": "view_only", "transport": "screen_relay", "status": "streaming"}}))
        for packet in packets:
            await ws.send(packet)
        received.append(screen_relay.decode_nsl1_frame(await ws.recv()).msg_type)
        await asyncio.to_thread(terminate.wait, 5)
        await ws.send(json.dumps(end_event))

    async def run_server():
        async with serve(handler, "127.0.0.1", 0) as listener:
            ready.put(listener.sockets[0].getsockname()[1])
            await asyncio.to_thread(terminate.wait, 5)
            await asyncio.sleep(0.2)

    thread = threading.Thread(target=lambda: asyncio.run(run_server()), daemon=True)
    thread.start()
    port = ready.get(timeout=5)
    feed = mcp_screen_feed.ScreenFeed(f"http://127.0.0.1:{port}", "test-token", "session_1")
    feed.start()
    try:
        deadline = time.monotonic() + 5
        while True:
            try:
                image, _, _ = feed.latest()
                break
            except RuntimeError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.02)
        assert Image.open(io.BytesIO(image)).size == (64, 48)
        assert received == [("/api/v1/ws/sessions/session_1", "test-token"), screen_relay.NSL1_MSG_ACK]
        terminate.set()
        feed._thread.join(timeout=3)
        with pytest.raises(RuntimeError, match=error):
            feed.latest()
    finally:
        terminate.set()
        feed.stop()
        thread.join(timeout=3)
