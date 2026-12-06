# AI Bridge Operator — Custom GPT setup checklist

## Prerequisites

- [ ] Control plane reachable over **HTTPS** (e.g. `https://clideos.us`)
- [ ] `GET /health/ready` returns ready / non-e-stop
- [ ] An OAuth **client** registered on the AI Bridge gateway (see below)
- [ ] At least one enrolled online device for desktop/task demos
- [ ] ChatGPT plan that allows **Custom GPTs + Actions**

## 1. Register an OAuth client

The gateway supports dynamic registration. Ask for a **confidential** client so
ChatGPT can authenticate with a client secret (it does not always send PKCE):

```bash
curl -sS -X POST https://clideos.us/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "ChatGPT — AI Bridge Operator",
    "redirect_uris": ["https://platform.openai.com/aip/callback"],
    "token_endpoint_auth_method": "client_secret_post",
    "grant_types": ["authorization_code", "refresh_token"]
  }'
```

Response includes `client_id` and `client_secret`. **The secret is shown once**
— only its SHA-256 is stored server side.

| Field | Value |
|---|---|
| Client ID | *(from the response)* |
| Client secret | *(from the response — store it now)* |
| Authorization URL | `https://clideos.us/oauth/authorize` |
| Token URL | `https://clideos.us/oauth/token` |
| Scope | `offline_access read write` |

Do **not** request `admin` unless you really want fleet-wide cross-tenant
access. It is the only scope that escapes tenant `default`, and the approving
admin sees the full scope list on the consent screen before granting it.

Public clients (no secret) must instead send PKCE S256 — that is what the
remote MCP connector does. ChatGPT Actions do not reliably send PKCE, which is
why a confidential client is the right shape here.

## 2. Builder steps

1. [ ] Create GPT → name **AI Bridge Operator**
2. [ ] Paste contents of `gpt-instructions.md` into **Instructions**
3. [ ] Add conversation starters from `conversation-starters.txt`
4. [ ] Actions → import `openapi.yaml`
5. [ ] Set `servers[0].url` to your plane origin
6. [ ] Authentication → **OAuth**
   - Client ID / Client secret from step 1
   - Authorization URL: `https://clideos.us/oauth/authorize`
   - Token URL: `https://clideos.us/oauth/token`
   - Scope: `offline_access read write`
   - Token exchange: POST
7. [ ] Click **Sign in** — an admin token is required on the consent page,
      plus an optional device token to bind the session to one machine
      (leave it blank for whole-fleet access)
8. [ ] Test Actions in order:
   - [ ] `healthReady`
   - [ ] `listDevices`
   - [ ] `getDesktopFrame` (Windows host)
   - [ ] `createTask` with `tool: get_system_info`
   - [ ] `getTask` until status settles
9. [ ] Publish (Only me / Anyone with link / Workspace)

## 3. Fallback: raw bearer token

If your ChatGPT plan predates Action OAuth, keep the `bearerAuth` scheme in
`openapi.yaml` and use **Authentication → API Key → Bearer** with an admin or
operator **session** token. Never paste a token into chat.

## 4. Fallback: remote MCP instead

If Actions are unavailable, point a ChatGPT remote MCP connector at
`https://<origin>/mcp` (see parent `README.md`). MCP clients use a *public*
client with PKCE S256 — register one with
`token_endpoint_auth_method: "none"`.

## Failure triage

| Symptom | Likely cause |
|---------|----------------|
| 401 on Actions after OAuth | Token expired and refresh failed, or scope below `read` |
| 403 on mutating calls | Scope is `read` only — re-authorize with `write` |
| `invalid_client` at token | Wrong client secret, or registered as public (PKCE) but ChatGPT sent none |
| `PKCE Required` at authorize | Client registered as `none` (public) — re-register as `client_secret_post` |
| `invalid_grant` | Redirect URI mismatch; it must match the registration exactly |
| Empty device list | Wrong tenant / no enrollments |
| Frame / input 403 with takeover message | Human takeover active on Windows client — Return Control |
| `needs_approval` | Approve on dashboard, then poll `getTask` |
| Emergency stop 403 | Clear e-stop on plane before queuing tasks |
| Schema import errors | OpenAPI 3.1 only; remove unsupported vendor extensions |
