import { useEffect, useState } from "react";
import { Cable, KeyRound, Trash2 } from "lucide-react";
import type { ApiClient } from "../api";
import type { ConnectionsSummary } from "../types";
import { Button, StatusBadge, SurfaceCard } from "../components/ui";
import { CopyButton } from "../components/CopyButton";

type McpDecision = "allow" | "deny" | "require_approval";

const OAUTH_ORIGIN =
  typeof window !== "undefined" ? window.location.origin : "https://clideos.us";

const oauthEndpoints: Array<[string, string]> = [
  ["Issuer", OAUTH_ORIGIN],
  ["Register", `${OAUTH_ORIGIN}/oauth/register`],
  ["Authorize", `${OAUTH_ORIGIN}/oauth/authorize`],
  ["Token", `${OAUTH_ORIGIN}/oauth/token`],
  ["Revoke", `${OAUTH_ORIGIN}/oauth/revoke`],
  ["MCP", `${OAUTH_ORIGIN}/mcp`],
];

interface McpPolicyRow {
  tool: string;
  decision: McpDecision;
}

function toRows(map: Record<string, unknown>): McpPolicyRow[] {
  return Object.entries(map).map(([tool, v]) => {
    const s = typeof v === "string" ? v : String((v as { decision?: string })?.decision ?? v ?? "allow");
    const decision: McpDecision =
      s === "deny" ? "deny" : s === "require_approval" || s === "require-approval" ? "require_approval" : "allow";
    return { tool, decision };
  });
}

function toMap(rows: McpPolicyRow[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    const t = r.tool.trim();
    if (t) out[t] = r.decision;
  }
  return out;
}

/**
 * Named rows instead of a JSON blob. An operator changing one tool's fate
 * should never hand-edit a schema and hope.
 */
function McpPolicyEditor({
  value,
  onChange,
}: {
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const rows = toRows(value);
  const setRows = (next: McpPolicyRow[]) => onChange(toMap(next));

  return (
    <div className="mcp-editor">
      <div className="mcp-editor-head">
        <span>Tool</span>
        <span>Decision</span>
        <span />
      </div>
      {rows.length === 0 && (
        <p style={{ margin: 0, padding: "10px 0", fontSize: 12, color: "var(--text-muted)" }}>
          No overrides. Every tool falls through to the global policy.
        </p>
      )}
      {rows.map((r, i) => (
        <div className="mcp-row" key={`${r.tool}-${i}`}>
          <input
            className="field mono"
            style={{ height: 30, fontSize: 12 }}
            value={r.tool}
            aria-label={`Tool name ${i + 1}`}
            placeholder="get_system_info"
            onChange={(e) => {
              const next = [...rows];
              next[i] = { ...r, tool: e.target.value };
              setRows(next);
            }}
          />
          <select
            className="field"
            style={{ height: 30, fontSize: 12 }}
            value={r.decision}
            aria-label={`Decision for ${r.tool || `row ${i + 1}`}`}
            onChange={(e) => {
              const next = [...rows];
              next[i] = { ...r, decision: e.target.value as McpDecision };
              setRows(next);
            }}
          >
            <option value="allow">Allow</option>
            <option value="require_approval">Require approval</option>
            <option value="deny">Deny</option>
          </select>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            style={{ width: 30, height: 30 }}
            aria-label={`Remove ${r.tool || "row"}`}
            onClick={() => setRows(rows.filter((_, j) => j !== i))}
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
      <div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setRows([...rows, { tool: "", decision: "allow" }])}
        >
          Add tool rule
        </Button>
      </div>
    </div>
  );
}

export function ConnectionsView({
  api,
  onToast,
}: {
  api: ApiClient;
  onToast: (msg: string) => void;
}) {
  const [connState, setConnState] = useState<ConnectionsSummary | null>(null);
  const [mcpPolicies, setMcpPolicies] = useState<Record<string, unknown>>({});
  const [m365, setM365] = useState<Record<string, unknown> | null>(null);

  async function loadAll() {
    const [c, mp, m3] = await Promise.all([
      api.getConnections().catch(() => null),
      api.getMcpToolPolicies().catch(() => ({ policies: {} })),
      api.getM365Status().catch(() => null),
    ]);
    setConnState(c);
    setMcpPolicies(toMap(toRows((mp as { policies?: Record<string, unknown> }).policies ?? {})));
    setM365(m3);
  }

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">
          MCP Gateway, OAuth Vault &amp; Connectors
        </h1>
        <p className="page-sub">
          Monitor MCP HTTP transport, revoke OAuth 2.0 ChatGPT/Claude clients, and configure MCP tool scopes.
        </p>
      </div>

      {/* What a client needs in order to connect. Copied straight into a
          GPT, Claude, Gemini or any other MCP config. */}
      <SurfaceCard className="oauth-connect">
        <div className="oauth-connect-head">
          <span style={{ fontSize: 13, fontWeight: 500 }}>Connect an AI client</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            OAuth 2.1 · authorization code
          </span>
        </div>
        <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", maxWidth: "64ch" }}>
          Register a client, then point ChatGPT Actions, Claude or Gemini at these endpoints.
          Confidential clients (with a secret) may skip PKCE; public MCP clients must send PKCE S256.
        </p>
        <dl className="oauth-endpoints">
          {oauthEndpoints.map(([label, value]) => (
            <div className="oauth-endpoint" key={label}>
              <dt>{label}</dt>
              <dd className="mono">{value}</dd>
              <CopyButton value={value} label="Copy" size="icon" />
            </div>
          ))}
        </dl>
        <div className="oauth-scopes mono">
          <span><b>read</b> inspect</span>
          <span><b>write</b> dispatch and drive input</span>
          <span><b>mcp</b> device-bound tools</span>
          <span><b>admin</b> fleet-wide</span>
          <span><b>offline_access</b> keep the session</span>
        </div>
      </SurfaceCard>

      {/* Live Gateway Status */}
      <div className="split-2">
        <SurfaceCard lift style={{ padding: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 500 }}>
              <Cable size={14} /> MCP Streamable HTTP
            </span>
            <StatusBadge
              status={connState?.mcp?.up ? "ok" : "muted"}
              label={connState?.mcp?.up ? `Listening :${connState.mcp.port}` : "Standby / Embedded"}
            />
          </div>
          <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Endpoint: /mcp · Port {connState?.mcp?.port ?? 8001}
          </div>
        </SurfaceCard>

        <SurfaceCard lift style={{ padding: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 500 }}>
              <KeyRound size={14} /> OAuth 2.0 Gateway
            </span>
            <StatusBadge
              status={connState?.oauth_gateway?.up ? "ok" : "muted"}
              label={connState?.oauth_gateway?.up ? `Listening :${connState.oauth_gateway.port}` : "Standby / Embedded"}
            />
          </div>
          <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Active access tokens: {connState?.chatgpt?.active_access_tokens ?? 0} · Refresh:{" "}
            {connState?.chatgpt?.active_refresh_tokens ?? 0}
          </div>
        </SurfaceCard>
      </div>

      {/* OAuth Clients Table */}
      <SurfaceCard style={{ overflow: "hidden" }}>
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid var(--border-hair)",
            fontSize: 14,
            fontWeight: 500,
          }}
        >
          Registered OAuth Clients ({connState?.chatgpt?.clients?.length ?? 0})
        </div>
        <div className="table-wrap">
          <table className="saas-table">
            <thead>
              <tr>
                <th>Client Name</th>
                <th>Client ID Prefix</th>
                <th>Redirect URIs</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {!connState?.chatgpt?.clients?.length ? (
                <tr>
                  <td colSpan={4} style={{ textAlign: "center", padding: 24, color: "var(--text-muted)" }}>
                    No OAuth chatbot clients registered yet.
                  </td>
                </tr>
              ) : (
                connState.chatgpt.clients.map((c) => (
                  <tr key={c.client_id}>
                    <td style={{ fontWeight: 500 }}>{c.client_name}</td>
                    <td className="mono">{c.client_id_prefix}…</td>
                    <td className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {c.redirect_uris}
                    </td>
                    <td>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          await api.deleteOAuthClient(c.client_id);
                          onToast(`Removed client ${c.client_name}`);
                          await loadAll();
                        }}
                      >
                        <Trash2 size={12} /> Revoke
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </SurfaceCard>

      {/* MCP Tool Policies + M365 Connector */}
      <div className="split-2">
        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
          <span style={{ fontSize: 14, fontWeight: 500 }}>MCP tool policy overrides</span>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", maxWidth: "56ch" }}>
            Per-tool decision when the global policy is ambiguous. Allow runs the tool, Deny refuses it,
            Require approval holds it for a human. Anything not listed falls through to the global policy.
          </p>
          <McpPolicyEditor
            value={mcpPolicies}
            onChange={setMcpPolicies}
          />
          <div>
            <Button
              size="sm"
              variant="primary"
              onClick={async () => {
                try {
                  await api.saveMcpToolPolicies(mcpPolicies);
                  onToast("Saved MCP tool policies");
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Save failed");
                }
              }}
            >
              Save MCP policies
            </Button>
          </div>
        </SurfaceCard>

        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
          <span style={{ fontSize: 14, fontWeight: 500 }}>Microsoft 365 Connector</span>
          <pre className="terminal" style={{ margin: 0, flex: 1 }}>
            {JSON.stringify(m365 ?? { configured: false }, null, 2)}
          </pre>
        </SurfaceCard>
      </div>
    </div>
  );
}
