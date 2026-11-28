"""Provider-backed live screen analysis sessions.

The first adapter forwards sampled frames from an NSL1/H.264 screen-relay
session to Gemini Live. It deliberately keeps the provider conversation
separate from third-party MCP client conversations.
"""
from __future__ import annotations

import asyncio
import atexit
import base64
import io
import json
import logging
import os
import threading
import time
from typing import Any

logger = logging.getLogger("ai_bridge.live_vision")
_LOCK = threading.RLock()
_SESSIONS: dict[str, "GeminiLiveObserver"] = {}


class GeminiLiveObserver:
    def __init__(self, session_id: str, api_key: str, instruction: str) -> None:
        self.session_id = session_id
        self.api_key = api_key
        self.instruction = instruction[:4000]
        self.model = os.environ.get("AI_BRIDGE_GEMINI_LIVE_MODEL", "gemini-2.0-flash-live-001")
        self.status = "starting"
        self.last_error = ""
        self.last_text = ""
        self.last_frame_at = 0.0
        self.updated_at = time.time()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._thread_main, name=f"live-vision-{session_id[:8]}", daemon=True)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queue: asyncio.Queue[bytes] | None = None
        self._decoder: Any = None
        self._last_frame_sent = 0.0

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._loop and self._queue:
            try:
                self._loop.call_soon_threadsafe(self._offer_frame, b"")
            except Exception:
                pass

    def _offer_frame(self, image: bytes) -> None:
        if self._queue is None:
            return
        if self._queue.full():
            try:
                self._queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            self._queue.put_nowait(image)
        except asyncio.QueueFull:
            pass

    def publish_h264(self, payload: bytes) -> None:
        """Decode incoming H.264 and enqueue at most one JPEG frame per second."""
        if self._stop.is_set():
            return
        try:
            import av

            from ..screen_relay import decode_nsl1_video_payload

            _width, _height, _timestamp_us, annexb = decode_nsl1_video_payload(payload)

            if self._decoder is None:
                self._decoder = av.CodecContext.create("h264", "r")
            jpeg: bytes | None = None
            should_sample = time.monotonic() - self._last_frame_sent >= 1.0
            packets = list(self._decoder.parse(annexb)) or [av.Packet(annexb)]
            for packet in packets:
                for frame in self._decoder.decode(packet):
                    if should_sample:
                        image = frame.to_image()
                        out = io.BytesIO()
                        image.save(out, format="JPEG", quality=75)
                        jpeg = out.getvalue()
            if jpeg and self._loop and self._queue:
                self._last_frame_sent = time.monotonic()
                self._loop.call_soon_threadsafe(self._offer_frame, jpeg)
                self.last_frame_at = time.time()
                self.updated_at = self.last_frame_at
        except Exception as exc:
            self.last_error = f"H.264 decode failed: {exc}"
            self.updated_at = time.time()

    def snapshot(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "provider": "gemini",
            "model": self.model,
            "status": self.status,
            "last_text": self.last_text,
            "last_error": self.last_error,
            "last_frame_at": self.last_frame_at or None,
            "updated_at": self.updated_at,
        }

    def _thread_main(self) -> None:
        try:
            asyncio.run(self._run())
        except Exception as exc:
            self.last_error = str(exc).replace(self.api_key, "[redacted]")
            logger.warning("Gemini Live vision session %s stopped: %s", self.session_id, self.last_error)
            self.status = "error"
            self.updated_at = time.time()

    async def _run(self) -> None:
        try:
            import websockets
        except ImportError as exc:
            raise RuntimeError("Gemini Live screen analysis requires websockets; install the project's standard dependencies.") from exc

        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue(maxsize=1)
        url = (
            "wss://generativelanguage.googleapis.com/ws/"
            "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
            f"?key={self.api_key}"
        )
        async with websockets.connect(url, max_size=16 * 1024 * 1024) as ws:
            await ws.send(json.dumps({"setup": {
                "model": f"models/{self.model}",
                "responseModalities": ["AUDIO"],
                "outputAudioTranscription": {},
                "systemInstruction": {"parts": [{"text": self.instruction}]},
            }}))
            setup = json.loads(await asyncio.wait_for(ws.recv(), timeout=15))
            if "setupComplete" not in setup:
                raise RuntimeError(f"Gemini Live setup rejected: {setup}")
            self.status = "streaming"
            self.updated_at = time.time()
            receiver = asyncio.create_task(self._receive(ws))
            try:
                while not self._stop.is_set():
                    try:
                        image = await asyncio.wait_for(self._queue.get(), timeout=1.0)
                    except asyncio.TimeoutError:
                        continue
                    if not image:
                        break
                    await ws.send(json.dumps({"realtimeInput": {"video": {
                        "data": base64.b64encode(image).decode("ascii"),
                        "mimeType": "image/jpeg",
                    }}}))
            finally:
                receiver.cancel()
                await asyncio.gather(receiver, return_exceptions=True)
        self.status = "stopped"
        self.updated_at = time.time()

    async def _receive(self, ws: Any) -> None:
        async for raw in ws:
            try:
                event = json.loads(raw)
                parts = event.get("serverContent", {}).get("modelTurn", {}).get("parts", [])
                texts = [p.get("text", "") for p in parts if isinstance(p, dict) and p.get("text")]
                transcription = event.get("serverContent", {}).get("outputTranscription", {}).get("text")
                if transcription:
                    texts.append(str(transcription))
                if texts:
                    self.last_text = (self.last_text + "\n" + "".join(texts)).strip()[-12000:]
                    self.updated_at = time.time()
            except Exception:
                logger.debug("Ignoring unrecognized Gemini Live event", exc_info=True)


def start(session_id: str, api_key: str, instruction: str) -> dict[str, Any]:
    try:
        import av  # noqa: F401
        import PIL  # noqa: F401
        import websockets  # noqa: F401
    except ImportError as exc:
        raise RuntimeError("Gemini Live screen analysis needs the optional dependencies; install with `pip install 'ai-bridge[live-vision]'`.") from exc
    with _LOCK:
        current = _SESSIONS.get(session_id)
        if current and current.status in {"starting", "streaming"}:
            return current.snapshot()
        observer = GeminiLiveObserver(session_id, api_key, instruction)
        _SESSIONS[session_id] = observer
        observer.start()
        return observer.snapshot()


def stop(session_id: str) -> dict[str, Any]:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer is None:
        return {"session_id": session_id, "status": "not_running"}
    observer.stop()
    return observer.snapshot()


def status(session_id: str) -> dict[str, Any]:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    return observer.snapshot() if observer else {"session_id": session_id, "status": "not_running"}


def publish_h264_frame(session_id: str, payload: bytes) -> None:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer and observer.status == "streaming":
        observer.publish_h264(payload)


def stop_all() -> None:
    with _LOCK:
        sessions = list(_SESSIONS.values())
    for observer in sessions:
        observer.stop()


atexit.register(stop_all)
