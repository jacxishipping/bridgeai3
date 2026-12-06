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

Gemini CLI and the Gemini app can both use a remote MCP server. Add the
`ai-bridge` server to `~/.gemini/settings.json` with OAuth metadata:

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
