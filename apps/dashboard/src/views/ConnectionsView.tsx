import { useEffect, useRef, useState } from "react";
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

interface ResourceLoad<T> {
  loading: boolean;
  error: string | null;
  data: T | null;
}

interface McpPolicyResult {
  policies: Record<string, unknown>;
  storeAvailable: boolean;
  storeStatusReported: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed.";
}

function ResourceNotice({
  loading,
  error,
  hasData,
  onRetry,
}: {
  loading: boolean;
  error: string | null;
  hasData: boolean;
  onRetry: () => void;
}) {
  if (!loading && !error) return null;
  return (
    <div
      role={error ? "alert" : "status"}
      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, fontSize: 12, color: error ? "var(--text-danger, #b42318)" : "var(--text-muted)" }}
    >
      <span>
        {loading
          ? hasData ? "Refreshing…" : "Loading…"
          : `${hasData ? "Refresh failed" : "Could not load"}: ${error}${hasData ? " Showing last confirmed data." : ""}`}
      </span>
      {!loading && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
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
  disabled = false,
}: {
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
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
          No overrides in the displayed policy state. Every tool falls through to the global policy.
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
            disabled={disabled}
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
            disabled={disabled}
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
            disabled={disabled}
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
          disabled={disabled}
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
  const [connectionLoad, setConnectionLoad] = useState<ResourceLoad<ConnectionsSummary>>({ loading: true, error: null, data: null });
  const [lastConfirmedConnection, setLastConfirmedConnection] = useState<ConnectionsSummary | null>(null);
  const [policyLoad, setPolicyLoad] = useState<ResourceLoad<McpPolicyResult>>({ loading: true, error: null, data: null });
  const [lastConfirmedPolicies, setLastConfirmedPolicies] = useState<Record<string, unknown> | null>(null);
  const [mcpPolicies, setMcpPolicies] = useState<Record<string, unknown>>({});
  const [policySaving, setPolicySaving] = useState(false);
  const [m365Load, setM365Load] = useState<ResourceLoad<Record<string, unknown>>>({ loading: true, error: null, data: null });
  const connectionRequest = useRef(0);
  const policyRequest = useRef(0);
  const m365Request = useRef(0);

  async function loadConnections() {
    const request = ++connectionRequest.current;
    setConnectionLoad((previous) => ({ ...previous, loading: true, error: null }));
    try {
      const data = await api.getConnections();
      if (request !== connectionRequest.current) return;
      setConnectionLoad({ loading: false, error: null, data });
      if (data.chatgpt?.registry_available === true) setLastConfirmedConnection(data);
    } catch (error) {
      if (request !== connectionRequest.current) return;
      setConnectionLoad((previous) => ({ ...previous, loading: false, error: errorMessage(error) }));
    }
  }

  async function loadPolicies() {
    const request = ++policyRequest.current;
    setPolicyLoad((previous) => ({ ...previous, loading: true, error: null }));
    try {
      const response = await api.getMcpToolPolicies() as {
        policies?: unknown;
        store_available?: boolean;
      };
      if (request !== policyRequest.current) return;
      if (!response || typeof response.policies !== "object" || response.policies === null || Array.isArray(response.policies)) {
        throw new Error("Policy status response was incomplete.");
      }
      const storeStatusReported = typeof response.store_available === "boolean";
      const storeAvailable = response.store_available === true;
      if (storeAvailable) {
        const policies = response.policies as Record<string, unknown>;
        setPolicyLoad({ loading: false, error: null, data: { policies, storeAvailable: true, storeStatusReported: true } });
        setLastConfirmedPolicies(policies);
        setMcpPolicies(toMap(toRows(policies)));
      } else {
        setPolicyLoad((previous) => ({
          loading: false,
          error: null,
          data: {
            policies: previous.data?.policies ?? lastConfirmedPolicies ?? {},
            storeAvailable: false,
            storeStatusReported,
          },
        }));
      }
    } catch (error) {
      if (request !== policyRequest.current) return;
      setPolicyLoad((previous) => ({ ...previous, loading: false, error: errorMessage(error) }));
    }
  }

  async function loadM365() {
    const request = ++m365Request.current;
    setM365Load((previous) => ({ ...previous, loading: true, error: null }));
    try {
      const data = await api.getM365Status();
      if (request !== m365Request.current) return;
      setM365Load({ loading: false, error: null, data });
    } catch (error) {
      if (request !== m365Request.current) return;
      setM365Load((previous) => ({ ...previous, loading: false, error: errorMessage(error) }));
    }
  }

  useEffect(() => {
    void loadConnections();
    void loadPolicies();
    void loadM365();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const connState = connectionLoad.data;
  const registryAvailable = Boolean(connState) && connState?.chatgpt?.registry_available === true;
  const clientSnapshotIsStale = Boolean(
    connState && (connState.chatgpt.registry_available !== true || connectionLoad.error),
  );
  const clientsForDisplay = registryAvailable
    ? connState?.chatgpt.clients ?? null
    : lastConfirmedConnection?.chatgpt.clients ?? null;
  const canRevokeClients = registryAvailable && !connectionLoad.loading && !connectionLoad.error;
  const canEditPolicies = Boolean(
    lastConfirmedPolicies !== null && policyLoad.data?.storeAvailable && !policyLoad.loading && !policyLoad.error,
  );
  const m365 = m365Load.data;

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
              status={!connState ? connectionLoad.error ? "err" : "muted" : connState.mcp.up ? "ok" : "muted"}
              label={!connState
                ? connectionLoad.error ? "Unavailable" : connectionLoad.loading ? "Checking…" : "Unknown"
                : connState.mcp.up ? `Listening :${connState.mcp.port}` : "Standby / Embedded"}
            />
          </div>
          <ResourceNotice loading={connectionLoad.loading} error={connectionLoad.error} hasData={Boolean(connState)} onRetry={() => void loadConnections()} />
          <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {connState ? `Endpoint: /mcp · Port ${connState.mcp.port}` : "Endpoint: /mcp · gateway status unavailable."}
          </div>
        </SurfaceCard>

        <SurfaceCard lift style={{ padding: 16 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 500 }}>
              <KeyRound size={14} /> OAuth 2.0 Gateway
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <StatusBadge
                status={!connState ? connectionLoad.error ? "err" : "muted" : connState.oauth_gateway.up ? "ok" : "muted"}
                label={!connState
                  ? connectionLoad.error ? "Unavailable" : connectionLoad.loading ? "Checking…" : "Unknown"
                  : connState.oauth_gateway.up ? `Listening :${connState.oauth_gateway.port}` : "Standby / Embedded"}
              />
              <Button size="sm" variant="ghost" disabled={connectionLoad.loading} onClick={() => void loadConnections()}>
                {connectionLoad.loading ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
          </div>
          <div className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {connState?.chatgpt.registry_available !== true
              ? "OAuth registry availability is unconfirmed; token counts are not current."
              : connState
              ? `Active access tokens: ${connState.chatgpt.active_access_tokens} · Refresh: ${connState.chatgpt.active_refresh_tokens}`
              : "Token counts unavailable until the connection status loads."}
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
          Registered OAuth Clients{clientsForDisplay !== null
            ? ` (${clientsForDisplay.length}${clientSnapshotIsStale ? " · last confirmed" : ""})`
            : ""}
        </div>
        {clientSnapshotIsStale && (
          <p role="status" style={{ margin: 0, padding: "10px 16px", fontSize: 12, color: "var(--text-muted)" }}>
            {connState?.chatgpt.registry_available === false
              ? "OAuth registry is unavailable."
              : connState?.chatgpt.registry_available !== true
                ? "This API response did not report OAuth registry availability."
                : "Connection status refresh failed."} {clientsForDisplay !== null
              ? "Showing the last confirmed client list; revocation is paused until a fresh read succeeds."
              : "The client list could not be read."}
          </p>
        )}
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
              {clientsForDisplay === null ? (
                <tr>
                  <td colSpan={4} style={{ textAlign: "center", padding: 24, color: "var(--text-muted)" }}>
                    {connectionLoad.loading ? "Loading OAuth registry…" : connectionLoad.error ? "OAuth registry unavailable; retry to load clients." : "OAuth client data is unavailable."}
                  </td>
                </tr>
              ) : clientsForDisplay.length === 0 ? (
                <tr>
                  <td colSpan={4} style={{ textAlign: "center", padding: 24, color: "var(--text-muted)" }}>
                    {clientSnapshotIsStale
                      ? "No clients in the last confirmed registry snapshot."
                      : "No OAuth chatbot clients registered yet."}
                  </td>
                </tr>
              ) : (
                clientsForDisplay.map((c) => (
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
                        disabled={!canRevokeClients}
                        onClick={async () => {
                          try {
                            await api.deleteOAuthClient(c.client_id);
                            onToast(`Removed client ${c.client_name}`);
                            await loadConnections();
                          } catch (error) {
                            onToast(errorMessage(error));
                          }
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
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 500 }}>MCP tool policy overrides</span>
            <Button size="sm" variant="ghost" disabled={policyLoad.loading || policySaving} onClick={() => void loadPolicies()}>
              {policyLoad.loading ? "Refreshing…" : "Refresh"}
            </Button>
          </div>
          <ResourceNotice loading={policyLoad.loading} error={policyLoad.error} hasData={lastConfirmedPolicies !== null} onRetry={() => void loadPolicies()} />
          {policyLoad.data?.storeAvailable === false && (
                  <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--text-danger, #b42318)" }}>
              {policyLoad.data.storeStatusReported
                ? "Policy store unavailable; current overrides could not be read. Editing and saving are paused."
                : "This API response did not report policy-store availability; its policy map is not treated as a confirmed read."}
            </p>
          )}
          {lastConfirmedPolicies !== null && !canEditPolicies && (
            <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
              Showing the last confirmed policy state. Editing stays locked until a fresh read succeeds.
            </p>
          )}
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", maxWidth: "56ch" }}>
            Per-tool decision when the global policy is ambiguous. Allow runs the tool, Deny refuses it,
            Require approval holds it for a human. Anything not listed falls through to the global policy.
          </p>
          {lastConfirmedPolicies !== null
            ? <McpPolicyEditor value={canEditPolicies ? mcpPolicies : lastConfirmedPolicies} onChange={setMcpPolicies} disabled={!canEditPolicies || policySaving} />
            : <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
                {policyLoad.loading
                  ? "Reading the current policy state…"
                  : policyLoad.data?.storeAvailable === false
                    ? "No overrides are shown because the stored state is unavailable."
                    : "No policy state has been confirmed yet; retry the read before editing."}
              </p>}
          <div>
            <Button
              size="sm"
              variant="primary"
              disabled={!canEditPolicies || policySaving}
              onClick={async () => {
                setPolicySaving(true);
                try {
                  const result = await api.saveMcpToolPolicies(mcpPolicies) as { policies?: unknown };
                  const saved = result?.policies && typeof result.policies === "object" && !Array.isArray(result.policies)
                    ? result.policies as Record<string, unknown>
                    : mcpPolicies;
                  setPolicyLoad({ loading: false, error: null, data: { policies: saved, storeAvailable: true, storeStatusReported: true } });
                  setLastConfirmedPolicies(saved);
                  setMcpPolicies(toMap(toRows(saved)));
                  onToast("Saved MCP tool policies");
                } catch (err) {
                  onToast(errorMessage(err));
                } finally {
                  setPolicySaving(false);
                }
              }}
            >
              {policySaving ? "Saving…" : "Save MCP policies"}
            </Button>
          </div>
        </SurfaceCard>

        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 500 }}>Microsoft 365 Connector</span>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <StatusBadge
                status={!m365 ? m365Load.error ? "err" : "muted" : m365.error ? "err" : m365.configured !== true ? "muted" : m365.connected === true && m365.access_token_valid !== false ? "ok" : "warn"}
                label={!m365
                  ? m365Load.error ? "Unavailable" : m365Load.loading ? "Checking…" : "Unknown"
                  : m365.error ? "Degraded"
                    : m365.configured !== true ? "Not configured"
                      : m365.connected === true ? m365.access_token_valid === false ? "Session expired" : "Connected"
                        : "Configured · not connected"}
              />
              <Button size="sm" variant="ghost" disabled={m365Load.loading} onClick={() => void loadM365()}>
                {m365Load.loading ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
          </div>
          <ResourceNotice loading={m365Load.loading} error={m365Load.error} hasData={Boolean(m365)} onRetry={() => void loadM365()} />
          {m365 ? (
            <>
              {m365.error && (
                <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--text-danger, #b42318)" }}>
                  Connector status is degraded: {String(m365.error)}.
                </p>
              )}
              <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "6px 14px", margin: 0, fontSize: 12 }}>
                <dt style={{ color: "var(--text-muted)" }}>Configuration</dt>
                <dd style={{ margin: 0 }}>{m365.configured === true ? "Configured" : "Not configured"}</dd>
                <dt style={{ color: "var(--text-muted)" }}>Connection</dt>
                <dd style={{ margin: 0 }}>{m365.connected === true ? "Connected" : "Not connected"}</dd>
                {m365.connected === true && (
                  <>
                    <dt style={{ color: "var(--text-muted)" }}>Session</dt>
                    <dd style={{ margin: 0 }}>{m365.access_token_valid === true ? "Access token valid" : m365.access_token_valid === false ? "Access token expired" : "Validity unknown"}</dd>
                  </>
                )}
                {m365.configured === true && (
                  <>
                    <dt style={{ color: "var(--text-muted)" }}>Write scopes</dt>
                    <dd style={{ margin: 0 }}>{m365.write_enabled === true ? "Enabled" : "Disabled"}</dd>
                    <dt style={{ color: "var(--text-muted)" }}>Scopes</dt>
                    <dd style={{ margin: 0 }}>{Array.isArray(m365.scopes) ? (m365.scopes as string[]).join(", ") : "Unavailable"}</dd>
                  </>
                )}
              </dl>
            </>
          ) : (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
              {m365Load.loading ? "Checking Microsoft 365 configuration…" : "Microsoft 365 status is unavailable."}
            </p>
          )}
        </SurfaceCard>
      </div>
    </div>
  );
}
