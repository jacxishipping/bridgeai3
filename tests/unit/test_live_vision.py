"""Unit and API tests for managed Gemini Live screen analysis (`live_vision.py`)."""
from __future__ import annotations

import fractions
import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from ai_bridge import screen_relay
from ai_bridge.control import live_vision
from ai_bridge.control.app import create_app
from ai_bridge.policy import TOOL_TIERS, RiskTier


def test_live_vision_policy_tiers_and_h264_frame_sampling(monkeypatch):
    assert TOOL_TIERS["start_live_screen_analysis"] == RiskTier.SENSITIVE
    assert TOOL_TIERS["stop_live_screen_analysis"] == RiskTier.SENSITIVE
    assert TOOL_TIERS["get_live_screen_analysis"] == RiskTier.READ_ONLY

    av = pytest.importorskip("av")
    # Encode one real H.264 Annex-B keyframe and verify GeminiLiveObserver decodes & samples JPEG
    img = Image.new("RGB", (320, 240), color=(24, 120, 200))
    ctx = av.CodecContext.create("libx264", "w")
    ctx.width = 320
    ctx.height = 240
    ctx.pix_fmt = "yuv420p"
    ctx.time_base = fractions.Fraction(1, 30)
    ctx.options = {"preset": "ultrafast", "tune": "zerolatency", "profile": "baseline", "repeat-headers": "1"}
    ctx.open()
    vf = av.VideoFrame.from_image(img).reformat(width=320, height=240, format="yuv420p")
    vf.pts = 0
    packets = list(ctx.encode(vf)) + list(ctx.encode(None))
    annexb = b"".join(bytes(p) for p in packets)

    nsl1_pkt = screen_relay.encode_nsl1_video_frame(
        annexb,
        width=320,
        height=240,
        timestamp_us=1000,
        is_keyframe=True,
        seq=1,
    )
    frame = screen_relay.decode_nsl1_frame(nsl1_pkt)

    obs = live_vision.GeminiLiveObserver("sess-lv-1", "fake-gemini-key", "Inspect screen")
    assert obs.model == "gemini-3.1-flash-live-preview"

    import asyncio

    loop = asyncio.new_event_loop()
    try:
        obs._loop = loop
        obs._queue = asyncio.Queue(maxsize=1)
        obs.publish_h264(frame.payload)
        loop.run_until_complete(asyncio.sleep(0.01))
        assert not obs._queue.empty()
        jpeg_bytes = obs._queue.get_nowait()
        decoded_img = Image.open(io.BytesIO(jpeg_bytes))
        assert decoded_img.size == (320, 240)
    finally:
        loop.close()


def test_live_vision_v1_endpoints_and_validation(tmp_path, monkeypatch):
    monkeypatch.setenv("AI_BRIDGE_CSRF_DISABLED", "1")
    monkeypatch.delenv("AI_BRIDGE_GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)

    app = create_app(admin_token="lv-admin-tok", db_path=tmp_path / "lv.db")
    client = TestClient(app)
    hdr = {"X-Admin-Token": "lv-admin-tok"}

    enroll = client.post(
        "/api/devices/enroll",
        headers=hdr,
        json={"name": "linux-ws", "hostname": "linux-ws.local", "os": "Linux"},
    )
    dev_id = enroll.json()["device_id"]

    sess_res = client.post(
        "/api/v1/sessions",
        headers=hdr,
        json={"device_id": dev_id, "mode": "view_only", "transport": "screen_relay"},
    )
    assert sess_res.status_code == 200
    sid = sess_res.json()["session_id"]

    # Status starts as not_running
    st0 = client.get(f"/api/v1/sessions/{sid}/live-vision", headers=hdr)
    assert st0.status_code == 200
    assert st0.json()["status"] == "not_running"

    # Starting without a Gemini API key returns a machine-readable capability precondition.
    no_key = client.post(f"/api/v1/sessions/{sid}/live-vision", headers=hdr, json={"instruction": "Watch logs"})
    assert no_key.status_code == 428
    assert no_key.json()["detail"]["code"] == "gemini_key_missing"
    assert "Gemini API key" in no_key.json()["detail"]["message"]

    # With stubbed live_vision.start/stop, verify full lifecycle
    monkeypatch.setenv("AI_BRIDGE_GEMINI_API_KEY", "test-key-123")
    monkeypatch.setattr(
        live_vision,
        "start",
        lambda s, k, instr: {
            "session_id": s,
            "provider": "gemini",
            "model": "gemini-2.0-flash-live-001",
            "status": "streaming",
            "last_text": f"Watching: {instr}",
            "last_error": "",
        },
    )
    started = client.post(f"/api/v1/sessions/{sid}/live-vision", headers=hdr, json={"instruction": "Check CI"})
    assert started.status_code == 200
    assert started.json()["status"] == "streaming"
    assert "Check CI" in started.json()["last_text"]

    stopped = client.delete(f"/api/v1/sessions/{sid}/live-vision", headers=hdr)
    assert stopped.status_code == 200
