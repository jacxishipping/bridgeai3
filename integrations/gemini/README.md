# Gemini / Gemini CLI
Gemini CLI supports MCP servers in `~/.gemini/settings.json`:
```json
{ "mcpServers": { "ai-bridge": {
  "command": "/absolute/path/to/ai-bridge/.venv/bin/python",
  "args": ["-m", "ai_bridge.server"],
  "env": { "AI_BRIDGE_WORKSPACE": "/home/YOUR_USER/ai-bridge-workspace" } } } }
```
The hosted Gemini web app does not run local stdio servers; use a
supported remote-MCP / connector path or Gemini CLI instead.

## Gemini with OAuth (remote MCP)

Gemini CLI and the Gemini app can both use a remote MCP server. The entry shape
differs between Gemini clients and across releases, so treat this as
illustrative and confirm against Gemini's own connector docs before pasting it —
in particular `authorizationUrl` / `tokenUrl` / `clientId` / `pkce` below are
**not** Claude Code's field names and may not be Gemini's either.

What is constant for every client: the MCP endpoint is `https://<your-origin>/mcp`,
the authorization server is `https://<your-origin>`, and the scopes you want are
`offline_access mcp read` (add `write` only if Gemini should dispatch tasks or
drive desktop input). `pkce: true` means the client sends PKCE S256, which this
gateway requires of public clients.

```json
{
  "mcpServers": {
    "ai-bridge": {
      "url": "https://<your-origin>/mcp",
      "authorizationUrl": "https://<your-origin>/oauth/authorize",
      "tokenUrl": "https://<your-origin>/oauth/token",
      "clientId": "REPLACE_AFTER_OAUTH_REGISTER",
      "scopes": ["offline_access", "mcp", "read"],
      "pkce": true
    }
  }
}
```

Register a public client first:

```bash
curl -sS -X POST https://<your-origin>/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "Gemini — AI Bridge",
    "redirect_uris": ["https://gemini.google.com/oauth/callback"],
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"]
  }'
```

Ask for `write` as well only if Gemini should dispatch tasks or drive desktop
input. Full reference: [`../OAUTH.md`](../OAUTH.md).
