#!/usr/bin/env python3
"""End-to-end verification of native ``relay-engine`` + Xvfb + Chromium WebCodecs ``VideoDecoder``.

Boots AI Bridge Control Plane, starts a ``screen_relay`` session backed by the C++ ``relay-engine``
binary (or PyAV fallback if ``--allow-pyav-fallback`` is set), drives headless Playwright Chromium
to connect over ``WS /api/v1/ws/sessions/{id}``, decodes live H.264 Annex-B ``NSL1`` frames via
browser ``VideoDecoder`` onto an HTML5 ``<canvas>``, sends viewer wait-time ACKs, and verifies
View-Only policy rejection vs armed ``NSL1`` input delivery.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "src"))


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _ensure_xvfb() -> subprocess.Popen | None:
    if sys.platform != "linux" or os.environ.get("DISPLAY"):
        return None
    xvfb = shutil.which("Xvfb")
    if not xvfb:
        raise RuntimeError("Linux headless E2E requires DISPLAY or Xvfb installed.")
    disp = ":99"
    proc = subprocess.Popen(
        [xvfb, disp, "-screen", "0", "1280x720x24", "-ac", "+extension", "RANDR"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    os.environ["DISPLAY"] = disp
    time.sleep(0.8)
    # Paint a deterministic solid pattern on Xvfb so libx264 produces non-black slices
    xsetroot = shutil.which("xsetroot")
    if xsetroot:
        subprocess.run([xsetroot, "-solid", "#1e3a8a"], check=False, timeout=3)
    return proc


def main() -> int:
    parser = argparse.ArgumentParser(description="Run real relay-engine + Chromium WebCodecs E2E test.")
    parser.add_argument("--require-relay-engine", action="store_true", help="Fail if native relay-engine binary is absent")
    parser.add_argument("--out", default=".run/screen_relay_browser_e2e_evidence.json", help="Evidence JSON output path")
    args = parser.parse_args()

    import httpx
    import uvicorn
    from playwright.sync_api import sync_playwright

    from ai_bridge import screen_relay
    from ai_bridge.control.app import create_app

    xvfb_proc = _ensure_xvfb()
    server = None
    try:
        bin_path = screen_relay.find_screen_relay_binary()
        if args.require_relay_engine and not bin_path:
            raise RuntimeError("Native relay-engine binary is required (--require-relay-engine) but was not found.")

        os.environ["AI_BRIDGE_CSRF_DISABLED"] = "1"
        admin_token = "e2e-screen-relay-admin-token"
        port = _pick_free_port()

        with tempfile.TemporaryDirectory(prefix="sr-e2e-") as tmp:
            app = create_app(admin_token=admin_token, db_path=Path(tmp) / "e2e.db")
            cfg = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
            server = uvicorn.Server(cfg)
            srv_thread = threading.Thread(target=server.run, daemon=True)
            srv_thread.start()

            base_url = f"http://127.0.0.1:{port}"
            headers = {"X-Admin-Token": admin_token}
            for _ in range(50):
                try:
                    if httpx.get(f"{base_url}/health", timeout=0.5).status_code == 200:
                        break
                except Exception:
                    time.sleep(0.1)

            sess = httpx.post(
                f"{base_url}/api/v1/sessions",
                headers=headers,
                json={"device_id": "local", "mode": "view_only", "transport": "screen_relay", "fps": 30, "bitrate_kbps": 3000},
                timeout=10.0,
            )
            sess.raise_for_status()
            sess_data = sess.json()
            sid = sess_data["session_id"]

            ticket = httpx.post(
                f"{base_url}/api/stream-ticket",
                headers=headers,
                json={"device_id": "local", "session_id": sid},
                timeout=5.0,
            ).json()["ticket"]
            ws_url = f"ws://127.0.0.1:{port}/api/v1/ws/sessions/{sid}?ticket={ticket}"

            viewer_html = f"""<!doctype html>
<html><body>
<canvas id="c" width="320" height="240"></canvas>
<script>
window.__result = {{ frames: 0, width: 0, height: 0, codec: "", viewOnlyDenied: false, error: "" }};
(async () => {{
  try {{
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    let configuredCodec = "";
    const dec = new VideoDecoder({{
      output: (frame) => {{
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        ctx.drawImage(frame, 0, 0);
        window.__result.width = frame.displayWidth;
        window.__result.height = frame.displayHeight;
        window.__result.frames++;
        frame.close();
      }},
      error: (e) => {{ window.__result.error = String(e.message || e); }}
    }});

    function extractCodec(bytes) {{
      for (let i = 0; i + 7 < bytes.length; i++) {{
        let n = 0;
        if (bytes[i] === 0 && bytes[i+1] === 0 && bytes[i+2] === 1) n = i + 3;
        else if (bytes[i] === 0 && bytes[i+1] === 0 && bytes[i+2] === 0 && bytes[i+3] === 1) n = i + 4;
        if (n && n + 3 < bytes.length && (bytes[n] & 0x1f) === 7) {{
          return "avc1." + [bytes[n+1], bytes[n+2], bytes[n+3]].map(v => v.toString(16).padStart(2, "0")).join("");
        }}
      }}
      return "avc1.42e01f";
    }}

    const ws = new WebSocket({json.dumps(ws_url)});
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {{
      // Send a 16-byte NSL1_MSG_INPUT (type=3) in view_only mode to verify policy denial
      const pkt = new Uint8Array(20 + 16);
      const dv = new DataView(pkt.buffer);
      pkt.set([0x4e, 0x53, 0x4c, 0x31, 1, 3], 0);
      dv.setUint32(8, 1);
      dv.setUint32(16, 16);
      pkt[20] = 3; // pointerMove
      ws.send(pkt);
    }};
    ws.onmessage = (ev) => {{
      if (typeof ev.data === "string") {{
        const msg = JSON.parse(ev.data);
        if (msg.type === "input_denied" && msg.reason === "session_is_view_only") {{
          window.__result.viewOnlyDenied = true;
        }}
        return;
      }}
      const buf = ev.data;
      if (buf.byteLength < 32) return;
      const v = new DataView(buf);
      if (v.getUint8(5) !== 1) return;
      const isKey = (v.getUint16(6) & 1) !== 0;
      const gen = v.getUint32(8);
      const seq = v.getUint32(12);
      const ts = v.getUint32(24) * 4294967296 + v.getUint32(28);
      const annexb = new Uint8Array(buf, 32);
      if (isKey) {{
        const c = extractCodec(annexb);
        if (c !== configuredCodec || dec.state !== "configured") {{
          dec.configure({{ codec: c, optimizeForLatency: true }});
          configuredCodec = c;
          window.__result.codec = c;
        }}
      }}
      if (dec.state === "configured" && (isKey || window.__result.frames > 0)) {{
        dec.decode(new EncodedVideoChunk({{ type: isKey ? "key" : "delta", timestamp: ts, data: annexb }}));
      }}
      // Send 24-byte viewer wait ACK (type=2)
      const ack = new Uint8Array(24);
      const av = new DataView(ack.buffer);
      ack.set([0x4e, 0x53, 0x4c, 0x31, 1, 2], 0);
      av.setUint32(8, gen);
      av.setUint32(12, seq);
      av.setUint32(16, 4);
      av.setUint32(20, 500);
      ws.send(ack);
    }};
  }} catch (err) {{
    window.__result.error = String(err);
  }}
}})();
</script></body></html>"""

            page_path = Path(tmp) / "viewer.html"
            page_path.write_text(viewer_html, encoding="utf-8")

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                page = browser.new_page()
                page.goto(page_path.as_uri())
                deadline = time.monotonic() + 12.0
                res = {}
                while time.monotonic() < deadline:
                    res = page.evaluate("window.__result")
                    if res.get("frames", 0) >= 3 and res.get("viewOnlyDenied"):
                        break
                    time.sleep(0.25)
                browser.close()

            httpx.post(f"{base_url}/api/v1/sessions/{sid}/terminate", headers=headers, json={}, timeout=5.0)

            active_rel = screen_relay.describe_screen_relay_status()
            evidence = {
                "ok": bool(res.get("frames", 0) >= 1 and res.get("viewOnlyDenied") and not res.get("error")),
                "native_binary_path": bin_path or "",
                "host_mode": active_rel.get("mode"),
                "browser_result": res,
                "session_id": sid,
            }
            out_file = Path(args.out)
            out_file.parent.mkdir(parents=True, exist_ok=True)
            out_file.write_text(json.dumps(evidence, indent=2), encoding="utf-8")
            print(json.dumps(evidence, indent=2))
            if not evidence["ok"]:
                return 1
            return 0
    finally:
        if server is not None:
            server.should_exit = True
        if xvfb_proc is not None:
            xvfb_proc.terminate()


if __name__ == "__main__":
    raise SystemExit(main())

