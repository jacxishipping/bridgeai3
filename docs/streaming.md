# Real-Time Video & Input Streaming (`docs/streaming.md`)

**Updated:** 23 November 2026 · Platforms: [support-matrix.md](./support-matrix.md) · Native WebRTC = **Preview**; interactive desktop **Supported** on Windows.

## 1. Video Pipeline
 Raw 1920x1080 BGRA frames at 30 FPS require ~249 MB/s before compression. AI Bridge compresses desktop frames in real time using H.264 over WebRTC:

```
Windows Desktop
  └── DXGI Desktop Duplication (GPU Texture + Dirty/Move Rects)
        └── NV12 Frame Processing
              └── Media Foundation H.264 Encoder (Hardware NVENC / QSV / AMF or Software Fallback)
                    └── WebRTC Video Track (RTP/SRTP)
                          └── Browser <video> Element
```

### Default Engineering Parameters
| Parameter | Default Value |
| :--- | :--- |
| Resolution | 1920 x 1080 (configurable scale & monitor index) |
| Frame Rate | 30 FPS |
| Codec | H.264 (`profile-level-id=42e01f`, Constrained Baseline / Main) |
| Starting Bitrate | 4.5 Mbps (adaptive 3–6 Mbps range) |
| Keyframe Interval (GOP) | 1–2 seconds (`30–60` frames) |
| Low-Latency Mode | `CODECAPI_AVLowLatencyMode = VARIANT_TRUE` |

## 2. Signaling & NAT Traversal
- **Signaling Endpoints**:
  - `POST /api/v1/sessions` — Creates a session, initializes the WebRTC peer connection, and returns the SDP offer plus configured STUN/TURN servers.
  - `POST /api/v1/sessions/{id}/answer` — Submits the browser's SDP answer.
  - `POST /api/v1/sessions/{id}/ice` — Exchanges trickled ICE candidates.
  - `WS /api/v1/ws/sessions/{id}` — Real-time bidirectional signaling WebSocket for SDP, ICE, mode changes, and telemetry updates.
- **STUN/TURN Configuration** (see `webrtc_stream.get_configured_ice_servers`):
  - `AI_BRIDGE_ICE_SERVERS` — JSON list of `{urls, username?, credential?}` (overrides others when set)
  - `AI_BRIDGE_TURN_URL` / `AI_BRIDGE_TURN_USERNAME` / `AI_BRIDGE_TURN_CREDENTIAL` — explicit TURN
  - Or ephemeral TURN via `AI_BRIDGE_TURN_HOST` + `AI_BRIDGE_TURN_SECRET` (required when `AI_BRIDGE_PROFILE=production`)
  - Default STUN: `stun:stun.l.google.com:19302` when no TURN is configured
  - Direct peer-to-peer media is preferred; TURN relay is used when NAT/firewalls block UDP

## 2b. Desktop audio (F11)
- **Default: off.** Video-only streams until operators opt in (`webrtc_stream.desktop_audio_opt_in`).
- Set `AI_BRIDGE_DESKTOP_AUDIO=1` (or `true`/`yes`) to attach `DesktopAudioTrack`. Prefers WASAPI speaker loopback via optional `soundcard` (`pip install "ai-bridge[webrtc]"`); if loopback cannot open, emits silent s16le PCM so negotiation still succeeds (`desktop_audio.py`, capabilities `capture_implemented` / `probe`).
- Task dispatch defaults to **fps=30** with optional `monitor_index` / `bitrate_kbps` (`dispatch._start_webrtc_from_task`). Canonical session create is `POST /api/v1/sessions` (dashboard Live Desktop). Legacy `POST /api/devices/{id}/desktop/webrtc/session` returns `Deprecation` headers.

## 3. Input Transport (`RTCDataChannel("input")`)
Mouse and keyboard events travel over a dedicated WebRTC DataChannel (`input`) rather than HTTP polling:
- `mouse_move`: `{ "type": "mouse_move", "x": 0.5, "y": 0.5, "normalized": true, "sequence": 1, "timestamp_ms": 1730000000000 }`
- `mouse_button`: `{ "type": "mouse_button", "action": "down" | "up" | "click" | "double_click", "button": "left" | "right" | "middle", "x": 0.5, "y": 0.5, "normalized": true }`
- `mouse_scroll`: `{ "type": "mouse_scroll", "delta_x": 0, "delta_y": -120 }`
- `key_event`: `{ "type": "key_event", "action": "down" | "up", "key": "a", "code": "KeyA" }`
- `release_all_keys`: `{ "type": "release_all_keys" }`

## 4. Stage-by-Stage Latency & Performance Telemetry
Both the native C++ agent and Python WebRTC manager measure stage-level metrics exposed on `/api/v1/sessions/{id}` and rendered in the Dashboard HUD:
- `capture_time_ms`: DXGI frame acquisition latency.
- `encode_queue_time_ms` & `encode_time_ms`: Media Foundation H.264 encoding latency.
- `encoded_frame_size_bytes`: Compressed frame size.
- `dropped_frames`: Frames skipped due to backpressure.
- `rtt_ms`: Round-trip network latency via WebRTC DataChannel `ping`/`pong` and `RTCPeerConnection.getStats()`.

## 5. Managed live screen analysis (Gemini)
AI Bridge can attach a Gemini Live API session to an active `screen_relay` session. The relay remains H.264/NSL1 between the endpoint and control plane; AI Bridge decodes frames and forwards JPEG samples to Gemini. The Live API accepts video as JPEG images at up to 1 FPS, so this is continuous sampled vision rather than forwarding the WebRTC/H.264 bitstream directly.

1. Configure a Gemini API key in the dashboard's AI provider settings (`ai_gemini_key`), or set `AI_BRIDGE_GEMINI_API_KEY` / `GEMINI_API_KEY` on the control plane.
2. Install the frame decoder dependencies on the control plane with `pip install 'ai-bridge[live-vision]'`.
3. Call MCP `start_live_screen_analysis(device_id, instruction)`, using `local` for the control-plane host or an enrolled device ID. The sensitive tool creates a view-only `screen_relay` session and forwards screen frames to Google's Gemini API under the normal approval policy.
4. Call `get_live_screen_analysis(session_id)` with the ID returned from start to retrieve Gemini's latest observation; call `stop_live_screen_analysis(session_id)` to stop analysis and terminate the relay session.

This creates an AI Bridge managed Gemini conversation, separate from any already-open Gemini/ChatGPT/Grok chat. The first implementation supports NSL1 screen-relay sessions; it does not yet attach to WebRTC-only sessions. Configure `AI_BRIDGE_GEMINI_LIVE_MODEL` to override the default Live model.

## 6. Latest screen frame for a local MCP client

Install `ai-bridge[live-vision]` in the Python environment running the stdio MCP server. Create a **view-only** `screen_relay` session in the dashboard, then call `attach_mcp_screen_feed(session_id)` with its ID. Call `get_mcp_screen_frame()` for the latest JPEG, or `get_mcp_screen_frames(count=4, interval_ms=50)` for a bounded temporal burst as multiple MCP image blocks. The burst tool keeps at most 16 recent samples, suppresses visually duplicate frames by default, and supports `roi_x`, `roi_y`, `roi_width`, and `roi_height` for source-pixel region-of-interest crops. Call `detach_mcp_screen_feed()` when finished. Attaching and reading require the normal sensitive desktop-tool policy and approval. The feed is limited to one subscriber per MCP process and expires after five minutes. It disconnects if the session ends or changes mode or transport. Detaching does not terminate the dashboard session.

The Windows agent sends its existing NSL1/H.264 stream to the control plane; the MCP server retains the latest decoded frame and encodes it only when requested, without a fixed sampling delay. Repeated reads of the same frame reuse its JPEG. Images use JPEG quality 85 and at most 1280 pixels on the longest edge; source dimensions are returned so coordinates can be translated. The subscriber rejects frames decoded more than five seconds ago; `decoded_age_ms` measures time since decoding, not capture-to-model latency. This is not a private codec or continuous video input to Copilot: the client must call the frame tool to send an image to the model. The MCP connection and control-plane connection must be appropriately secured.

The dashboard's NSL1 viewer targets 60 FPS. Native capture waits at most 1 ms for desktop changes, reusing its cached frame on an idle screen; the Windows relay loop controls pacing. Actual FPS depends on capture, encoder, network, and viewer throughput, not just the requested FPS setting.

After attaching and reading a frame, call `interact_and_view_screen(..., live_feed=True)` for a combined action and temporal burst. By default it returns up to four samples split across the period immediately before and after the action, with duplicate suppression and a 50 ms sampling interval. Set `include_before=False` for post-action frames only, `frame_count=1` for one frame, or supply the four ROI fields to return crops of the source screen. The tool targets the attached relay's device, maps mouse coordinates from the last full frame to source pixels, and waits for frames decoded after the action's settle period. Each input action and frame read remains independently policy-gated. A missing, stopped, mismatched, or unapproved feed fails explicitly; it does not silently switch to screenshots. Annotations are not supported in this mode. Without `live_feed=True`, the existing action-plus-capture behavior is unchanged.

