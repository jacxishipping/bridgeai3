# Claude / Claude Code
Claude Desktop and Claude Code support local MCP servers over stdio.
Add `claude-config.json` to your Claude MCP settings (path varies by
install; see docs/mcp-clients.md). Restart Claude, then ask it to list
the workspace. No API key is needed: Claude calls the shared tools.

## Claude with OAuth (remote MCP)

`claude-config.json` above runs the MCP server locally over stdio and needs no
credentials. To point Claude at a **hosted** control plane instead, use the
remote form and let Claude complete OAuth:

```json
{
  "mcpServers": {
    "ai-bridge": {
      "url": "https://<your-origin>/mcp",
      "authorizationUrl": "https://<your-origin>/oauth/authorize",
      "tokenUrl": "https://<your-origin>/oauth/token",
      "clientId": "REPLACE_AFTER_OAUTH_REGISTER",
      "scopes": ["offline_access", "mcp", "read", "write"],
      "pkce": true
    }
  }
}
```

Register a public client first (MCP sends PKCE S256, so no client secret is
issued):

```bash
curl -sS -X POST https://<your-origin>/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "Claude — AI Bridge",
    "redirect_uris": ["https://claude.ai/oauth/callback"],
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"]
  }'
```

The consent page asks for an admin token and an optional device token (leave
blank for whole-fleet access). Full reference: [`../OAUTH.md`](../OAUTH.md).
