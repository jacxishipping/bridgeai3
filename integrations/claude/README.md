# Claude / Claude Code
Claude Desktop and Claude Code support local MCP servers over stdio.
Add `claude-config.json` to your Claude MCP settings (path varies by
install; see docs/mcp-clients.md). Restart Claude, then ask it to list
the workspace. No API key is needed: Claude calls the shared tools.

## Claude Code with OAuth (remote MCP)

`claude-config.json` above runs the MCP server locally over stdio and needs no
credentials. To point Claude Code at a **hosted** control plane instead, use the
remote form and let it complete OAuth.

The easiest route is the CLI, which writes the config for you:

```bash
claude mcp add --transport http --scope project ai-bridge https://<your-origin>/mcp
```

For pinned scopes use `add-json` (there is no `--scopes` flag):

```bash
claude mcp add-json --scope project ai-bridge \
  '{"type":"http","url":"https://<your-origin>/mcp","oauth":{"scopes":"offline_access mcp read write"}}'
```

Then authenticate — this opens a browser at the consent page, which needs an
admin token:

```bash
claude mcp login ai-bridge
```

Or hand-write `.mcp.json` at the project root (this is the whole entry; it is
safe to commit because it holds no secret):

```json
{
  "mcpServers": {
    "ai-bridge": {
      "type": "http",
      "url": "https://<your-origin>/mcp",
      "oauth": {
        "scopes": "offline_access mcp read write"
      }
    }
  }
}
```

**Pin `oauth.scopes`.** It is a space-separated string, not an array. Leaving it
unset means AI Bridge falls back to its `offline_access read` default, which
omits `mcp` — tool calls then fail with `insufficient_scope` even though you
signed in successfully.

Claude Code needs **no manual registration step**: it discovers the
authorization server from `/.well-known/oauth-protected-resource`, performs
dynamic client registration at `/oauth/register` as a public client, and always
sends **PKCE S256**. You do not need `authorizationUrl`, `tokenUrl`, `clientId`
or `pkce` in config — those are not Claude Code fields. A `client_secret` is
only for a pre-registered confidential client (`--client-id` / `--client-secret`),
and is stored in the OS keychain, never in `.mcp.json`.

Its callback is `http://localhost:<port>/callback`, which the gateway accepts
as a loopback redirect per RFC 8252.

The consent page asks for an admin token and an optional device token (leave
blank for whole-fleet access). Full reference: [`../OAUTH.md`](../OAUTH.md).
