"""Bounded, view-only NSL1 subscriber for a local MCP process."""
from __future__ import annotations

import asyncio
import io
import json
import threading
import time
from urllib.parse import quote, urlsplit, urlunsplit

from .screen_relay import NSL1_MAX_PAYLOAD_BYTES, NSL1_MSG_VIDEO, decode_nsl1_frame, decode_nsl1_video_payload, encode_nsl1_ack

MAX_FEED_SECONDS = 300
MAX_FRAME_AGE_SECONDS = 5
MAX_IMAGE_DIMENSION = 1280


class ScreenFeed:
    def __init__(self, control_url: str, token: str, session_id: str, device_id: str = "local") -> None:
        parts = urlsplit(control_url)
        if parts.scheme not in ("http", "https") or not parts.netloc or parts.query or parts.fragment:
            raise ValueError("Invalid control-plane URL")
        scheme = "wss" if parts.scheme == "https" else "ws"
        path = parts.path.rstrip("/") + "/api/v1/ws/sessions/" + quote(session_id, safe="")
        self.url = urlunsplit((scheme, parts.netloc, path, "", ""))
        self.device_id = device_id
        self._token = token
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, name="mcp-screen-feed", daemon=True)
        self._image: bytes | None = None
        self._frame = None
        self._captured_at = 0.0
        self._metadata: dict[str, int] = {}
        self._delivered_geometry: dict[str, int] = {}
        self._error = ""
        self._started = time.monotonic()
        self._decoder = None
        self._generation = None
        self._sequence = None
        self._seen_video = False

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=3)
        if self._thread.is_alive():
            raise RuntimeError("Screen feed did not stop in time.")
        with self._lock:
            self._image = None
            self._frame = None

    def source_coordinates(self, x: int | None, y: int | None) -> tuple[int | None, int | None]:
        with self._lock:
            geometry = self._delivered_geometry.copy()
        if not geometry:
            raise RuntimeError("Read a live frame before using image coordinates.")
        return (
            round(x * geometry["source_width"] / geometry["width"]) if x is not None else None,
            round(y * geometry["source_height"] / geometry["height"]) if y is not None else None,
        )

    def latest(self, *, after: float | None = None) -> tuple[bytes, float, dict[str, int]]:
        with self._lock:
            if self._error:
                raise RuntimeError(self._error)
            if self._stop.is_set():
                raise RuntimeError("Screen feed is stopped or expired.")
            if self._frame is None:
                raise RuntimeError("No decoded screen frame is available yet.")
            if after is not None and self._captured_at <= after:
                raise RuntimeError("No screen frame decoded after the action is available yet.")
            age = time.monotonic() - self._captured_at
            if age > MAX_FRAME_AGE_SECONDS:
                raise RuntimeError("The latest screen frame is stale; the relay may have stopped.")
            if self._image is None:
                from PIL import Image

                image = self._frame.to_image()
                image.thumbnail((MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION), Image.Resampling.BILINEAR)
                output = io.BytesIO()
                image.save(output, format="JPEG", quality=85)
                self._image = output.getvalue()
                self._metadata.update(width=image.width, height=image.height)
            self._delivered_geometry = self._metadata.copy()
            return self._image, time.monotonic() - self._captured_at, self._metadata.copy()

    def wait_after(self, after: float, timeout: float = 2.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                if self._error or self._stop.is_set():
                    raise RuntimeError(self._error or "Screen feed is stopped or expired.")
                if self._frame is not None and self._captured_at > after:
                    return
            self._stop.wait(0.01)
        raise RuntimeError("Timed out waiting for a screen frame decoded after the action.")

    def _accept_video(self, data: bytes) -> None:
        import av

        packet = decode_nsl1_frame(data)
        if packet.msg_type != NSL1_MSG_VIDEO:
            return
        if self._generation != packet.generation or (
            self._sequence is not None and packet.seq != (self._sequence + 1) & 0xFFFFFFFF
        ):
            self._decoder = None
            self._generation = packet.generation
            self._seen_video = False
            with self._lock:
                self._image = None
                self._frame = None
        self._sequence = packet.seq
        if self._decoder is None:
            if not packet.is_keyframe:
                return
            self._decoder = av.CodecContext.create("h264", "r")
        _, _, _, annexb = decode_nsl1_video_payload(packet.payload)
        frames = self._decoder.decode(av.Packet(annexb))
        now = time.monotonic()
        if frames and self._seen_video:
            with self._lock:
                self._frame = frames[-1]
                self._image = None
                self._captured_at = now
                self._metadata = {
                    "source_width": self._frame.width,
                    "source_height": self._frame.height,
                    "transport_frame_bytes": len(data),
                }
        self._seen_video = True

    def _run(self) -> None:
        try:
            asyncio.run(self._receive())
        except Exception as exc:
            with self._lock:
                self._image = None
                self._frame = None
                self._error = f"Screen feed disconnected: {type(exc).__name__}"
        finally:
            with self._lock:
                self._image = None
                self._frame = None
                self._token = ""
            self._stop.set()

    async def _receive(self) -> None:
        from websockets.legacy.client import connect

        async with connect(
            self.url,
            extra_headers={"X-Admin-Token": self._token},
            open_timeout=10,
            close_timeout=1,
            max_size=NSL1_MAX_PAYLOAD_BYTES + 20,
            max_queue=2,
        ) as ws:
            while not self._stop.is_set() and time.monotonic() - self._started < MAX_FEED_SECONDS:
                try:
                    message = await asyncio.wait_for(ws.recv(), timeout=0.5)
                except asyncio.TimeoutError:
                    continue
                if isinstance(message, bytes):
                    self._accept_video(message)
                    frame = decode_nsl1_frame(message)
                    if frame.msg_type == NSL1_MSG_VIDEO:
                        await ws.send(encode_nsl1_ack(frame.seq, generation=frame.generation))
                else:
                    event = json.loads(message)
                    if event.get("type") == "session_terminated":
                        break
                    if event.get("type") in ("session_snapshot", "session_updated", "transport_failover"):
                        session = event.get("session") or {}
                        if session.get("mode") != "view_only" or session.get("transport") != "screen_relay" or session.get("status") in ("ended", "error"):
                            raise RuntimeError("Screen relay is not an active view-only session.")
