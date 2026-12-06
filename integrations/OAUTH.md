# Connecting AI clients over OAuth

AI Bridge exposes one OAuth 2.1 authorization server that every AI client can
use — ChatGPT Actions, Claude, Gemini, Copilot Studio, Codex, and any
MCP-capable agent. This page is the shared part; per-client wiring lives in
each folder under `integrations/`.

## What the gateway issues

| | |
|---|---|
| Issuer | `https://<your-origin>` |
| Discovery | `/.well-known/oauth-authorization-server` (also `.../mcp`) |
| Register | `POST /oauth/register` (dynamic, RFC 7591) |
| Authorize | `GET /oauth/authorize` |
| Token | `POST /oauth/token` |
| Revoke | `POST /oauth/revoke` |

Only SHA-256 hashes of codes, tokens and client secrets are stored. Secrets
are never logged.

## Scopes

| Scope | Grants |
|---|---|
| `read` | List and inspect devices, tasks, policies, audit |
| `write` | Dispatch tasks, send desktop input, decide approvals |
| `mcp` | Device-bound MCP tool execution |
| `admin` | Fleet-wide, cross-tenant administration |
| `offline_access` | Keep access after this session ends |
| `openid` | Reserved |

`admin` is deliberately the only scope that escapes tenant `default`. The
approving admin sees the full scope list on the consent screen before
anything is granted, so it can never be slipped in unnoticed.

Scope maps onto a control-plane role: `admin` → admin, `write`/`mcp` →
operator, `read`/`openid` → viewer. A `read` token that POSTs gets 403, which
is the point.

## Two client shapes

### Confidential — for ChatGPT Actions, Claude, Gemini, Copilot

These hold a `client_secret`. They may authorize **without** PKCE, because
the secret already proves possession of the code at exchange time.

```bash
curl -sS -X POST https://<origin>/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "My AI client",
    "redirect_uris": ["https://client.example/callback"],
    "token_endpoint_auth_method": "client_secret_post",
    "grant_types": ["authorization_code", "refresh_token"]
  }'
```

`client_secret` is returned **once**. Store it immediately.

### Public — for remote MCP connectors

MCP clients (Claude Code remote, Gemini CLI remote, Copilot MCP) register as
`token_endpoint_auth_method: "none"` and **must** send PKCE S256
(`code_challenge` + `code_challenge_method=S256`). A request without either
a PKCE challenge or a client secret is refused at `/oauth/authorize` — a code
that anyone could redeem is not acceptable.

```bash
curl -sS -X POST https://<origin>/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "Remote MCP client",
    "redirect_uris": ["https://client.example/callback"],
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"]
  }'
```

## The consent screen

`/oauth/authorize` renders a consent page. It asks for:

1. **Admin token** — required. This is what makes it an authorization *by an
   operator*, not a self-service signup.
2. **Device token** — optional. Present it to bind the whole session to one
   enrolled device; every tool call then runs on that machine. Leave it blank
   for whole-fleet access within the granted tenant.

## Verifying a token yourself

```bash
curl -sS https://<origin>/internal/verify \
  -H "Authorization: Bearer $ACCESS_TOKEN"
# {"ok": true, "device_id": null, "client_id": "…", "scope": "offline_access read write"}
```

## Per-client guides

| Client | Guide |
|---|---|
| ChatGPT Custom GPT Actions | [`chatgpt/actions/SETUP.md`](chatgpt/actions/SETUP.md) |
| Claude Desktop / Claude Code | [`claude/README.md`](claude/README.md) |
| Gemini CLI / Gemini app | [`gemini/README.md`](gemini/README.md) |
| Microsoft 365 Copilot | [`copilot365/README.md`](copilot365/README.md) |
| Codex | [`codex/README.md`](codex/README.md) |
| Any other MCP client | [`generic-mcp/README.md`](generic-mcp/README.md) |
