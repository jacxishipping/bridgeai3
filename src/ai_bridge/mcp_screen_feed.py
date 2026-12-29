"""Bounded, view-only NSL1 subscriber for a local MCP process."""
from __future__ import annotations

import asyncio
import base64
import io
import json
import threading
import time
from collections import deque
from dataclasses import dataclass
from urllib.parse import quote, urlsplit, urlunsplit

from .screen_relay import NSL1_MAX_PAYLOAD_BYTES, NSL1_MSG_VIDEO, decode_nsl1_frame, decode_nsl1_video_payload, encode_nsl1_ack

MAX_FEED_SECONDS = 300
MAX_FRAME_AGE_SECONDS = 5
MAX_IMAGE_DIMENSION = 1280
HISTORY_IMAGE_DIMENSION = 960
MAX_HISTORY_FRAMES = 16
DEFAULT_HISTORY_INTERVAL_SECONDS = 0.05
MIN_HISTORY_INTERVAL_SECONDS = 0.025
MAX_HISTORY_INTERVAL_SECONDS = 0.5


@dataclass(frozen=True)
class ScreenFrame:
    image: object
    captured_at: float
    metadata: dict[str, int]
    fingerprint: int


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
        self._history: deque[ScreenFrame] = deque(maxlen=MAX_HISTORY_FRAMES)
        self._last_history_at = 0.0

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
            self._history.clear()
            self._last_history_at = 0.0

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

    def burst(
        self,
        *,
        count: int = 4,
        interval_ms: int = 50,
        unique_only: bool = True,
        max_dimension: int = 960,
        roi: tuple[int, int, int, int] | None = None,
        after: float | None = None,
        before: float | None = None,
        wait: bool = False,
        timeout: float = 1.0,
    ) -> list[dict]:
        """Return timestamped frame samples at a bounded cadence."""
        count = max(1, min(int(count), 8))
        interval = max(MIN_HISTORY_INTERVAL_SECONDS, min(float(interval_ms) / 1000, MAX_HISTORY_INTERVAL_SECONDS))
        max_dimension = max(256, min(int(max_dimension), MAX_IMAGE_DIMENSION))
        roi = self._validate_roi(roi)
        deadline = time.monotonic() + max(0.0, min(float(timeout), 2.0))

        while True:
            with self._lock:
                self._raise_unavailable()
                frames = list(self._history)
                if frames and time.monotonic() - frames[-1].captured_at > MAX_FRAME_AGE_SECONDS:
                    frames = []
            selected = self._select_history(frames, count, interval, unique_only, after, before)
            if not wait or len(selected) >= count or time.monotonic() >= deadline:
                break
            self._stop.wait(0.005)

        if not selected:
            reason = "No screen frames matched the requested time range."
            if after is not None:
                reason = "No screen frames were decoded in the requested time range."
            raise RuntimeError(reason)

        output = []
        for frame in selected:
            image, metadata = self._encode_history_frame(frame, max_dimension, roi)
            output.append({
                "base64_data": base64.b64encode(image).decode("ascii"),
                "mime_type": "image/jpeg",
                "captured_at": frame.captured_at,
                "decoded_age_ms": max(0, round((time.monotonic() - frame.captured_at) * 1000)),
                "fingerprint": frame.fingerprint,
                **metadata,
            })
        return output

    def _raise_unavailable(self) -> None:
        if self._error:
            raise RuntimeError(self._error)
        if self._stop.is_set():
            raise RuntimeError("Screen feed is stopped or expired.")

    @staticmethod
    def _validate_roi(roi: tuple[int, int, int, int] | None) -> tuple[int, int, int, int] | None:
        if roi is None:
            return None
        if len(roi) != 4 or any(not isinstance(value, int) for value in roi):
            raise ValueError("ROI requires integer x, y, width, and height.")
        x, y, width, height = roi
        if x < 0 or y < 0 or width <= 0 or height <= 0:
            raise ValueError("ROI coordinates must be non-negative and dimensions must be positive.")
        return roi

    @staticmethod
    def _frame_fingerprint(image) -> int:
        sampled = image.convert("RGB").resize((9, 8))
        pixels = list(sampled.get_flattened_data())
        value = 0
        for row in range(8):
            for column in range(8):
                left = pixels[row * 9 + column]
                right = pixels[row * 9 + column + 1]
                value = (value << 1) | (sum(left) > sum(right))
        channels = [sum(pixel[channel] for pixel in pixels) // len(pixels) for channel in range(3)]
        for channel in channels:
            value = (value << 8) | channel
        return value

    @staticmethod
    def _select_history(
        frames: list[ScreenFrame],
        count: int,
        interval: float,
        unique_only: bool,
        after: float | None,
        before: float | None,
    ) -> list[ScreenFrame]:
        eligible = [
            frame
            for frame in frames
            if (after is None or frame.captured_at > after) and (before is None or frame.captured_at <= before)
        ]
        if not eligible:
            return []
        selected: list[ScreenFrame] = []
        last_time = float("-inf")
        last_fingerprint = None
        reverse = before is not None and after is None
        source = reversed(eligible) if reverse else eligible
        for frame in source:
            if reverse:
                if last_time != float("-inf") and last_time - frame.captured_at + 1e-6 < interval:
                    continue
            elif frame.captured_at - last_time + 1e-6 < interval:
                continue
            if unique_only and frame.fingerprint == last_fingerprint:
                continue
            selected.append(frame)
            last_time = frame.captured_at
            last_fingerprint = frame.fingerprint
            if len(selected) >= count:
                break
        return list(reversed(selected)) if reverse else selected

    @staticmethod
    def _encode_history_frame(
        frame: ScreenFrame,
        max_dimension: int,
        roi: tuple[int, int, int, int] | None,
    ) -> tuple[bytes, dict[str, int]]:
        from PIL import Image

        image = frame.image.copy()
        source_width = frame.metadata["source_width"]
        source_height = frame.metadata["source_height"]
        crop = (0, 0, source_width, source_height)
        if roi is not None:
            x, y, width, height = roi
            x2 = min(source_width, x + width)
            y2 = min(source_height, y + height)
            if x >= x2 or y >= y2:
                raise ValueError("ROI does not overlap the source screen.")
            x0_scaled = round(x * image.width / source_width)
            y0_scaled = round(y * image.height / source_height)
            x1_scaled = min(image.width, round(x2 * image.width / source_width))
            y1_scaled = min(image.height, round(y2 * image.height / source_height))
            image = image.crop((x0_scaled, y0_scaled, x1_scaled, y1_scaled))
            crop = (x, y, x2 - x, y2 - y)
        image.thumbnail((max_dimension, max_dimension), Image.Resampling.BILINEAR)
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=85)
        return output.getvalue(), {
            **frame.metadata,
            "width": image.width,
            "height": image.height,
            "crop_x": crop[0],
            "crop_y": crop[1],
            "crop_source_width": crop[2],
            "crop_source_height": crop[3],
        }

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
                self._history.clear()
                self._last_history_at = 0.0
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
                if now - self._last_history_at >= DEFAULT_HISTORY_INTERVAL_SECONDS:
                    from PIL import Image

                    history_image = self._frame.to_image()
                    history_image.thumbnail(
                        (HISTORY_IMAGE_DIMENSION, HISTORY_IMAGE_DIMENSION),
                        Image.Resampling.BILINEAR,
                    )
                    self._history.append(ScreenFrame(
                        image=history_image,
                        captured_at=now,
                        metadata=self._metadata.copy(),
                        fingerprint=self._frame_fingerprint(history_image),
                    ))
                    self._last_history_at = now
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
                self._history.clear()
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
