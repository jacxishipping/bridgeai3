"""AI Bridge v1.0 Modular Backend Services & WebSocket Signaling (`/api/v1/*`).

Implements Sections 6, 10, 11, and 13 of the AI Bridge Windows Remote Desktop &
Autonomous Agent Architecture v1.0:
- Device Registry: /api/v1/devices, /api/v1/devices/{device_id}, /api/v1/devices/{device_id}/status
- Agent Gateway: /api/v1/agents/{device_id}/heartbeat
- Session Manager: /api/v1/sessions, /api/v1/sessions/{session_id}, /api/v1/sessions/{session_id}/terminate
- Signaling Server: /api/v1/sessions/{session_id}/offer, /answer, /ice + WebSocket /api/v1/ws/sessions/{session_id}
- Policy Engine & Human Takeover Arbiter: /api/v1/policies (derives session permissions server-side)
- Task Orchestrator: /api/v1/tasks, /api/v1/tasks/{task_id}
- Audit Service: /api/v1/audit
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any

try:
    from fastapi import Body, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
    from pydantic import BaseModel, Field
except ImportError:
    Body = FastAPI = Header = HTTPException = Request = WebSocket = WebSocketDisconnect = Any  # type: ignore[misc,assignment]

    class BaseModel:  # type: ignore[no-redef]
        pass

    def Field(default: Any = None, **_kwargs: Any) -> Any:  # type: ignore[no-redef]
        return default


from .. import webrtc_stream
from ..policy import TOOL_TIERS, normalize_tool_name
from . import db as dbmod
from . import task_service as task_service_mod

VALID_SESSION_MODES = {"view_only", "human_control", "ai_assisted"}
VALID_VIDEO_CODECS = {"H264", "VP8", "VP9", "AV1"}
VALID_TRANSPORTS = {"auto", "webrtc", "screen_relay", "jpeg"}

# Global in-process registry of human takeover state by device_id so MCP tools and
# REST/WebSocket handlers share immediate human-takeover enforcement.
_HUMAN_TAKEOVER_BY_DEVICE: dict[str, dict[str, Any]] = {}
_BOUND_CONN: Any | None = None


def bind_control_connection(conn: Any) -> None:
    """Register DB connection for durable human-takeover checks on MCP/desktop tools."""
    global _BOUND_CONN
    _BOUND_CONN = conn


def set_device_human_takeover(
    device_id: str,
    active: bool,
    actor: str = "operator",
    session_id: str = "",
    *,
    conn: Any | None = None,
) -> dict[str, Any]:
    """Set or clear human takeover on a device. When active=True, AI input is immediately revoked."""
    global _BOUND_CONN
    state = {
        "device_id": device_id,
        "human_takeover_active": bool(active),
        "actor": actor,
        "session_id": session_id,
        "updated_at": time.time(),
    }
    _HUMAN_TAKEOVER_BY_DEVICE[device_id] = state
    if device_id in ("local", ""):
        _HUMAN_TAKEOVER_BY_DEVICE["local"] = state
    target_conn = conn if conn is not None else _BOUND_CONN
    if target_conn is not None:
        from . import plane_state

        try:
            if active:
                plane_state.save_human_takeover(target_conn, device_id, state)
            else:
                plane_state.clear_human_takeover(target_conn, device_id)
        except Exception:
            if target_conn is _BOUND_CONN:
                _BOUND_CONN = None
    if active:
        webrtc_stream.release_all_held_keys()
    return state


def hydrate_human_takeover_from_db(conn: Any) -> None:
    from . import plane_state

    for dev_id, state in plane_state.load_all_human_takeovers(conn).items():
        if state.get("human_takeover_active"):
            _HUMAN_TAKEOVER_BY_DEVICE[dev_id] = state


def is_device_human_takeover_active(device_id: str | None = None) -> bool:
    """Return True if a human operator has taken over control and suppressed AI actions.

    When a shared control-plane DB connection is bound, durable DB state is the
    source of truth so clearing takeover on Worker B takes effect immediately on
    Worker A instead of being masked by a stale process-local cache entry.
    """
    global _BOUND_CONN
    key = (device_id or "local").strip() or "local"
    if _BOUND_CONN is not None:
        from . import plane_state

        try:
            active = plane_state.is_human_takeover_active(_BOUND_CONN, key)
            if not active:
                _HUMAN_TAKEOVER_BY_DEVICE.pop(key, None)
                if key == "local":
                    _HUMAN_TAKEOVER_BY_DEVICE.pop("local", None)
            return active
        except Exception:
            _BOUND_CONN = None
    entry = _HUMAN_TAKEOVER_BY_DEVICE.get(key) or _HUMAN_TAKEOVER_BY_DEVICE.get("local")
    return bool(entry and entry.get("human_takeover_active"))


def derive_session_permissions(mode: str, effective_policy: dict[str, Any]) -> dict[str, bool]:
    """Derive session permissions strictly server-side from the policy engine and session mode.

    Core security rule (Section 11 & 13):
    - Never trust browser-supplied permission booleans.
    - A user who grants screen access must not automatically grant command execution.
    """
    norm_mode = mode if mode in VALID_SESSION_MODES else "view_only"
    desktop_ok = bool(effective_policy.get("desktop_enabled", True))
    shell_ok = bool(effective_policy.get("allow_shell", False) or effective_policy.get("unrestricted", False))
    writes_ok = bool(effective_policy.get("allow_writes", False))
    # Clipboard is an explicit session permission — not implied by desktop_enabled alone.
    # Opt in with policy allow_clipboard / unrestricted, or AI_BRIDGE_ALLOW_CLIPBOARD=1.
    clipboard_ok = bool(
        effective_policy.get("allow_clipboard", False) or effective_policy.get("unrestricted", False) or os.environ.get("AI_BRIDGE_ALLOW_CLIPBOARD", "").strip().lower() in ("1", "true", "yes")
    )

    if norm_mode == "view_only":
        return {
            "view_screen": True,
            "control_mouse": False,
            "control_keyboard": False,
            "clipboard_sync": False,
            "file_read": True,
            "file_write": False,
            "execute_commands": False,
        }

    # Both human_control and ai_assisted allow the authenticated operator to view and control
    # mouse/keyboard when desktop_enabled is permitted, while execute_commands remains separate.
    return {
        "view_screen": True,
        "control_mouse": desktop_ok,
        "control_keyboard": desktop_ok,
        "clipboard_sync": bool(desktop_ok and clipboard_ok),
        "file_read": True,
        "file_write": writes_ok,
        "execute_commands": shell_ok,
    }


def save_webrtc_session_db(conn: Any, app_state: Any, sess: dict[str, Any]) -> dict[str, Any]:
    """Persist a WebRTC session in the shared database (`settings` table) so all Gunicorn workers share state."""
    sid = str(sess.get("session_id") or sess.get("id") or "")
    if not sid:
        return sess
    store = app_state.__dict__.setdefault("webrtc_sessions", {})
    store[sid] = sess
    try:
        key = f"webrtc_session:{sid}"
        val = json.dumps(sess)
        existing = conn.execute("SELECT key FROM settings WHERE key=?", (key,)).fetchone()
        if existing:
            conn.execute("UPDATE settings SET value=? WHERE key=?", (val, key))
        else:
            conn.execute("INSERT INTO settings (key, value) VALUES (?, ?)", (key, val))
        conn.commit()
    except Exception:
        pass
    return sess


def load_webrtc_session_db(conn: Any, app_state: Any, session_id: str) -> dict[str, Any] | None:
    """Load a WebRTC session from the shared database (`settings` table) across Gunicorn workers."""
    store = app_state.__dict__.setdefault("webrtc_sessions", {})
    try:
        key = f"webrtc_session:{session_id}"
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        if row and row["value"]:
            data = json.loads(row["value"])
            if isinstance(data, dict):
                store[session_id] = data
                return data
    except Exception:
        pass
    return store.get(session_id)


def format_session_v1(sess: dict[str, Any]) -> dict[str, Any]:
    """Format a session record into the canonical Section 11 Session Data Model."""
    sid = str(sess.get("session_id") or sess.get("id") or "")
    telem = webrtc_stream.get_session_telemetry(sid)
    video = sess.get("video") or {
        "codec": "H264",
        "width": int(sess.get("width") or telem.get("width") or 1920),
        "height": int(sess.get("height") or telem.get("height") or 1080),
        "fps": int(sess.get("fps") or 30),
        "bitrate_kbps": int(sess.get("bitrate_kbps") or 4500),
    }
    offer_obj = sess.get("offer")
    offer_sdp = offer_obj.get("sdp") if isinstance(offer_obj, dict) else None
    offer_type = offer_obj.get("type", "offer") if isinstance(offer_obj, dict) else "offer"
    transport = str(sess.get("transport") or "webrtc")
    protocol = str(sess.get("protocol") or ("nsl1" if transport == "screen_relay" else ("http_jpeg" if transport == "jpeg" else "webrtc")))
    return {
        "session_id": sid,
        "device_id": str(sess.get("device_id") or "local"),
        "user_id": str(sess.get("user_id") or "admin"),
        "mode": str(sess.get("mode") or "ai_assisted"),
        "transport": transport,
        "requested_transport": str(sess.get("requested_transport") or transport),
        "fallback_chain": list(sess.get("fallback_chain") or [transport]),
        "failover_history": list(sess.get("failover_history") or []),
        "protocol": protocol,
        "video": video,
        "permissions": sess.get("permissions")
        or {
            "view_screen": True,
            "control_mouse": True,
            "control_keyboard": True,
            "execute_commands": False,
        },
        "human_takeover_active": bool(sess.get("human_takeover_active", False)),
        "human_takeover": bool(sess.get("human_takeover_active", False)),
        "status": str(sess.get("status") or "connected"),
        "offer": offer_obj,
        "offer_sdp": offer_sdp,
        "offer_type": offer_type,
        "answer": sess.get("answer"),
        "agent_candidates": sess.get("agent_candidates", []),
        "viewer_candidates": sess.get("viewer_candidates", []),
        "ice_servers": webrtc_stream.get_configured_ice_servers(),
        "telemetry": telem,
        "created_at": sess.get("created_at"),
        "error": sess.get("error"),
    }


class CreateSessionV1In(BaseModel):
    device_id: str = "local"
    mode: str = "ai_assisted"
    transport: str = "webrtc"
    codec: str = "H264"
    width: int = Field(default=1920, ge=120, le=7680)
    height: int = Field(default=1080, ge=120, le=4320)
    fps: int = Field(default=30, ge=1, le=120)
    bitrate_kbps: int = Field(default=4500, ge=250, le=50000)
    scale: float = Field(default=1.0, ge=0.2, le=1.0)
    monitor_index: int | None = 0


class UpdateSessionModeV1In(BaseModel):
    mode: str = "human_control"
    human_takeover_active: bool | None = None


class LiveVisionStartIn(BaseModel):
    instruction: str = Field(
        default="Continuously inspect this computer screen. Report only meaningful changes, errors, alerts, or requested task progress. Do not infer or expose secrets.",
        min_length=1,
        max_length=4000,
    )


def attach_v1_routes(
    app: FastAPI,
    conn,
    task_cond: threading.Condition,
    notify_tasks,
    auth_context,
    require_role,
    device_row,
    get_current_policy,
    get_effective_device_policy,
    audit,
    resolve_tenant=None,
    require_row_tenant=None,
) -> None:
    """Attach `/api/v1/*` REST and WebSocket routes to the FastAPI application."""
    from . import agent_channel

    ws_subscribers: dict[str, set[WebSocket]] = {}
    ws_roles: dict[str, dict[WebSocket, str]] = {}
    ws_loops: dict[WebSocket, Any] = {}
    ws_control_owner: dict[str, WebSocket | None] = {}
    ws_viewer_needs_idr: dict[WebSocket, bool] = {}
    ws_latest_idr: dict[str, bytes] = {}
    ws_last_idr_req_mono: dict[str, float] = {}
    ws_event_loop: dict[str, Any] = {"loop": None}

    async def _send_ws_json_safe(ws: WebSocket, payload: dict[str, Any], cur_loop: Any) -> None:
        import asyncio

        target_loop = ws_loops.get(ws)
        if target_loop is not None and target_loop is not cur_loop:
            await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(ws.send_json(payload), target_loop))
        else:
            await ws.send_json(payload)

    async def _send_ws_bytes_safe(ws: WebSocket, payload: bytes, cur_loop: Any) -> None:
        import asyncio

        target_loop = ws_loops.get(ws)
        if target_loop is not None and target_loop is not cur_loop:
            await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(ws.send_bytes(payload), target_loop))
        else:
            await ws.send_bytes(payload)

    async def _deliver_local_ws(session_id: str, event: dict[str, Any]) -> None:
        import asyncio

        cur_loop = asyncio.get_running_loop()
        target_role = event.get("_target_role")
        clean_event = {k: v for k, v in event.items() if k != "_target_role"} if target_role else event
        role_map = ws_roles.get(session_id) or {}
        peers = list(ws_subscribers.get(session_id) or [])
        for ws in peers:
            if target_role and role_map.get(ws) != target_role:
                continue
            try:
                await _send_ws_json_safe(ws, clean_event, cur_loop)
            except Exception:
                ws_subscribers.get(session_id, set()).discard(ws)

    def _inspect_nsl1_video_flags(data: bytes) -> tuple[bool, bool]:
        """Fast 8-byte header check returning ``(is_video, is_keyframe)`` without copying payload."""
        if len(data) < 20 or data[:4] != b"NSL1" or data[4] != 1:
            return False, False
        msg_type = data[5]
        if msg_type != 1:
            return False, False
        flags = (data[6] << 8) | data[7]
        return True, bool(flags & 0x0001)

    async def _request_fresh_idr_throttled(session_id: str) -> None:
        now = time.monotonic()
        if now - ws_last_idr_req_mono.get(session_id, 0.0) < 0.45:
            return
        ws_last_idr_req_mono[session_id] = now
        try:
            from .. import screen_relay as screen_relay_mod

            local_relay = screen_relay_mod.get_relay_session(session_id)
            if local_relay is not None:
                local_relay.request_keyframe()
                return
        except Exception:
            pass
        await _broadcast_ws(session_id, {"type": "request_keyframe", "_target_role": "agent"})

    async def _deliver_local_binary(session_id: str, data: bytes, *, target_role: str = "viewer") -> None:
        import asyncio

        cur_loop = asyncio.get_running_loop()
        role_map = ws_roles.get(session_id) or {}
        peers = [ws for ws, r in list(role_map.items()) if r == target_role]
        if not peers:
            return
        is_video, is_keyframe = _inspect_nsl1_video_flags(data)
        if is_video and is_keyframe and target_role == "viewer":
            ws_latest_idr[session_id] = data

        lagged = False

        async def _send_one(ws: WebSocket) -> None:
            nonlocal lagged
            if target_role == "viewer" and is_video:
                if ws_viewer_needs_idr.get(ws, False):
                    if not is_keyframe:
                        return
                    ws_viewer_needs_idr[ws] = False
                t0 = time.monotonic()
                try:
                    await _send_ws_bytes_safe(ws, data, cur_loop)
                except Exception:
                    ws_subscribers.get(session_id, set()).discard(ws)
                    role_map.pop(ws, None)
                    ws_viewer_needs_idr.pop(ws, None)
                    return
                if not is_keyframe and (time.monotonic() - t0) > 0.12:
                    # Viewer TCP drain is lagging; shed subsequent P-frames without corrupting WS framing
                    ws_viewer_needs_idr[ws] = True
                    lagged = True
                return
            try:
                await _send_ws_bytes_safe(ws, data, cur_loop)
            except Exception:
                ws_subscribers.get(session_id, set()).discard(ws)
                role_map.pop(ws, None)
                ws_viewer_needs_idr.pop(ws, None)

        for ws in peers:
            await _send_one(ws)
        if lagged:
            await _request_fresh_idr_throttled(session_id)

    async def _broadcast_binary(session_id: str, data: bytes, *, target_role: str = "viewer") -> None:
        is_video, is_keyframe = _inspect_nsl1_video_flags(data)
        if is_video and is_keyframe and target_role == "viewer":
            ws_latest_idr[session_id] = data
        await _deliver_local_binary(session_id, data, target_role=target_role)
        agent_channel.publish_nsl1_binary(session_id, data, target_role=target_role, is_keyframe=is_keyframe)

    def _emit_binary_from_thread(session_id: str, data: bytes) -> None:
        _publish_live_vision_frame(session_id, data)
        is_video, is_keyframe = _inspect_nsl1_video_flags(data)
        if is_video and is_keyframe:
            ws_latest_idr[session_id] = data
        agent_channel.publish_nsl1_binary(session_id, data, target_role="viewer", is_keyframe=is_keyframe)
        loop = ws_event_loop.get("loop") or getattr(agent_channel, "_loop", None)
        if loop is None:
            return
        try:
            import asyncio

            asyncio.run_coroutine_threadsafe(_deliver_local_binary(session_id, data, target_role="viewer"), loop)
        except Exception:
            pass

    def _emit_json_from_thread(session_id: str, event: dict[str, Any]) -> None:
        tagged = {**event, "_target_role": "viewer"}
        agent_channel.publish_webrtc_event(session_id, tagged)
        loop = ws_event_loop.get("loop") or getattr(agent_channel, "_loop", None)
        if loop is None:
            return
        try:
            import asyncio

            asyncio.run_coroutine_threadsafe(_deliver_local_ws(session_id, tagged), loop)
        except Exception:
            pass

    def _publish_live_vision_frame(session_id: str, data: bytes) -> None:
        try:
            from .. import screen_relay as screen_relay_mod
            from . import live_vision

            frame = screen_relay_mod.decode_nsl1_frame(data)
            if frame.msg_type == screen_relay_mod.NSL1_MSG_VIDEO:
                live_vision.publish_h264_frame(session_id, frame.payload)
        except Exception:
            # Analysis is an optional consumer; malformed input must not break screen relay.
            return

    agent_channel.register_webrtc_fanout_handler(_deliver_local_ws)
    agent_channel.register_nsl1_binary_handler(_deliver_local_binary)

    async def _broadcast_ws(session_id: str, event: dict[str, Any]) -> None:
        await _deliver_local_ws(session_id, event)
        agent_channel.publish_webrtc_event(session_id, event)

    def _sessions_store() -> dict[str, dict[str, Any]]:
        return app.state.__dict__.setdefault("webrtc_sessions", {})

    # ------------------------------------------------------------------
    # 1. Device Registry (/api/v1/devices)
    # ------------------------------------------------------------------
    @app.get("/api/v1/devices")
    def v1_list_devices(
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        tenant = resolve_tenant(None, x_admin_token, x_session_token, authorization) if resolve_tenant is not None else "default"
        rows = conn.execute(
            "SELECT id, name, hostname, os, tenant, status, last_seen, created_at, revoked FROM devices WHERE revoked=0 AND tenant=? ORDER BY created_at DESC",
            (tenant,),
        ).fetchall()
        devices = []
        for r in rows:
            d = dict(r)
            meta = (getattr(app.state, "device_live_meta", {}) or {}).get(d["id"]) or {}
            d["ip_address"] = meta.get("ip_address", "")
            d["human_takeover_active"] = is_device_human_takeover_active(d["id"])
            devices.append(d)
        return {"devices": devices, "count": len(devices)}

    @app.get("/api/v1/devices/{device_id}")
    def v1_get_device(
        device_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        if device_id == "local":
            from .. import diagnostics

            info = diagnostics.system_info()
            return {
                "id": "local",
                "name": info.get("hostname", "local"),
                "hostname": info.get("hostname", "local"),
                "os": f"{info.get('system', 'Windows')} {info.get('release', '')}".strip(),
                "status": "online",
                "agent_version": "1.0.0",
                "human_takeover_active": is_device_human_takeover_active("local"),
                "policy": get_effective_device_policy("local"),
            }
        row = conn.execute("SELECT * FROM devices WHERE id=? AND revoked=0", (device_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Device not found.")
        if require_row_tenant is not None:
            require_row_tenant(row, x_admin_token, x_session_token, authorization)
        d = dict(row)
        d.pop("token_hash", None)
        d["human_takeover_active"] = is_device_human_takeover_active(device_id)
        d["effective_policy"] = get_effective_device_policy(row)
        return d

    @app.get("/api/v1/devices/{device_id}/status")
    def v1_get_device_status(
        device_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        if device_id == "local":
            from .. import diagnostics
            from ..screen_capture import get_monitors

            res = diagnostics.resource_usage()
            sys_info = diagnostics.system_info()
            return {
                "device_id": "local",
                "status": "online",
                "hostname": sys_info.get("hostname", "local"),
                "windows_version": f"{sys_info.get('system', '')} {sys_info.get('release', '')}".strip(),
                "agent_version": "1.0.0",
                "cpu_percent": res.get("cpu_percent", 0.0),
                "memory_percent": res.get("memory_percent", 0.0),
                "disk_percent": res.get("disk_percent", 0.0),
                "monitors": get_monitors(),
                "human_takeover_active": is_device_human_takeover_active("local"),
            }

        row = conn.execute("SELECT * FROM devices WHERE id=? AND revoked=0", (device_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Device not found.")
        telem = conn.execute(
            "SELECT cpu_percent, memory_percent, disk_percent, recorded_at FROM telemetry WHERE device_id=? ORDER BY recorded_at DESC LIMIT 1",
            (device_id,),
        ).fetchone()
        meta = (getattr(app.state, "device_live_meta", {}) or {}).get(device_id) or {}
        return {
            "device_id": row["id"],
            "name": row["name"],
            "hostname": row["hostname"],
            "windows_version": row["os"],
            "status": row["status"],
            "last_seen": row["last_seen"],
            "agent_version": meta.get("agent_version", "2.0.0"),
            "active_user": meta.get("active_user", "Interactive User"),
            "ip_address": meta.get("ip_address", ""),
            "cpu_percent": telem["cpu_percent"] if telem else 0.0,
            "memory_percent": telem["memory_percent"] if telem else 0.0,
            "disk_percent": telem["disk_percent"] if telem else 0.0,
            "human_takeover_active": is_device_human_takeover_active(device_id),
        }

    @app.get("/api/v1/devices/{device_id}/monitors")
    def v1_get_device_monitors(
        device_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        if device_id == "local":
            from ..screen_capture import get_monitors

            mons = get_monitors()
            return {"device_id": "local", "monitors": mons, "count": len(mons)}
        row = conn.execute("SELECT id FROM devices WHERE id=? AND revoked=0", (device_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Device not found.")
        meta = (getattr(app.state, "device_live_meta", {}) or {}).get(device_id) or {}
        mons = meta.get("monitors") or [{"index": 0, "name": "Display 1 (Primary)", "width": 1920, "height": 1080, "is_primary": True}]
        return {"device_id": device_id, "monitors": mons, "count": len(mons)}

    def _ensure_v1_device_exists(device_id: str) -> dict[str, Any] | None:
        if device_id == "local":
            return None
        row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Device not found.")
        if int(row["revoked"] or 0):
            raise HTTPException(status_code=403, detail="Device is revoked.")
        return dict(row)

    @app.get("/api/v1/devices/{device_id}/ui-elements")
    def v1_get_device_ui_elements(
        device_id: str,
        include_controls: bool = True,
        max_elements: int = 25,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        _ensure_v1_device_exists(device_id)
        from .. import tools

        return tools.desktop_get_ui_elements(include_controls=include_controls, max_elements=max_elements)

    @app.get("/api/v1/devices/{device_id}/files")
    def v1_list_device_files(
        device_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        _ensure_v1_device_exists(device_id)
        from .. import tools

        files = tools.desktop_list_transfers()
        return {"device_id": device_id, "files": files, "count": len(files)}

    @app.post("/api/v1/devices/{device_id}/files/upload")
    def v1_upload_device_file(
        device_id: str,
        body: dict = Body(...),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("operator", x_admin_token, x_session_token, authorization)
        from . import plane_state as _ps

        if _ps.is_emergency_stop(conn, app.state):
            raise HTTPException(status_code=403, detail="Emergency stop is active; file uploads are disabled.")
        _ensure_v1_device_exists(device_id)
        filename = str(body.get("filename") or f"upload_{int(time.time())}.bin")
        content_b64 = str(body.get("content_b64") or "")
        expected_sha = str(body.get("sha256") or "")
        target_dir = str(body.get("target_dir") or "")

        from .. import tools

        tid = f"rest_{uuid.uuid4().hex[:8]}"
        try:
            raw_data = base64.b64decode(content_b64)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 payload: {exc}")

        init_res = tools.desktop_handle_file_start(tid, filename, len(raw_data), 1, target_dir)
        if not init_res.get("ok"):
            raise HTTPException(status_code=500, detail=init_res.get("error", "Init failed"))

        chunk_res = tools.desktop_handle_file_chunk(tid, 0, content_b64)
        if not chunk_res.get("ok"):
            raise HTTPException(status_code=500, detail=chunk_res.get("error", "Write failed"))

        fin_res = tools.desktop_handle_file_end(tid, expected_sha)
        if not fin_res.get("ok"):
            raise HTTPException(status_code=400, detail=fin_res.get("error", "Finalize failed"))
        return fin_res

    @app.get("/api/v1/devices/{device_id}/files/download")
    def v1_download_device_file(
        device_id: str,
        path: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        _ensure_v1_device_exists(device_id)
        from .. import tools

        meta = tools.desktop_prepare_file_download(path)
        if not meta.get("ok"):
            raise HTTPException(status_code=404, detail=meta.get("error", "File not found"))
        target_path = Path(meta["path"])
        raw = target_path.read_bytes()
        b64 = base64.b64encode(raw).decode("ascii")
        return {
            "name": meta["name"],
            "size": meta["size"],
            "sha256": meta["sha256"],
            "content_b64": b64,
        }

    # ------------------------------------------------------------------
    # 2. Agent Gateway (/api/v1/agents/{device_id}/heartbeat)
    # ------------------------------------------------------------------
    @app.post("/api/v1/agents/{device_id}/heartbeat")
    def v1_agent_heartbeat(
        device_id: str,
        request: Request,
        body: dict = Body(default={}),
        x_device_token: str | None = Header(default=None),
        x_client_cert_fingerprint: str | None = Header(default=None),
        x_ssl_client_fingerprint: str | None = Header(default=None),
    ):
        row = device_row(x_device_token)
        if row["id"] != device_id:
            raise HTTPException(status_code=403, detail="Device token does not match device_id.")
        from . import device_mtls as _dmtls

        _dmtls.require_device_mtls(conn, row["id"], _dmtls.extract_request_fingerprint(request, x_client_cert_fingerprint=x_client_cert_fingerprint, x_ssl_client_fingerprint=x_ssl_client_fingerprint))
        now_ts = dbmod.now()
        hostname = (body.get("hostname") or row["hostname"] or "").strip()
        os_val = (body.get("os") or row["os"] or "").strip()
        conn.execute(
            "UPDATE devices SET status='online', last_seen=?, hostname=?, os=? WHERE id=?",
            (now_ts, hostname, os_val, device_id),
        )
        metrics = body.get("metrics") if isinstance(body.get("metrics"), dict) else body
        if isinstance(metrics, dict) and any(k in metrics for k in ("cpu_percent", "memory_percent", "disk_percent")):
            conn.execute(
                "INSERT INTO telemetry (device_id, tenant, cpu_percent, memory_percent, disk_percent, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    device_id,
                    row["tenant"],
                    metrics.get("cpu_percent"),
                    metrics.get("memory_percent"),
                    metrics.get("disk_percent"),
                    now_ts,
                ),
            )
        conn.commit()
        meta_store = getattr(app.state, "device_live_meta", None)
        if isinstance(meta_store, dict):
            entry = dict(meta_store.get(device_id) or {})
            for k in ("active_user", "agent_version", "memory_total_gb", "disk_total_gb", "uptime_hours"):
                if body.get(k) is not None:
                    entry[k] = body[k]
                elif isinstance(metrics, dict) and metrics.get(k) is not None:
                    entry[k] = metrics[k]
            meta_store[device_id] = entry
        from . import plane_state as _ps

        return {
            "device_id": device_id,
            "status": "online",
            "emergency_stop": _ps.is_emergency_stop(conn, app.state),
            "human_takeover_active": is_device_human_takeover_active(device_id),
            "token_expires_at": row["token_expires_at"],
        }

    # ------------------------------------------------------------------
    # 3. Session Manager & WebRTC Signaling (/api/v1/sessions)
    # ------------------------------------------------------------------
    @app.get("/api/v1/sessions")
    def v1_list_sessions(
        device_id: str | None = None,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        out = []
        for sess in _sessions_store().values():
            if device_id and sess.get("device_id") != device_id:
                continue
            out.append(format_session_v1(sess))
        return {"sessions": out, "count": len(out)}

    @app.post("/api/v1/sessions")
    def v1_create_session(
        body: CreateSessionV1In,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        mode = body.mode if body.mode in VALID_SESSION_MODES else "ai_assisted"
        raw_transport = (body.transport or "webrtc").strip().lower()
        requested_transport = raw_transport if raw_transport in VALID_TRANSPORTS else "webrtc"
        codec = body.codec.upper() if body.codec.upper() in VALID_VIDEO_CODECS else "H264"
        even_w = max(120, (int(body.width) // 2) * 2)
        even_h = max(120, (int(body.height) // 2) * 2)
        bitrate_kbps = max(250, min(50000, int(body.bitrate_kbps)))

        import platform as _platform

        from . import desktop_capabilities as desktop_capabilitiesmod

        # Reject unsupported OS before creating a session or queueing stream tasks.
        dev_row = None
        raw_caps: Any = None
        if body.device_id == "local":
            device_os = _platform.system()
            raw_caps = desktop_capabilitiesmod.probe_local_capabilities()
        else:
            dev_row = conn.execute("SELECT * FROM devices WHERE id=? AND revoked=0", (body.device_id,)).fetchone()
            if dev_row is None:
                raise HTTPException(status_code=404, detail="Device not found.")
            try:
                device_os = dev_row["os"]
            except (KeyError, IndexError, TypeError):
                device_os = None
            if device_os is None and hasattr(dev_row, "keys"):
                device_os = dict(dev_row).get("os")
            try:
                raw_caps = dev_row["capabilities_json"]
            except Exception:
                raw_caps = None

        discovery = desktop_capabilitiesmod.normalize_agent_capabilities(raw_caps, device_os)
        fallback_chain = list(discovery.get("transports") or ["screen_relay", "jpeg"])

        # Negotiate transport when "auto" is requested
        if requested_transport == "auto":
            transport = str(discovery.get("recommended_transport") or (fallback_chain[0] if fallback_chain else "screen_relay"))
        else:
            transport = requested_transport

        max_fps = 120 if transport == "screen_relay" else 60
        fps = max(1, min(max_fps, int(body.fps)))

        if transport in ("screen_relay", "jpeg"):
            family = desktop_capabilitiesmod.normalize_platform_family(device_os)
            if family not in ("Windows", "Linux", "Darwin"):
                audit(
                    actor,
                    body.device_id,
                    "v1_create_session",
                    {"mode": mode, "transport": transport, "device_os": device_os},
                    "denied",
                )
                raise HTTPException(
                    status_code=400,
                    detail=f"Desktop streaming ({transport}) unavailable for unknown platform {device_os or 'unknown'}.",
                )
        else:
            gate = desktop_capabilitiesmod.stream_gate_for_os(device_os)
            if not gate.get("allowed") or not desktop_capabilitiesmod.platform_supports_webrtc_desktop_stream(device_os):
                detail = (
                    f"WebRTC desktop stream unavailable for platform "
                    f"{gate.get('platform') or device_os or 'unknown'}: {gate.get('detail') or gate.get('reason')}. "
                    "Live Desktop streaming is supported on Windows desktop hosts only."
                )
                audit(
                    actor,
                    body.device_id,
                    "v1_create_session",
                    {"mode": mode, "gate": gate, "device_os": device_os},
                    "denied",
                )
                raise HTTPException(status_code=400, detail=detail)

        # Enforce SaaS tenant concurrent stream quota when configured for the device's tenant
        dev_tenant = str(dev_row["tenant"] if (dev_row is not None and "tenant" in dev_row.keys()) else "default")
        try:
            from . import tenancy as tenancymod

            t_row = conn.execute("SELECT 1 FROM settings WHERE key=?", (f"tenant.config.{dev_tenant}",)).fetchone()
            if t_row is not None:
                tenancymod.check_tenant_quota(conn, dev_tenant, "streams", app_state=app.state)
        except HTTPException:
            raise
        except Exception:
            pass

        eff_policy = get_effective_device_policy(body.device_id)
        if body.device_id == "local":
            eff_policy = {**eff_policy, "desktop_enabled": True}
        permissions = derive_session_permissions(mode, eff_policy)

        takeover = mode == "human_control"
        set_device_human_takeover(body.device_id, takeover, actor=actor, conn=conn)

        session_id = f"session_{uuid.uuid4().hex[:10]}"
        protocol = "nsl1" if transport == "screen_relay" else ("http_jpeg" if transport == "jpeg" else "webrtc")
        sess = {
            "id": session_id,
            "session_id": session_id,
            "device_id": body.device_id,
            "user_id": actor,
            "mode": mode,
            "transport": transport,
            "requested_transport": requested_transport,
            "fallback_chain": fallback_chain,
            "failover_history": [],
            "protocol": protocol,
            "video": {
                "codec": codec,
                "width": even_w,
                "height": even_h,
                "fps": fps,
                "bitrate_kbps": bitrate_kbps,
            },
            "permissions": permissions,
            "human_takeover_active": takeover,
            "status": "streaming" if transport == "jpeg" else "waiting",
            "offer": None,
            "answer": None,
            "agent_candidates": [],
            "viewer_candidates": [],
            "created_at": time.time(),
            "scale": body.scale,
            "fps": fps,
            "bitrate_kbps": bitrate_kbps,
            "monitor_index": body.monitor_index,
            "error": None,
        }
        save_webrtc_session_db(conn, app.state, sess)
        audit(
            actor,
            body.device_id,
            "v1_create_session",
            {
                "session_id": session_id,
                "mode": mode,
                "transport": transport,
                "requested_transport": requested_transport,
                "codec": codec,
                "fps": fps,
            },
            "allowed",
        )

        if transport == "jpeg":
            pass
        elif body.device_id == "local":
            try:
                if transport == "screen_relay":
                    from .. import screen_relay as screen_relay_mod

                    screen_relay_mod.start_relay_session(
                        session_id,
                        fps=fps,
                        scale=body.scale,
                        bitrate_kbps=bitrate_kbps,
                        monitor_index=int(body.monitor_index or 0),
                        on_binary_frame=lambda b, _sid=session_id: _emit_binary_from_thread(_sid, b),
                        on_json_event=lambda ev, _sid=session_id: _emit_json_from_thread(_sid, ev),
                    )
                    sess["status"] = "streaming"
                else:
                    webrtc_stream.start_stream(
                        session_id,
                        webrtc_stream.DictSignaling(sess),
                        scale=body.scale,
                        fps=fps,
                        monitor_index=body.monitor_index,
                        bitrate_kbps=bitrate_kbps,
                    )
            except Exception as exc:
                sess["status"] = "error"
                sess["error"] = str(exc)
            save_webrtc_session_db(conn, app.state, sess)
        else:
            # The stream serves a session a human operator just created:
            # route through task_service.create_task with human_initiated=True
            # so e-stop, tenant scoping, task events, and audit are unified.
            args = {
                "session_id": session_id,
                "scale": body.scale,
                "fps": fps,
                "monitor_index": body.monitor_index,
                "bitrate_kbps": bitrate_kbps,
            }
            stream_tool = "start_screen_relay_stream" if transport == "screen_relay" else "start_webrtc_stream"
            task_service_mod.create_task(
                conn,
                actor=actor,
                role="operator",
                tenant=dev_row["tenant"],
                device_id=body.device_id,
                tool=stream_tool,
                args=args,
                human_initiated=True,
                preauthorized_stream=True,
                device_row=dev_row,
                get_effective_device_policy=get_effective_device_policy,
                notify=lambda _d, _t: notify_tasks(),
                audit_fn=audit,
            )

        return format_session_v1(sess)

    # Wave 5C: literal route MUST be registered before the
    # "/api/v1/sessions/{session_id}" parameter route below — Starlette
    # matches in registration order, so the parameter route otherwise
    # swallows "ice-servers" as a session id and returns 404
    # "Session not found." (verified live on staging + locally).
    @app.get("/api/v1/sessions/ice-servers")
    def v1_get_ice_servers(
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        return {"ice_servers": webrtc_stream.get_configured_ice_servers()}

    @app.get("/api/v1/sessions/{session_id}")
    def v1_get_session(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        dev_id = str(sess.get("device_id") or "")
        if dev_id and dev_id != "local" and require_row_tenant is not None:
            dev_row = conn.execute("SELECT tenant FROM devices WHERE id=?", (dev_id,)).fetchone()
            if dev_row is not None:
                require_row_tenant(dev_row, x_admin_token, x_session_token, authorization)
        return format_session_v1(sess)

    @app.post("/api/v1/sessions/{session_id}/live-vision")
    def v1_start_live_vision(
        session_id: str,
        body: LiveVisionStartIn,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        require_role("operator", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Screen session not found.")
        device_id = str(sess.get("device_id") or "local")
        if device_id != "local" and require_row_tenant is not None:
            dev_row = conn.execute("SELECT tenant FROM devices WHERE id=?", (device_id,)).fetchone()
            if dev_row is not None:
                require_row_tenant(dev_row, x_admin_token, x_session_token, authorization)
        if str(sess.get("transport") or "") != "screen_relay":
            raise HTTPException(
                status_code=409,
                detail="Live model analysis currently requires a screen_relay session (H.264/NSL1).",
            )
        row = conn.execute("SELECT value FROM settings WHERE key='ai_gemini_key'").fetchone()
        api_key = (str(row["value"]) if row and row["value"] else "") or os.environ.get("AI_BRIDGE_GEMINI_API_KEY", "") or os.environ.get("GEMINI_API_KEY", "")
        if not api_key:
            # 428 Precondition Required: this is a missing-capability state the
            # operator must resolve, not a bad request from the caller. The old
            # 409 told a viewer to "Connect a Gemini API key" with no machine
            # signal, so the dashboard rendered it as a generic failure.
            raise HTTPException(
                status_code=428,
                detail={
                    "code": "gemini_key_missing",
                    "message": "Live screen analysis needs a Gemini API key. Add one in AI providers.",
                    "remediation": "POST /api/settings/ai with provider=gemini, or set AI_BRIDGE_GEMINI_API_KEY.",
                },
            )
        from . import live_vision

        try:
            result = live_vision.start(session_id, api_key, body.instruction)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        audit(actor, device_id, "start_live_screen_analysis", {"session_id": session_id, "provider": "gemini"}, "allowed")
        return result

    @app.get("/api/v1/sessions/{session_id}/live-vision")
    def v1_get_live_vision(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Screen session not found.")
        device_id = str(sess.get("device_id") or "")
        if device_id and device_id != "local" and require_row_tenant is not None:
            dev_row = conn.execute("SELECT tenant FROM devices WHERE id=?", (device_id,)).fetchone()
            if dev_row is not None:
                require_row_tenant(dev_row, x_admin_token, x_session_token, authorization)
        from . import live_vision

        return live_vision.status(session_id)

    @app.delete("/api/v1/sessions/{session_id}/live-vision")
    def v1_stop_live_vision(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        require_role("operator", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Screen session not found.")
        device_id = str(sess.get("device_id") or "")
        if device_id and device_id != "local" and require_row_tenant is not None:
            dev_row = conn.execute("SELECT tenant FROM devices WHERE id=?", (device_id,)).fetchone()
            if dev_row is not None:
                require_row_tenant(dev_row, x_admin_token, x_session_token, authorization)
        from . import live_vision

        result = live_vision.stop(session_id)
        audit(actor, str(sess.get("device_id") or "local"), "stop_live_screen_analysis", {"session_id": session_id}, "allowed")
        return result

    @app.post("/api/v1/sessions/{session_id}/mode")
    @app.patch("/api/v1/sessions/{session_id}/mode")
    async def v1_update_session_mode(
        session_id: str,
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        req_mode = str(body.get("mode") or "")
        if req_mode not in VALID_SESSION_MODES:
            raise HTTPException(status_code=400, detail=f"Invalid mode '{req_mode}'. Must be one of {sorted(VALID_SESSION_MODES)}.")

        device_id = str(sess.get("device_id") or "local")
        eff_policy = get_effective_device_policy(device_id)
        if device_id == "local":
            eff_policy = {**eff_policy, "desktop_enabled": True}

        sess["mode"] = req_mode
        sess["permissions"] = derive_session_permissions(req_mode, eff_policy)

        raw_takeover = body.get("human_takeover_active")
        if raw_takeover is None:
            raw_takeover = body.get("human_takeover")
        takeover = raw_takeover if raw_takeover is not None else (req_mode == "human_control")
        sess["human_takeover_active"] = bool(takeover)
        set_device_human_takeover(device_id, bool(takeover), actor=actor, session_id=session_id, conn=conn)
        save_webrtc_session_db(conn, app.state, sess)

        if req_mode == "view_only":
            webrtc_stream.release_all_held_keys()

        audit(
            actor,
            device_id,
            "v1_update_session_mode",
            {"session_id": session_id, "mode": req_mode, "human_takeover_active": bool(takeover)},
            "allowed",
        )
        formatted = format_session_v1(sess)
        await _broadcast_ws(session_id, {"type": "session_updated", "session": formatted})
        return formatted

    @app.patch("/api/v1/sessions/{session_id}/quality")
    async def v1_update_session_quality(
        session_id: str,
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        req_kbps = body.get("bitrate_kbps")
        req_fps = body.get("fps")
        req_mon = body.get("monitor_index")
        video = sess.setdefault("video", {})
        if req_kbps is not None:
            video["bitrate_kbps"] = max(500, min(40000, int(req_kbps)))
        if req_fps is not None:
            video["fps"] = max(10, min(120, int(req_fps)))
        if req_mon is not None:
            video["monitor_index"] = int(req_mon)
        save_webrtc_session_db(conn, app.state, sess)
        try:
            from .. import screen_relay as screen_relay_mod

            local_relay = screen_relay_mod.get_relay_session(session_id)
            if local_relay is not None:
                local_relay.update_quality(
                    fps=video.get("fps"),
                    bitrate_kbps=video.get("bitrate_kbps"),
                    monitor_index=video.get("monitor_index"),
                )
        except Exception:
            pass
        await _broadcast_ws(session_id, {"type": "quality_updated", "video": video})
        return {"ok": True, "session_id": session_id, "video": video}

    @app.post("/api/v1/sessions/{session_id}/clipboard")
    async def v1_session_clipboard(
        session_id: str,
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor = require_role("operator", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        owner = str(sess.get("user_id") or "")
        if owner and actor != "admin-token" and owner != actor:
            require_role("admin", x_admin_token, x_session_token, authorization)
        perms = sess.get("permissions") or {}
        action = str(body.get("action") or "get").lower()
        if action != "get" and not perms.get("clipboard_sync", False):
            raise HTTPException(status_code=403, detail="Clipboard synchronization is disabled for this session.")
        from . import plane_state as _ps

        if action != "get" and _ps.is_emergency_stop(conn, app.state):
            raise HTTPException(status_code=403, detail="Emergency stop is active; clipboard write denied.")
        from .. import screen_relay as screen_relay_mod
        from .. import tools

        local_relay = screen_relay_mod.get_relay_session(session_id)
        dev_id = str(sess.get("device_id") or "local")
        if action == "get":
            if local_relay is not None:
                return {"ok": True, "action": "get", "text": local_relay.get_clipboard_text()}
            if dev_id != "local":
                await _broadcast_ws(session_id, {"type": "clipboard_get", "_target_role": "agent"})
                return {"ok": True, "action": "get", "queued": True, "text": ""}
            res = tools.get_clipboard()
            return {"ok": True, "action": "get", "text": res.get("text", "")}
        text = str(body.get("text") or "")[:65536]
        if local_relay is not None:
            local_relay.set_clipboard_text(text)
            return {"ok": True, "action": "set", "length": len(text)}
        if dev_id != "local":
            await _broadcast_ws(session_id, {"type": "clipboard_set", "text": text, "_target_role": "agent"})
            return {"ok": True, "action": "set", "length": len(text), "relayed": True}
        tools.set_clipboard(text=text, paste=bool(body.get("paste", False)), approval_granted=True)
        return {"ok": True, "action": "set", "length": len(text)}

    @app.post("/api/v1/sessions/{session_id}/terminate")
    async def v1_terminate_session(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor = require_role("operator", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        owner = str(sess.get("user_id") or "")
        if owner and actor != "admin-token" and owner != actor:
            require_role("admin", x_admin_token, x_session_token, authorization)
        sess["status"] = "ended"
        save_webrtc_session_db(conn, app.state, sess)
        device_id = str(sess.get("device_id") or "local")
        try:
            from . import live_vision

            live_vision.stop(session_id)
        except Exception:
            pass
        set_device_human_takeover(device_id, False, actor=actor, session_id=session_id, conn=conn)
        webrtc_stream.stop_stream(session_id)
        try:
            from .. import screen_relay as screen_relay_mod

            screen_relay_mod.stop_relay_session(session_id)
        except Exception:
            pass
        ws_latest_idr.pop(session_id, None)
        ws_last_idr_req_mono.pop(session_id, None)
        agent_channel.clear_cached_nsl1_keyframe(session_id)
        audit(actor, device_id, "v1_terminate_session", {"session_id": session_id}, "allowed")
        await _broadcast_ws(session_id, {"type": "session_terminated", "session_id": session_id})
        return format_session_v1(sess)

    @app.post("/api/v1/sessions/{session_id}/failover")
    async def v1_failover_session_transport(
        session_id: str,
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        """Pillar 8: Seamlessly fail over an active desktop session to the next transport in its fallback chain."""
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        current_transport = str(sess.get("transport") or "webrtc")
        chain = list(sess.get("fallback_chain") or ["webrtc", "screen_relay", "jpeg"])
        target_transport = str((body or {}).get("target_transport") or "").strip().lower()
        reason = str((body or {}).get("reason") or "automatic_transport_failover").strip()[:200]

        if not target_transport:
            if current_transport in chain:
                idx = chain.index(current_transport)
                target_transport = chain[idx + 1] if idx + 1 < len(chain) else "jpeg"
            elif current_transport == "webrtc":
                target_transport = "screen_relay"
            else:
                target_transport = "jpeg"

        if target_transport not in {"webrtc", "screen_relay", "jpeg"}:
            raise HTTPException(status_code=400, detail=f"Unsupported failover transport '{target_transport}'.")

        device_id = str(sess.get("device_id") or "local")
        # Stop previous local stream if applicable
        if current_transport == "webrtc":
            try:
                webrtc_stream.stop_stream(session_id)
            except Exception:
                pass
        elif current_transport == "screen_relay":
            try:
                from .. import screen_relay as screen_relay_mod

                screen_relay_mod.stop_relay_session(session_id)
            except Exception:
                pass

        sess["transport"] = target_transport
        sess["protocol"] = "nsl1" if target_transport == "screen_relay" else ("http_jpeg" if target_transport == "jpeg" else "webrtc")
        sess["status"] = "streaming" if target_transport in ("screen_relay", "jpeg") else "waiting"
        sess["error"] = None
        history = list(sess.get("failover_history") or [])
        history.append({
            "from_transport": current_transport,
            "to_transport": target_transport,
            "reason": reason,
            "timestamp": time.time(),
        })
        sess["failover_history"] = history

        fps = int(sess.get("fps") or 30)
        scale = float(sess.get("scale") or 1.0)
        bitrate_kbps = int(sess.get("bitrate_kbps") or 4500)
        monitor_index = int(sess.get("monitor_index") or 0)

        if device_id == "local":
            if target_transport == "screen_relay":
                try:
                    from .. import screen_relay as screen_relay_mod

                    screen_relay_mod.start_relay_session(
                        session_id,
                        fps=fps,
                        scale=scale,
                        bitrate_kbps=bitrate_kbps,
                        monitor_index=monitor_index,
                        on_binary_frame=lambda b, _sid=session_id: _emit_binary_from_thread(_sid, b),
                        on_json_event=lambda ev, _sid=session_id: _emit_json_from_thread(_sid, ev),
                    )
                    sess["status"] = "streaming"
                except Exception as exc:
                    sess["status"] = "error"
                    sess["error"] = str(exc)
        elif target_transport in ("screen_relay", "webrtc"):
            dev_row = conn.execute("SELECT * FROM devices WHERE id=? AND revoked=0", (device_id,)).fetchone()
            if dev_row is not None:
                stream_tool = "start_screen_relay_stream" if target_transport == "screen_relay" else "start_webrtc_stream"
                task_service_mod.create_task(
                    conn,
                    actor=actor,
                    role="operator",
                    tenant=dev_row["tenant"],
                    device_id=device_id,
                    tool=stream_tool,
                    args={
                        "session_id": session_id,
                        "scale": scale,
                        "fps": fps,
                        "monitor_index": monitor_index,
                        "bitrate_kbps": bitrate_kbps,
                    },
                    human_initiated=True,
                    preauthorized_stream=True,
                    device_row=dev_row,
                    get_effective_device_policy=get_effective_device_policy,
                    notify=lambda _d, _t: notify_tasks(),
                    audit_fn=audit,
                )

        save_webrtc_session_db(conn, app.state, sess)
        audit(
            actor,
            device_id,
            "v1_failover_session",
            {"session_id": session_id, "from": current_transport, "to": target_transport, "reason": reason},
            "allowed",
        )
        formatted = format_session_v1(sess)
        await _broadcast_ws(session_id, {"type": "transport_failover", "session": formatted})
        return formatted

    @app.post("/api/v1/sessions/{session_id}/offer")
    async def v1_post_offer(
        session_id: str,
        request: Request,
        body: dict = Body(default={}),
        x_device_token: str | None = Header(default=None),
        x_client_cert_fingerprint: str | None = Header(default=None),
        x_ssl_client_fingerprint: str | None = Header(default=None),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        if x_device_token:
            row = device_row(x_device_token)
            from . import device_mtls as _dmtls

            _dmtls.require_device_mtls(
                conn, row["id"], _dmtls.extract_request_fingerprint(request, x_client_cert_fingerprint=x_client_cert_fingerprint, x_ssl_client_fingerprint=x_ssl_client_fingerprint)
            )
        else:
            require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        sess["offer"] = {"sdp": body.get("sdp"), "type": body.get("type", "offer")}
        sess["status"] = "offered"
        save_webrtc_session_db(conn, app.state, sess)
        await _broadcast_ws(session_id, {"type": "offer", "offer": sess["offer"]})
        return {"ok": True, "session_id": session_id, "status": sess["status"]}

    @app.post("/api/v1/sessions/{session_id}/answer")
    async def v1_post_answer(
        session_id: str,
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        sess["answer"] = {"sdp": body.get("sdp"), "type": body.get("type", "answer")}
        sess["status"] = "answered"
        save_webrtc_session_db(conn, app.state, sess)
        await _broadcast_ws(session_id, {"type": "answer", "answer": sess["answer"]})
        return {"ok": True, "session_id": session_id, "status": sess["status"]}

    @app.post("/api/v1/sessions/{session_id}/ice")
    async def v1_post_ice(
        session_id: str,
        request: Request,
        body: dict = Body(default={}),
        x_device_token: str | None = Header(default=None),
        x_client_cert_fingerprint: str | None = Header(default=None),
        x_ssl_client_fingerprint: str | None = Header(default=None),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        from_side = str(body.get("from") or ("agent" if x_device_token else "viewer")).lower()
        if x_device_token:
            row = device_row(x_device_token)
            from . import device_mtls as _dmtls

            _dmtls.require_device_mtls(
                conn, row["id"], _dmtls.extract_request_fingerprint(request, x_client_cert_fingerprint=x_client_cert_fingerprint, x_ssl_client_fingerprint=x_ssl_client_fingerprint)
            )
        else:
            require_role("viewer", x_admin_token, x_session_token, authorization)
        sess = load_webrtc_session_db(conn, app.state, session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="Session not found.")
        cand = body.get("candidate")
        if cand:
            if from_side == "agent":
                sess.setdefault("agent_candidates", []).append(cand)
            else:
                sess.setdefault("viewer_candidates", []).append(cand)
            save_webrtc_session_db(conn, app.state, sess)
            await _broadcast_ws(session_id, {"type": "ice", "from": from_side, "candidate": cand})
        return {"ok": True, "session_id": session_id}

    @app.get("/api/v1/sessions/{session_id}/recording")
    def v1_get_session_recording(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        from .. import tools

        return tools.desktop_get_session_recording(session_id)

    @app.post("/api/v1/sessions/{session_id}/recording/seal")
    def v1_seal_session_recording(
        session_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor, _role = auth_context(x_admin_token, x_session_token, authorization)
        from .. import tools

        res = tools.desktop_seal_session_recording(session_id)
        if res.get("ok"):
            audit(
                actor,
                "local",
                "SESSION_RECORDING_SEALED",
                {
                    "session_id": session_id,
                    "merkle_leaf": res.get("merkle_leaf"),
                    "sha256": res.get("sha256_hash"),
                },
                "allowed",
            )
        return res

    @app.websocket("/api/v1/ws/sessions/{session_id}")
    async def v1_session_websocket(websocket: WebSocket, session_id: str):
        # D-08 / Wave 5A: tokens are accepted ONLY as headers (or as a
        # single-use stream ticket in the URL). The old `?token=`
        # fallback — and the device/admin/session token query params —
        # are removed: a long-lived token in the URL lands in server
        # logs, proxy logs, and browser history. This matches the agent
        # WS route (/api/agent/ws), which has been header-only since
        # Wave 4. Browsers use api.sessionWebSocketUrl(), which mints a
        # ticket; native clients set the X-*-Token headers.
        dev_tok = websocket.headers.get("x-device-token")
        adm_tok = websocket.headers.get("x-admin-token")
        sess_tok = websocket.headers.get("x-session-token")
        auth_hdr = websocket.headers.get("authorization")
        ticket = websocket.query_params.get("ticket")
        try:
            if ticket:
                # D-08: single-use stream ticket (POST /api/stream-ticket).
                # Redeemed here, bound to this session and its device; a
                # replayed, expired, or wrong-device/session ticket closes
                # the socket.
                from . import db as _dbmod

                _sess = load_webrtc_session_db(conn, app.state, session_id)
                if _sess is None:
                    raise HTTPException(status_code=4401, detail="Session not found.")
                _redeemed = _dbmod.redeem_stream_ticket(
                    conn,
                    ticket,
                    device_id=str(_sess.get("device_id") or "local"),
                    session_id=session_id,
                )
                if _redeemed is None:
                    raise HTTPException(status_code=4401, detail="Invalid or expired stream ticket.")
            elif dev_tok:
                _dev_row = device_row(dev_tok)
                _sess = load_webrtc_session_db(conn, app.state, session_id)
                if _sess is None or str(_sess.get("device_id") or "") != str(_dev_row["id"]):
                    raise HTTPException(status_code=4401, detail="Device not authorized for this session.")
                from . import device_mtls as _dmtls

                _dmtls.require_device_mtls(
                    conn,
                    _dev_row["id"],
                    _dmtls.extract_request_fingerprint(
                        None, x_client_cert_fingerprint=websocket.headers.get("x-client-cert-fingerprint"), x_ssl_client_fingerprint=websocket.headers.get("x-ssl-client-fingerprint")
                    ),
                )
            else:
                require_role("viewer", adm_tok, sess_tok, auth_hdr)
                _sess = load_webrtc_session_db(conn, app.state, session_id)
                if _sess is not None:
                    _dev_id = str(_sess.get("device_id") or "")
                    if _dev_id and _dev_id != "local" and require_row_tenant is not None:
                        _dev_row = conn.execute("SELECT tenant FROM devices WHERE id=?", (_dev_id,)).fetchone()
                        if _dev_row is not None:
                            require_row_tenant(_dev_row, adm_tok, sess_tok, auth_hdr)
        except HTTPException:
            await websocket.close(code=4401)
            return

        await websocket.accept()
        try:
            import asyncio

            _cur = asyncio.get_running_loop()
            ws_event_loop["loop"] = _cur
            ws_loops[websocket] = _cur
        except Exception:
            pass
        ws_role = "agent" if dev_tok else "viewer"
        ws_subscribers.setdefault(session_id, set()).add(websocket)
        ws_roles.setdefault(session_id, {})[websocket] = ws_role
        try:
            from .. import screen_relay as screen_relay_mod
            from . import plane_state as _ps

            sess = load_webrtc_session_db(conn, app.state, session_id)
            if sess is not None:
                await websocket.send_json({"type": "session_snapshot", "session": format_session_v1(sess)})
                if ws_role == "viewer":
                    cached_idr = ws_latest_idr.get(session_id) or agent_channel.get_cached_nsl1_keyframe(session_id)
                    if cached_idr:
                        try:
                            await websocket.send_bytes(cached_idr)
                        except Exception:
                            pass
                    local_relay = screen_relay_mod.get_relay_session(session_id)
                    if local_relay is not None:
                        local_relay.request_keyframe()
            while True:
                packet = await websocket.receive()
                if packet.get("type") == "websocket.disconnect":
                    break
                raw_bytes = packet.get("bytes")
                if raw_bytes is not None:
                    data = bytes(raw_bytes)
                    if ws_role == "agent":
                        # Downstream agent -> viewers NSL1 video/cursor/clipboard broadcast across all workers
                        if len(data) >= screen_relay_mod.NSL1_HEADER_SIZE and data[:4] == screen_relay_mod.NSL1_MAGIC:
                            _publish_live_vision_frame(session_id, data)
                            await _broadcast_binary(session_id, data, target_role="viewer")
                        continue

                    # Upstream viewer -> agent/local NSL1 ACK/CONTROL/INPUT
                    try:
                        frame = screen_relay_mod.decode_nsl1_frame(data)
                    except ValueError:
                        await websocket.send_json({"type": "error", "detail": "Invalid NSL1 binary frame."})
                        continue
                    local_relay = screen_relay_mod.get_relay_session(session_id)
                    if frame.msg_type == screen_relay_mod.NSL1_MSG_ACK:
                        if local_relay is not None:
                            local_relay.note_ack(frame.seq, generation=frame.generation, raw_ack=data)
                        else:
                            await _broadcast_binary(session_id, data, target_role="agent")
                        continue
                    if frame.msg_type == screen_relay_mod.NSL1_MSG_CONTROL:
                        if local_relay is not None:
                            local_relay.request_keyframe()
                        else:
                            await _broadcast_binary(session_id, data, target_role="agent")
                        continue
                    if frame.msg_type == screen_relay_mod.NSL1_MSG_INPUT:
                        if _ps.is_emergency_stop(conn, app.state):
                            await websocket.send_json({"type": "input_denied", "reason": "emergency_stop_active"})
                            continue
                        sess = load_webrtc_session_db(conn, app.state, session_id)
                        if sess is None:
                            await websocket.send_json({"type": "input_denied", "reason": "session_not_found"})
                            continue
                        mode_now = str(sess.get("mode") or "view_only").lower()
                        perms_now = sess.get("permissions") or {}
                        if mode_now == "view_only" or not (
                            perms_now.get("control_mouse") or perms_now.get("control_keyboard")
                        ):
                            await websocket.send_json({"type": "input_denied", "reason": "session_is_view_only"})
                            continue
                        # Exclusive control ownership (screen-relay 4003 busy semantics)
                        owner = ws_control_owner.get(session_id)
                        if owner is not None and owner is not websocket and owner in (ws_subscribers.get(session_id) or set()):
                            await websocket.send_json(
                                {
                                    "type": "control_denied",
                                    "code": screen_relay_mod.NSL1_CLOSE_BUSY,
                                    "reason": "busy",
                                }
                            )
                            continue
                        ws_control_owner[session_id] = websocket
                        if local_relay is not None:
                            try:
                                local_relay.handle_binary_input(frame.payload)
                            except Exception as exc:
                                await websocket.send_json({"type": "input_error", "detail": str(exc)})
                        else:
                            await _broadcast_binary(session_id, data, target_role="agent")
                        continue
                    continue

                raw_text = packet.get("text")
                if not raw_text:
                    continue
                msg = json.loads(raw_text)
                mtype = str(msg.get("type") or "").lower()
                sess = load_webrtc_session_db(conn, app.state, session_id)
                if sess is None:
                    await websocket.send_json({"type": "error", "detail": "Session not found."})
                    continue
                if mtype == "answer" and msg.get("answer"):
                    sess["answer"] = msg["answer"]
                    sess["status"] = "answered"
                    save_webrtc_session_db(conn, app.state, sess)
                    await _broadcast_ws(session_id, {"type": "answer", "answer": sess["answer"]})
                elif mtype == "offer" and msg.get("offer"):
                    sess["offer"] = msg["offer"]
                    sess["status"] = "offered"
                    save_webrtc_session_db(conn, app.state, sess)
                    await _broadcast_ws(session_id, {"type": "offer", "offer": sess["offer"]})
                elif mtype == "ice" and msg.get("candidate"):
                    side = str(msg.get("from") or "viewer")
                    if side == "agent":
                        sess.setdefault("agent_candidates", []).append(msg["candidate"])
                    else:
                        sess.setdefault("viewer_candidates", []).append(msg["candidate"])
                    save_webrtc_session_db(conn, app.state, sess)
                    await _broadcast_ws(session_id, {"type": "ice", "from": side, "candidate": msg["candidate"]})
                elif mtype in ("switch_monitor", "set_monitor") and "monitor_index" in msg:
                    req_idx = max(0, int(msg["monitor_index"]))
                    local_relay = screen_relay_mod.get_relay_session(session_id)
                    if local_relay is not None:
                        local_relay.switch_monitor(req_idx)
                        await websocket.send_json({"type": "monitor_switched", "ok": True, "monitor_index": req_idx})
                    else:
                        await _broadcast_ws(session_id, {"type": "switch_monitor", "monitor_index": req_idx, "_target_role": "agent"})
                elif mtype in ("audio_pcm", "audio_status", "clipboard_updated", "monitor_switched") and ws_role == "agent":
                    await _broadcast_ws(session_id, {**msg, "_target_role": "viewer"})
                elif mtype == "clipboard_get" and ws_role == "viewer":
                    local_relay = screen_relay_mod.get_relay_session(session_id)
                    if local_relay is not None:
                        await websocket.send_json({"type": "clipboard_updated", "text": local_relay.get_clipboard_text()})
                    else:
                        await _broadcast_ws(session_id, {"type": "clipboard_get", "_target_role": "agent"})
                elif mtype == "clipboard_set" and ws_role == "viewer":
                    perms_now = sess.get("permissions") or {}
                    mode_now = str(sess.get("mode") or "view_only").lower()
                    if _ps.is_emergency_stop(conn, app.state):
                        await websocket.send_json({"type": "input_denied", "reason": "emergency_stop_active"})
                    elif mode_now == "view_only" or not perms_now.get("clipboard_sync", False):
                        await websocket.send_json({"type": "input_denied", "reason": "clipboard_sync_disabled"})
                    else:
                        text_val = str(msg.get("text") or "")[:65536]
                        local_relay = screen_relay_mod.get_relay_session(session_id)
                        if local_relay is not None:
                            local_relay.set_clipboard_text(text_val)
                        else:
                            await _broadcast_ws(session_id, {"type": "clipboard_set", "text": text_val, "_target_role": "agent"})
                elif mtype == "request_keyframe":
                    local_relay = screen_relay_mod.get_relay_session(session_id)
                    if local_relay is not None:
                        local_relay.request_keyframe()
                    else:
                        await _broadcast_ws(session_id, {"type": "request_keyframe", "_target_role": "agent"})
                elif mtype == "claim_control" and ws_role == "viewer":
                    mode_now = str(sess.get("mode") or "view_only").lower()
                    perms_now = sess.get("permissions") or {}
                    if mode_now == "view_only" or not (perms_now.get("control_mouse") or perms_now.get("control_keyboard")):
                        await websocket.send_json({"type": "control_denied", "code": screen_relay_mod.NSL1_CLOSE_BUSY, "reason": "view_only"})
                    else:
                        prev_owner = ws_control_owner.get(session_id)
                        ws_control_owner[session_id] = websocket
                        if prev_owner is not None and prev_owner is not websocket:
                            try:
                                await prev_owner.send_json(
                                    {"type": "control_revoked", "code": screen_relay_mod.NSL1_CLOSE_TAKEN, "reason": "taken"}
                                )
                            except Exception:
                                pass
                        await websocket.send_json({"type": "control_granted", "ok": True})
                elif mtype == "ping":
                    await websocket.send_json(
                        {
                            "type": "pong",
                            "client_ts_ms": msg.get("client_ts_ms"),
                            "server_ts_ms": round(time.time() * 1000, 2),
                            "session": format_session_v1(sess),
                        }
                    )
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            ws_subscribers.get(session_id, set()).discard(websocket)
            (ws_roles.get(session_id) or {}).pop(websocket, None)
            ws_loops.pop(websocket, None)
            ws_viewer_needs_idr.pop(websocket, None)
            if ws_control_owner.get(session_id) is websocket:
                ws_control_owner.pop(session_id, None)

    # ------------------------------------------------------------------
    # 4. Task Orchestrator (/api/v1/tasks)
    # ------------------------------------------------------------------
    @app.get("/api/v1/tasks")
    def v1_list_tasks(
        device_id: str | None = None,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        tenant = resolve_tenant(None, x_admin_token, x_session_token, authorization) if resolve_tenant is not None else "default"
        if device_id:
            rows = conn.execute(
                "SELECT * FROM tasks WHERE tenant=? AND device_id=? ORDER BY created_at DESC LIMIT 100",
                (tenant, device_id),
            ).fetchall()
        else:
            rows = conn.execute("SELECT * FROM tasks WHERE tenant=? ORDER BY created_at DESC LIMIT 100", (tenant,)).fetchall()
        return {"tasks": [dict(r) for r in rows]}

    @app.post("/api/v1/tasks")
    def v1_create_task(
        body: dict = Body(default={}),
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        actor = require_role("operator", x_admin_token, x_session_token, authorization)
        from . import plane_state as _ps

        if _ps.load_emergency_stop(conn):
            raise HTTPException(status_code=403, detail="Emergency stop is active; tasks cannot be queued.")
        device_id = str(body.get("device_id") or "local")
        tool_name = normalize_tool_name(str(body.get("tool") or ""))
        args = body.get("args") if isinstance(body.get("args"), dict) else {}
        if not tool_name:
            raise HTTPException(status_code=400, detail="tool is required.")
        tier = TOOL_TIERS.get(tool_name)
        if tier is None:
            raise HTTPException(status_code=400, detail=f"Unknown tool: '{tool_name}'.")
        tenant = resolve_tenant(body.get("tenant"), x_admin_token, x_session_token, authorization) if resolve_tenant is not None else str(body.get("tenant") or "default")
        _ensure_v1_device_exists(device_id)
        # R-P0-10: the ONE task-creation service — policy check, approval
        # gate, idempotency, tenant scoping, takeover + durable e-stop.
        # A Tier-3/4 tool without an approval now returns needs_approval
        # instead of silently queueing for execution.
        created = task_service_mod.create_task(
            conn,
            actor=actor,
            role="operator",
            tenant=tenant,
            device_id=device_id,
            tool=tool_name,
            args=args,
            human_initiated=bool(body.get("human_initiated", False)),
            get_effective_device_policy=get_effective_device_policy,
            get_current_policy=get_current_policy,
            notify=notify_tasks,
            audit_fn=audit,
        )
        return {"task_id": created["task_id"], "device_id": device_id, "tool": tool_name, "status": created["status"], "tier": created["tier"], "approval_id": created["approval_id"]}

    @app.get("/api/v1/tasks/{task_id}")
    def v1_get_task(
        task_id: str,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Task not found.")
        if require_row_tenant is not None:
            require_row_tenant(row, x_admin_token, x_session_token, authorization)
        return dict(row)

    # ------------------------------------------------------------------
    # 5. Policy Engine & Audit Service (/api/v1/policies, /api/v1/audit)
    # ------------------------------------------------------------------
    @app.get("/api/v1/policies")
    def v1_get_policies(
        device_id: str | None = None,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        if device_id:
            if device_id != "local" and require_row_tenant is not None:
                _row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
                if _row is None:
                    raise HTTPException(status_code=404, detail="Device not found.")
                require_row_tenant(_row, x_admin_token, x_session_token, authorization)
            return {"device_id": device_id, "policy": get_effective_device_policy(device_id)}
        return {"policy": get_current_policy()}

    @app.get("/api/v1/audit")
    def v1_get_audit(
        limit: int = 100,
        x_admin_token: str | None = Header(default=None),
        x_session_token: str | None = Header(default=None),
        authorization: str | None = Header(default=None),
    ):
        require_role("viewer", x_admin_token, x_session_token, authorization)
        lim = max(1, min(500, int(limit)))
        tenant = resolve_tenant(None, x_admin_token, x_session_token, authorization) if resolve_tenant is not None else "default"
        rows = conn.execute("SELECT * FROM audit WHERE tenant=? ORDER BY id DESC LIMIT ?", (tenant, lim)).fetchall()
        return {"events": [dict(r) for r in rows], "count": len(rows)}
