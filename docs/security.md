# Security & Permissions Model (`docs/security.md`)

**Updated:** 23 November 2026 · Production posture: [PRODUCTION_READINESS.md](../analysis/PRODUCTION_READINESS.md) · Threat model: [threat-model.md](./threat-model.md)

## 1. Local Agent Security & Secret Storage
- **DPAPI Secret Protection**: On Windows, device tokens and local secrets are encrypted at rest using Windows Data Protection API (`CryptProtectData` / `CryptUnprotectData` in `windows-agent/src/security/local_security.cpp`).
- **ACL-Restricted Named Pipe IPC**: Communication between the Session 0 Windows Service (`ai_bridge_service.exe`) and the Interactive Desktop Agent (`ai_bridge_desktop.exe`) uses `\\.\pipe\AIBridgeDesktopPipe` with a strict SDDL security descriptor (`D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;AU)`) and per-message HMAC-SHA256 authentication tags (`shared/protocols/named_pipe_protocol.json`).
- **UIPI & Secure Desktop Compliance**: The agent respects Windows User Interface Privilege Isolation (UIPI) and never attempts to spoof or bypass UAC or Secure Desktop (`Winlogon`) prompts.

## 2. Server-Side Session Permissions
Session permissions are derived **exclusively on the backend** (`src/ai_bridge/control/v1_routes.py` and `shared/permissions/permissions_matrix.json`) from:
1. Authenticated user role (`viewer`, `operator`, `admin`)
2. Device policy (`desktop_enabled`, `allow_tier3`, `allow_clipboard`, `allow_shell`)
3. Active session mode (`view_only`, `human_control`, `ai_assisted`)

| Permission Flag | `view_only` | `human_control` | `ai_assisted` |
| :--- | :---: | :---: | :---: |
| `can_view_screen` | Yes | Yes | Yes |
| `can_send_mouse` | No | Operator/Admin | Operator/Admin |
| `can_send_keyboard` | No | Operator/Admin | Operator/Admin |
| `clipboard_sync` | No | Only with `allow_clipboard` | Only with `allow_clipboard` |
| `can_let_ai_control` | No | No (Suppressed) | Operator/Admin |
| `can_run_commands` | No | Admin + Tier3 Policy | Admin + Tier3 Policy |
| `can_transfer_files` | No | Operator/Admin | Operator/Admin |

**Critical Invariant**: Screen-view permission (`can_view_screen`) **never** automatically grants command execution (`can_run_commands`). Desktop input also **never** automatically grants `clipboard_sync` — set policy `allow_clipboard` (or `AI_BRIDGE_ALLOW_CLIPBOARD=1`).

## 2b. Signed updates (verify + optional apply)
- Agents verify Ed25519-signed release manifests before trusting any download (`python -m ai_bridge.updates` / `agent_main.py --check-update`).
- Silent apply (`--apply-update`) requires `AI_BRIDGE_ALLOW_AUTO_UPDATE=1`, re-checks SHA-256 after download, and stages into the install root without auto-restart.
- Windows release builds should set `AIBRIDGE_REQUIRE_SIGN=1` so Authenticode-unsigned `AIBridge-*.exe` artifacts fail the build.

## 3. Human Takeover & AI Action Safety
- **Immediate Human Takeover**: Switching a session to `human_control` (or engaging Operator Takeover in the dashboard) sets `_HUMAN_TAKEOVER_STATE[device_id]["active"] = True`.
- **AI Input Revocation**: All mutating `desktop_*` MCP tools (`desktop_mouse_move`, `desktop_click`, `desktop_keyboard`, `desktop_scroll`, `desktop_open_application`) check `_require_no_human_takeover()` before executing and immediately return `{ "ok": false, "error": "human_takeover_active" }` when a human operator has taken control.
- **Disconnect Key-Release Safety**: Whenever a WebRTC session or input DataChannel disconnects, `release_all_held_keys()` immediately synthesizes `KEYEVENTF_KEYUP` / mouse-button-up events for all pressed keys so the remote machine is never left with stuck modifier keys.

## 4. Secret environment variables (control plane & agents)

Set these via the host environment or Render env groups — never commit them to the workspace.

| Variable | Purpose |
| :--- | :--- |
| `AI_BRIDGE_ADMIN_TOKEN` | Legacy admin bearer (**critical** in production readiness; also signs quick-approval HMAC) |
| `AI_BRIDGE_PUBLIC_BASE_URL` | Preferred public https:// origin (http:// fails production readiness). Alias: `AI_BRIDGE_PUBLIC_URL` (same resolution order in readiness, webhooks, CORS, MCP OAuth callbacks). |
| `AI_BRIDGE_DEVICE_TOKEN` | Agent enrollment secret (per device; rotate via `/api/agent/rotate`) |
| `AI_BRIDGE_TURN_SECRET` | HMAC secret for ephemeral TURN credentials (`webrtc_stream.py`) |
| `AI_BRIDGE_TURN_URL` / `AI_BRIDGE_TURN_USERNAME` / `AI_BRIDGE_TURN_CREDENTIAL` | Static TURN ICE entry (alternative to ephemeral secret) |
| `AI_BRIDGE_ICE_SERVERS` | JSON array override for WebRTC ICE servers |
| `AI_BRIDGE_FIRECRAWL_API_KEY` | Firecrawl connector |
| `AI_BRIDGE_BROWSERBASE_API_KEY` | Browserbase connector |
| `AI_BRIDGE_YOU_API_KEY` / `YOU_API_KEY` | You.com search connector |
| `AI_BRIDGE_PROFILE` | Set to `production` to enable fail-closed deploy gates (`/health/ready`) |
| `AI_BRIDGE_HTTP_ALLOW_ANON` | Removed as a bypass in Wave 1 (2026-11-17): HTTP MCP auth can no longer be disabled by this variable. Setting it still fails production readiness (`production_readiness.py`) as defence in depth. |
| `AI_BRIDGE_ALLOW_UNSAFE_BROWSER` | Explicit ack when Chromium sandbox is disabled in production |
| `AI_BRIDGE_OIDC_*` | Enables in-tree OIDC login (`/api/auth/oidc/*`) when provider env is set |
| `AI_BRIDGE_SECRETS_BACKEND` | `env` (default), `vault`, or `aws_sm` via `control/secrets_backend.py` |
| `AI_BRIDGE_SETTINGS_SECRET_KEY` | Fernet key for encrypted webhook credentials saved through dashboard settings |
| `AI_BRIDGE_DEVICE_MTLS` | Plane-side device cert fingerprint gate on agent claim |
| `AI_BRIDGE_WORM_SIEM_URL` | External append-only audit sink (optional `AI_BRIDGE_WORM_SIEM_REQUIRED=1`) |
| `AI_BRIDGE_BROWSER_NETNS` / `AI_BRIDGE_BROWSER_GVISOR` | Linux bwrap/unshare or runsc Chromium wrappers |
| `AI_BRIDGE_REQUIRE_REDIS` / `AI_BRIDGE_MULTI_HOST` | Fail readiness unless rate-limit backend is Redis |
| `AI_BRIDGE_ALLOW_LEGACY_WEBRTC` | Re-enable deprecated device WebRTC create route in production (410 otherwise) |

Webhook URLs and alert-channel tokens saved through the dashboard are encrypted at rest. Keep `AI_BRIDGE_SETTINGS_SECRET_KEY` stable and backed up; losing it makes those values unreadable. Legacy plaintext values are migrated when the key is available and are not used until they can be encrypted.

Logs and audit entries pass through `security.redact()`; device tokens are stripped from structured JSON logs. Playwright uses an isolated profile under `{workspace}/.ai-bridge/browser-profiles/` unless `AI_BRIDGE_ALLOW_BROWSER_NO_SANDBOX=1` (Docker/CI only). TLS for the control plane terminates at the reverse proxy. Plane-side device mTLS: code present, end-to-end verification pending — the fingerprint gate (`AI_BRIDGE_DEVICE_MTLS=1`, `control/device_mtls.py`) takes the fingerprint from reverse-proxy headers, so enforcement depends on TLS termination at the proxy.

### Browser hard isolation (Phase 9)

| Variable | Purpose |
| :--- | :--- |
| `AI_BRIDGE_BROWSER_HARD_ISOLATION` | Extra Chromium flags (incognito, no extensions/sync). Still a Playwright child process — not a separate agent worker. |
| `AI_BRIDGE_BROWSER_NETWORK_LOCKDOWN` | Chromium `--host-resolver-rules` only; not a host firewall or Linux netns. |

Control-plane HTTP rate limits use `durable_ratelimit` (Redis → settings table → in-memory). WebRTC input rate limits share the same Redis/memory path via `AI_BRIDGE_WEBRTC_INPUT_RPS` (default 250/s per session key).

Native encode: `AI_BRIDGE_NATIVE_ENCODE` (`off` | `auto` | `prefer` | `required`) gates optional `ai_bridge_native.dll` H.264 timing smoke only — the shipping WebRTC track remains PyAV/aiortc unless a future native libwebrtc path is wired.

## 5. Risk Tiers, Approvals, and Audit Logging
- **Risk Tiers** (see the canonical mapping in `src/ai_bridge/policy.py`):
  - Tier 1: Read-only (`desktop_get_status`, `desktop_get_monitors`, `desktop_get_windows`, and read-only diagnostics).
  - Tier 2: Low-risk confined workspace writes.
  - Tier 3: Interactive desktop input & process launch (`desktop_mouse_move`, `desktop_click`, `desktop_keyboard`, `desktop_scroll`, `desktop_open_application`, `desktop_execute_command`).
  - Tier 4: High-risk system mutations (always require explicit human approval).
- **Hash-Chained Audit Trail**: Control-plane audit rows persist `prev_hash` / `entry_hash` and are checked by `verify_audit_chain()`. Sensitive dispatch tools (≥ tier 3, supervisor, desktop/shell mutators, connectors) also emit dispatch-time audit via `dispatch_audit.py`. MCP audit uses the DB chain only when that MCP process is explicitly configured with `AI_BRIDGE_MCP_AUDIT_DB`; otherwise it writes append-only JSONL to `AI_BRIDGE_MCP_AUDIT_FILE` or `~/.ai-bridge/mcp-audit.jsonl`. The control-plane process may set its own DB audit sink at startup; that setting is not shared automatically with a separate MCP process. WORM/SIEM export is optional. Audit-prefix deletion is refused until checkpoint-aware chain verification is implemented.
- **Production readiness**: `GET /health/ready` fails closed in production when TURN/ICE, admin token, anon-MCP, http public URL, or unsafe browser sandbox issues are critical. Full checklist is operator-only at `GET /health/production-checklist`.

## Release 4 Security Boundaries & Threat Model Updates

- **Policy-as-Code Signed Bundles (`GET /api/policies/export`, `POST /api/policies/import`)**:
  - Bundles use canonical JSON (`ai-bridge-policy-bundle/v1`) protected by a SHA-256 digest and `HMAC-SHA256` signature (`AI_BRIDGE_POLICY_SIGNING_KEY`, falling back to `AI_BRIDGE_ADMIN_TOKEN`). Tampered or unsigned bundles fail closed with `403`.
  - Escalation fields (`unrestricted`, `unrestricted_granted_by`) are explicitly rejected on import (`403`) so a compromised or misconfigured policy bundle can never grant unrestricted execution.
- **Enterprise OIDC Group-to-Role Mapping (`AI_BRIDGE_FEATURE_OIDC_GROUP_MAPPING=1`)**:
  - Explicit opt-in and **deny-by-default**: if an authenticated OIDC user's configured group claim matches no entry in `AI_BRIDGE_OIDC_ROLE_MAP`, login is denied with `403` and logged as `oidc_login_denied` in the audit ledger.
  - On each successful login, the stored user role is synced from the current IdP groups (supporting timely deprovisioning when removed from privileged groups) and audited as `oidc_role_mapped`.
- **Governed Workspace Memory Snippets (`/api/memory/snippets`)**:
  - Strictly tenant- and workspace-isolated, read-only once created, requiring explicit provenance (`source`, `created_by`), filtered against known prompt-injection control-override patterns, and excluded from LLM prompts unless `opt_in_prompt=true` (rendered inside `<governed_workspace_snippets untrusted_data="true">` delimiters).
- **Cross-Platform Desktop Capability Honesty (`GET /api/devices/{id}/desktop/capabilities`)**:
  - Interactive input is advertised only on policy-enabled, non-revoked Windows hosts; Linux and macOS endpoints are strictly advertised as `view_only`.
- **Native Windows C# WPF GUI Installer (`apps/windows-installer/`)**:
  - Installs per-user under `%LocalAppData%\Programs\AIBridgeClient` (no UAC elevation required), defends archive extraction against zip-slip path traversal, seals optional enrollment tokens with Win32 `CryptProtectData` (`aib-dpapi-v1:`), and verifies SHA-256 of the deployed `AIBridgeClient.exe` binary.
