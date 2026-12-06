# Generic MCP client
Any MCP-compatible client that supports stdio servers can use
`mcp-config.json`. Remote clients can point directly at the hosted MCP endpoint:
```json
{
  "mcpServers": {
    "ai-bridge-remote": {
      "url": "https://your-control-plane.example/mcp"
    }
  }
}
```
The hosted endpoint uses OAuth. In your MCP client, add the URL and start
its **Connect** or **Authenticate** flow. Complete the browser approval page
using your Bridge admin token; the gateway uses it for approval and does not
store it. Keep the token out of the MCP config and chat. This requires a client
that supports OAuth for remote Streamable HTTP MCP servers.

If you are self-hosting, run the Streamable HTTP server with
`python -m ai_bridge.server --http --port 8001` (loopback by default;
put TLS + auth in front for any non-local exposure — docs/remote-access.md).

## Remote over OAuth

The `ai-bridge-remote` entry connects to `https://<origin>/mcp` and completes
the OAuth 2.1 authorization-code dance against the same gateway.

1. Register a **public** client (MCP sends PKCE S256, so no secret):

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

2. Put the returned `client_id` into `mcp-config.json`.
3. On first use the client opens `/oauth/authorize`. An **admin token** is
   required there; a device token is optional and pins the session to one
   machine.

Scopes `offline_access mcp read` are enough to run tools and read state.
Add `write` only if the client should dispatch tasks or drive input.

See [`../OAUTH.md`](../OAUTH.md) for the full scope and client-shape reference.
