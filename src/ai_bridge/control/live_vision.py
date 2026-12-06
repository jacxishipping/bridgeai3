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
import uuid
from typing import Any

logger = logging.getLogger("ai_bridge.live_vision")
_LOCK = threading.RLock()
_SESSIONS: dict[str, "GeminiLiveObserver"] = {}

# --- Cross-worker coordination ------------------------------------------
# The control plane runs under Gunicorn with several workers. An observer
# lives in exactly one process (it owns a Gemini WebSocket), but the
# device's screen-relay WebSocket - which is the frame *source* - lands on
# whichever worker the load balancer picked. Historically that meant an
# observer only saw frames when both happened to share a worker: a silent
# 1-in-N failure with no error surface.
#
# Frames are already broadcast on Redis pub/sub (``aibridge:nsl1:*``) by
# ``agent_channel.publish_nsl1_binary``. Every video ingress in
# ``v1_routes`` feeds a locally-hosting observer *before* publishing to
# Redis, so the feed must skip messages whose ``origin`` is this worker -
# exactly like the viewer fan-out does. That makes delivery exactly-once
# with no ordering assumptions: co-located observers get the in-process
# fast path, remote observers get the feed, never both.
_NSL1_CHANNEL_PREFIX = "aibridge:nsl1:"
_LV_SNAPSHOT_PREFIX = "aibridge:livevision:snapshot:"
_LV_CMD_CHANNEL = "aibridge:livevision:cmd"
_SNAPSHOT_TTL_SEC = 300

# Gemini Live requires an explicit user turn before it will emit anything.
# Frames alone are accepted silently: the socket stays healthy and the
# session reports "streaming" while last_text stays empty forever. The
# adapter therefore asks for a description on a cadence, but only when new
# frames have actually arrived since the previous question.
_PROMPT_INTERVAL_SEC = 20.0

# Live-capable models in preference order. "-live-001" style ids from the
# v1beta docs are not universally enabled on API keys, and requesting a
# model the key cannot serve fails the socket with a 1008 policy violation
# rather than a usable error, so the observer walks this list and keeps the
# first model that completes a setup handshake.
_DEFAULT_LIVE_MODELS = (
    "gemini-3.1-flash-live-preview",
    "gemini-3.8-live",
    "gemini-2.0-flash-live-001",
)
_WORKER_ID = uuid.uuid4().hex[:12]
_feed_thread: threading.Thread | None = None
_feed_stop = threading.Event()

# Set false once we have logged that no Redis URL is configured; keeps the
# operator log honest without spamming while the feed retries.
_feed_warned = False

# Snapshot republish throttle: the feed ticks it and status() may nudge it,
# but a peer only needs second-level freshness.
_SNAPSHOT_REFRESH_SEC = 2.0
_snapshot_published_at: dict[str, float] = {}


class GeminiLiveObserver:
    def __init__(self, session_id: str, api_key: str, instruction: str) -> None:
        self.session_id = session_id
        self.api_key = api_key
        self.instruction = instruction[:4000]
        configured = (os.environ.get("AI_BRIDGE_GEMINI_LIVE_MODEL") or "").strip()
        self.model_candidates = (configured,) if configured else _DEFAULT_LIVE_MODELS
        self.model = self.model_candidates[0]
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
        self._frames_enqueued = 0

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

    def _seed_decoder(self) -> None:
        """Prime a fresh decoder with the session's cached IDR keyframe.

        An observer that joins mid-stream receives delta frames first, and
        avcodec rejects those with "Invalid data found when processing input"
        until the next keyframe arrives - up to a full GOP of failed decodes
        and a session that reports H.264 decode failed while otherwise fine.
        The relay already caches the last IDR in Redis, so feed that first.
        """
        try:
            from ..control.agent_channel import get_cached_nsl1_keyframe

            blob = get_cached_nsl1_keyframe(self.session_id)
            if not blob:
                return
            from ..screen_relay import decode_nsl1_video_payload

            _w, _h, _ts, annexb = decode_nsl1_video_payload(blob)
            for packet in self._decoder.parse(annexb):
                self._decoder.decode(packet)
        except Exception:
            logger.debug("live_vision: decoder seed failed", exc_info=True)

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
                self._seed_decoder()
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
                self._frames_enqueued += 1
                # A frame decoded cleanly, so any earlier decode error is no
                # longer the current state of this session. Without this the
                # HTTP status keeps reporting a transient delta-frame failure
                # as if the observer were still broken.
                if self.last_error.startswith("H.264 decode failed"):
                    self.last_error = ""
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
        # A rejected setup closes the socket, so trying the next candidate
        # model requires a fresh connection rather than another setup frame.
        last_error = ""
        for model in self.model_candidates:
            self.model = model
            try:
                ws = await websockets.connect(url, max_size=16 * 1024 * 1024)
            except Exception as exc:
                last_error = f"{model}: connect failed: {exc}"
                continue
            try:
                await self._handshake(ws)
            except Exception as exc:
                last_error = str(exc)
                await ws.close()
                continue
            await self._stream(ws)
            return
        raise RuntimeError(f"Gemini Live setup rejected for every candidate model: {last_error}")

    async def _stream(self, ws: Any) -> None:
        self.status = "streaming"
        self.updated_at = time.time()
        receiver = asyncio.create_task(self._receive(ws))
        try:
            prompt_task = asyncio.create_task(self._prompt_loop(ws))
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
            prompt_task.cancel()
            receiver.cancel()
            await asyncio.gather(prompt_task, receiver, return_exceptions=True)
            try:
                await ws.close()
            except Exception:
                logger.debug("live_vision: socket close failed", exc_info=True)
        self.status = "stopped"
        self.updated_at = time.time()

    async def _handshake(self, ws: Any) -> None:
        """Complete the Live setup for the current candidate model.

        ``responseModalities`` and ``outputAudioTranscription`` belong to
        ``generationConfig`` / the setup root respectively; the Live API
        rejects them elsewhere with a 1007 "Unknown name" close. MODALITY_TEXT
        is not an option on these models, so text output comes from
        transcribing the audio track.
        """
        setup_payload = {
            "model": f"models/{self.model}",
            "generationConfig": {"responseModalities": ["AUDIO"]},
            "outputAudioTranscription": {},
            "systemInstruction": {"parts": [{"text": self.instruction}]},
        }
        await ws.send(json.dumps({"setup": setup_payload}))
        reply = json.loads(await asyncio.wait_for(ws.recv(), timeout=20))
        if "setupComplete" in reply:
            return
        raise RuntimeError(f"{self.model}: {json.dumps(reply)[:300]}")

    async def _prompt_loop(self, ws: Any) -> None:
        """Ask for a description when frames arrived but no answer followed.

        Without this the model consumes video and stays silent forever, so a
        session looks healthy while nothing is ever analysed. Only prompt
        when a frame has landed since the last request, so a still screen
        costs no tokens.
        """
        # Seed from the current count so a freshly started observer does not
        # immediately ask about a screen it has not received yet.
        last_prompt_frames = self._frames_enqueued
        while not self._stop.is_set():
            try:
                await asyncio.sleep(_PROMPT_INTERVAL_SEC)
            except asyncio.CancelledError:
                raise
            if self._stop.is_set():
                return
            if self._frames_enqueued == last_prompt_frames:
                continue
            last_prompt_frames = self._frames_enqueued
            question = self.instruction or "Describe what is on the screen right now."
            try:
                await ws.send(json.dumps({"clientContent": {
                    "turns": [{"role": "user", "parts": [{"text": question}]}],
                    "turnComplete": True,
                }}))
            except Exception:
                logger.debug("live_vision: prompt send failed", exc_info=True)
                return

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
    ensure_feed_running()
    with _LOCK:
        current = _SESSIONS.get(session_id)
        if current and current.status in {"starting", "streaming"}:
            return current.snapshot()
    # Another worker may already host this observer; starting a second one
    # would double-bill the provider and split the frame stream. This read is
    # deliberately outside _LOCK: Redis can block for up to its socket
    # timeout and must not stall status()/publish for every other session.
    client = _get_sync_redis()
    if client is not None:
        remote = _read_remote_snapshot(client, session_id)
        if remote and remote.get("status") in {"starting", "streaming"}:
            return remote
    with _LOCK:
        # Re-check: another request on this worker may have won the race
        # while we were talking to Redis.
        current = _SESSIONS.get(session_id)
        if current and current.status in {"starting", "streaming"}:
            return current.snapshot()
        observer = GeminiLiveObserver(session_id, api_key, instruction)
        _SESSIONS[session_id] = observer
    observer.start()
    _publish_snapshot(observer)
    return observer.snapshot()


def stop(session_id: str) -> dict[str, Any]:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer is None:
        # The observer may live on a peer worker; ask it to stop and report.
        client = _get_sync_redis()
        if client is not None:
            remote = _read_remote_snapshot(client, session_id)
            if remote is not None:
                try:
                    client.publish(_LV_CMD_CHANNEL, json.dumps({"action": "stop", "session_id": session_id}))
                    client.delete(_LV_SNAPSHOT_PREFIX + session_id)
                except Exception:
                    logger.debug("live_vision: remote stop failed", exc_info=True)
                return {**remote, "status": "stopped"}
        return {"session_id": session_id, "status": "not_running"}
    observer.stop()
    _publish_snapshot(observer)
    return observer.snapshot()


def status(session_id: str) -> dict[str, Any]:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer is not None:
        # Refresh the peer-visible snapshot on demand (throttled internally).
        # Without this a peer worker would report whatever was published at
        # start time forever, since nothing else writes the key.
        try:
            _publish_snapshot(observer)
        except Exception:
            logger.debug("live_vision: snapshot refresh failed", exc_info=True)
        return observer.snapshot()
    client = _get_sync_redis()
    if client is not None:
        remote = _read_remote_snapshot(client, session_id)
        if remote is not None:
            return remote
    return {"session_id": session_id, "status": "not_running"}


def publish_h264_frame(session_id: str, payload: bytes) -> None:
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer and observer.status == "streaming":
        observer.publish_h264(payload)


def _redis_url() -> str:
    return (os.environ.get("REDIS_URL") or os.environ.get("AI_BRIDGE_REDIS_URL") or "").strip()


def _get_sync_redis():
    """Sync Redis client for snapshot publishing, or None when unconfigured."""
    url = _redis_url()
    if not url:
        return None
    try:
        import redis

        return redis.from_url(url, decode_responses=True, socket_connect_timeout=2)
    except Exception:
        return None


def _publish_snapshot(observer: "GeminiLiveObserver", *, force: bool = False) -> None:
    """Mirror this worker's observer state to Redis so peers can report status.

    Best-effort only: a Redis outage must never break screen analysis.
    """
    now = time.monotonic()
    with _LOCK:
        last = _snapshot_published_at.get(observer.session_id, 0.0)
        if not force and now - last < _SNAPSHOT_REFRESH_SEC:
            return
        _snapshot_published_at[observer.session_id] = now
    client = _get_sync_redis()
    if client is None:
        return
    try:
        client.setex(
            _LV_SNAPSHOT_PREFIX + observer.session_id,
            _SNAPSHOT_TTL_SEC,
            json.dumps({**observer.snapshot(), "worker": _WORKER_ID}),
        )
    except Exception:
        logger.debug("live_vision: snapshot publish failed", exc_info=True)


def _read_remote_snapshot(client: Any, session_id: str) -> dict[str, Any] | None:
    try:
        raw = client.get(_LV_SNAPSHOT_PREFIX + session_id)
    except Exception:
        return None
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    data.pop("worker", None)
    return data


async def _feed_loop() -> None:
    """Subscribe to the NSL1 frame bus and feed observers hosted on this worker.

    Like the viewer fan-out in ``agent_channel``, frames whose ``origin`` is
    this worker are skipped: every video ingress feeds a co-located observer
    in-process before publishing, so taking them here too would decode each
    access unit twice. Remote observers get exactly one path: this feed.
    """
    import redis.asyncio as aioredis

    backoff = 1.0
    max_backoff = 30.0
    while not _feed_stop.is_set():
        client = None
        pubsub = None
        try:
            client = aioredis.from_url(_redis_url(), decode_responses=True, socket_connect_timeout=2)
            await client.ping()
            pubsub = client.pubsub()
            await pubsub.psubscribe(_NSL1_CHANNEL_PREFIX + "*")
            await pubsub.subscribe(_LV_CMD_CHANNEL)
            backoff = 1.0
            last_snapshot_tick = 0.0
            while not _feed_stop.is_set():
                # Poll with a timeout rather than `async for listen()` so the
                # loop can also service the snapshot keep-alive below.
                message = await pubsub.get_message(
                    ignore_subscribe_messages=True, timeout=1.0
                )
                now = time.monotonic()
                if now - last_snapshot_tick >= _SNAPSHOT_REFRESH_SEC:
                    last_snapshot_tick = now
                    with _LOCK:
                        local = list(_SESSIONS.values())
                    for local_observer in local:
                        try:
                            _publish_snapshot(local_observer, force=True)
                        except Exception:
                            logger.debug("live_vision: snapshot tick failed", exc_info=True)
                if message is None:
                    continue
                if message.get("type") not in ("pmessage", "message"):
                    continue
                channel = str(message.get("channel", ""))
                data = message.get("data")
                if channel == _LV_CMD_CHANNEL:
                    _handle_command(data)
                    continue
                if not channel.startswith(_NSL1_CHANNEL_PREFIX):
                    continue
                session_id = channel[len(_NSL1_CHANNEL_PREFIX):]
                if not session_id or not isinstance(data, str):
                    continue
                with _LOCK:
                    observer = _SESSIONS.get(session_id)
                if observer is None or observer.status not in {"starting", "streaming"}:
                    continue
                try:
                    import base64 as _b64

                    envelope = json.loads(data)
                    if envelope.get("origin") == _WORKER_ID:
                        # This worker produced the frame and already fed its
                        # local observer in-process; feeding it again would
                        # decode the same access unit twice.
                        continue
                    raw = _b64.b64decode(envelope.get("b64") or "")
                    if not raw or raw[:4] != b"NSL1":
                        continue
                    from .. import screen_relay as screen_relay_mod

                    frame = screen_relay_mod.decode_nsl1_frame(raw)
                    if frame.msg_type != screen_relay_mod.NSL1_MSG_VIDEO:
                        continue
                    # publish_h264 takes the NSL1 *payload*, not the framed bytes.
                    observer.publish_h264(frame.payload)
                except Exception:
                    logger.debug("live_vision: frame feed decode failed", exc_info=True)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("live_vision: frame feed unavailable (%s); retrying", exc)
        finally:
            if pubsub is not None:
                try:
                    await pubsub.close()
                except Exception:
                    pass
            if client is not None:
                try:
                    await client.close()
                except Exception:
                    pass
        if _feed_stop.is_set() or not _redis_url():
            return
        await asyncio.sleep(backoff)
        backoff = min(max_backoff, backoff * 2.0)


def _handle_command(data: Any) -> None:
    """Stop a locally hosted observer when another worker asks for it."""
    try:
        cmd = json.loads(data) if isinstance(data, str) else data
    except Exception:
        return
    if not isinstance(cmd, dict) or cmd.get("action") != "stop":
        return
    session_id = str(cmd.get("session_id") or "")
    if not session_id:
        return
    with _LOCK:
        observer = _SESSIONS.get(session_id)
    if observer is not None:
        observer.stop()
        client = _get_sync_redis()
        if client is not None:
            try:
                client.delete(_LV_SNAPSHOT_PREFIX + session_id)
            except Exception:
                logger.debug("live_vision: snapshot cleanup failed", exc_info=True)


def ensure_feed_running() -> None:
    """Start the Redis frame feed once per worker (no-op without Redis)."""
    global _feed_thread, _feed_warned
    with _LOCK:
        if _feed_thread is not None and _feed_thread.is_alive():
            return
        if not _redis_url():
            if not _feed_warned:
                logger.warning(
                    "live_vision: no Redis URL configured; screen analysis frames will only "
                    "reach an observer that shares this worker with the device WebSocket."
                )
                _feed_warned = True
            return

        def _runner() -> None:
            try:
                asyncio.run(_feed_loop())
            except Exception:
                logger.debug("live_vision: feed loop exited", exc_info=True)

        _feed_stop.clear()
        _feed_thread = threading.Thread(target=_runner, name="live-vision-feed", daemon=True)
        _feed_thread.start()


def stop_all() -> None:
    with _LOCK:
        sessions = list(_SESSIONS.values())
    for observer in sessions:
        observer.stop()
    _feed_stop.set()


atexit.register(stop_all)
