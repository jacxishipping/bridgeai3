import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plug, RefreshCw, Play, Trash2 } from "lucide-react";
import type { ApiClient } from "../api";
import type { Density, McpServerRecord, McpTemplate } from "../types";
import { DataTable, type Column } from "../components/DataTable";
import { EmptyState } from "../components/EmptyState";
import {
  Button,
  Modal,
  SlideOverDrawer,
  StateBanner,
  StatusBadge,
  SurfaceCard,
  Toggle,
  UnderlineTabs,
} from "../components/ui";
import { fmtDateTime, titleCase } from "../lib/format";

const TRANSPORTS = ["http", "sse", "stdio"];
const AUTH_TYPES = ["none", "bearer", "oauth2_client_credentials", "oauth2_pkce"];

function when(ts: number | null | undefined): string {
  return fmtDateTime(ts ? ts * 1000 : ts);
}

type EditorState = {
  open: boolean;
  server: McpServerRecord | null;
  templateId: string;
  name: string;
  url: string;
  transport: string;
  authType: string;
  authHeader: string;
  authToken: string;
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  scopes: string;
  enabled: boolean;
};

const emptyEditor: EditorState = {
  open: false,
  server: null,
  templateId: "",
  name: "",
  url: "",
  transport: "http",
  authType: "bearer",
  authHeader: "",
  authToken: "",
  clientId: "",
  clientSecret: "",
  authUrl: "",
  tokenUrl: "",
  scopes: "",
  enabled: true,
};

type DetailTab = "tools" | "execute";

/**
 * MCP server management: the external Model Context Protocol endpoints that
 * agents can call tools on. Covers add/edit/delete, tool discovery (sync),
 * OAuth authorization and a single-tool test console.
 */
export function McpServersView({
  api,
  density,
  onToast,
}: {
  api: ApiClient;
  density: Density;
  onToast: (msg: string) => void;
}) {
  const [servers, setServers] = useState<McpServerRecord[] | null>(null);
  const [serverLoadState, setServerLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [serverLoadError, setServerLoadError] = useState<string | null>(null);
  const [serverRefreshError, setServerRefreshError] = useState<string | null>(null);
  const [serversLoading, setServersLoading] = useState(true);
  const serversLoadedRef = useRef(false);
  const serverRequestRef = useRef(0);
  const [templates, setTemplates] = useState<McpTemplate[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>(emptyEditor);
  const [saving, setSaving] = useState(false);

  const [detail, setDetail] = useState<McpServerRecord | null>(null);
  const [tab, setTab] = useState<DetailTab>("tools");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [execTool, setExecTool] = useState("");
  const [execArgs, setExecArgs] = useState("{}");
  const [execResult, setExecResult] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);

  const load = useCallback(async () => {
    const requestId = ++serverRequestRef.current;
    const hasConfirmedList = serversLoadedRef.current;
    setServersLoading(true);
    if (!hasConfirmedList) {
      setServerLoadState("loading");
      setServerLoadError(null);
      setServerRefreshError(null);
    }

    try {
      const result = await api.listMcpServers();
      if (requestId !== serverRequestRef.current) return;
      serversLoadedRef.current = true;
      setServers(result);
      setServerLoadState("ready");
      setServerLoadError(null);
      setServerRefreshError(null);
    } catch (error) {
      if (requestId !== serverRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading MCP servers.";
      if (serversLoadedRef.current) {
        setServerRefreshError(message);
      } else {
        setServerLoadState("error");
        setServerLoadError(message);
      }
    } finally {
      if (requestId === serverRequestRef.current) setServersLoading(false);
    }
  }, [api]);

  const loadTemplates = useCallback(async () => {
    try {
      setTemplates(await api.listMcpTemplates());
    } catch {
      setTemplates([]);
    }
  }, [api]);

  useEffect(() => {
    serverRequestRef.current += 1;
    serversLoadedRef.current = false;
    setServers(null);
    setServerLoadState("loading");
    setServerLoadError(null);
    setServerRefreshError(null);
    setServersLoading(true);
    void load();
    void loadTemplates();
    return () => {
      serverRequestRef.current += 1;
    };
  }, [load, loadTemplates]);

  const openEditor = (server: McpServerRecord | null) => {
    setEditor({
      open: true,
      server,
      templateId: "",
      name: server?.name ?? "",
      url: server?.url ?? "",
      transport: server?.transport ?? "http",
      authType: server?.auth_type ?? "bearer",
      authHeader: server?.auth_header ?? "",
      authToken: "",
      clientId: server?.oauth_client_id ?? "",
      clientSecret: "",
      authUrl: server?.oauth_auth_url ?? "",
      tokenUrl: server?.oauth_token_url ?? "",
      scopes: server?.oauth_scopes ?? "",
      enabled: server?.enabled ?? true,
    });
  };

  const applyTemplate = (templateId: string) => {
    const t = templates.find((x) => x.id === templateId);
    if (!t) {
      setEditor({ ...editor, templateId });
      return;
    }
    setEditor({
      ...editor,
      templateId,
      name: t.name,
      url: t.url,
      authType: t.requires_auth ? "bearer" : "none",
    });
  };

  const save = async () => {
    if (!editor.name.trim() || !editor.url.trim()) {
      onToast("Name and URL are required");
      return;
    }
    setSaving(true);
    try {
      if (editor.server) {
        const patch: Record<string, unknown> = {
          name: editor.name.trim(),
          url: editor.url.trim(),
          transport: editor.transport,
          auth_type: editor.authType,
          auth_header: editor.authHeader,
          oauth_client_id: editor.clientId,
          oauth_auth_url: editor.authUrl,
          oauth_token_url: editor.tokenUrl,
          oauth_scopes: editor.scopes,
          enabled: editor.enabled,
        };
        if (editor.authToken) patch.auth_token = editor.authToken;
        if (editor.clientSecret) patch.oauth_client_secret = editor.clientSecret;
        await api.updateMcpServer(editor.server.id, patch);
        onToast(`Updated ${editor.name}`);
      } else {
        await api.createMcpServer({
          name: editor.name.trim(),
          url: editor.url.trim(),
          transport: editor.transport,
          auth_type: editor.authType,
          auth_header: editor.authHeader,
          auth_token: editor.authToken,
          oauth_client_id: editor.clientId,
          oauth_client_secret: editor.clientSecret,
          oauth_auth_url: editor.authUrl,
          oauth_token_url: editor.tokenUrl,
          oauth_scopes: editor.scopes,
          enabled: editor.enabled,
        });
        onToast(`Added ${editor.name}`);
      }
      setEditor(emptyEditor);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const sync = async (s: McpServerRecord) => {
    setBusy(s.id);
    try {
      const res = await api.syncMcpServer(s.id);
      onToast(res.ok ? `Synced ${s.name}: ${res.tools_count} tools` : `Sync failed: ${res.message}`);
      await load();
      if (detail?.id === s.id) {
        const fresh = (await api.listMcpServers()).find((x) => x.id === s.id) ?? null;
        setDetail(fresh);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setBusy(null);
    }
  };

  const startOauth = async (s: McpServerRecord) => {
    setBusy(s.id);
    try {
      const res = await api.startMcpOauth(s.id);
      window.open(res.authorize_url, "_blank", "noopener");
      onToast("Opened the provider's authorization page. Finish it there, then press Sync.");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "OAuth start failed");
    } finally {
      setBusy(null);
    }
  };

  const execute = async (s: McpServerRecord) => {
    if (!execTool) {
      onToast("Pick a tool first");
      return;
    }
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(execArgs || "{}") as Record<string, unknown>;
    } catch {
      onToast("Arguments must be valid JSON");
      return;
    }
    setExecuting(true);
    setExecResult(null);
    try {
      const res = await api.executeMcpTool(s.id, execTool, args);
      setExecResult(JSON.stringify(res, null, 2));
    } catch (err) {
      setExecResult(`Error: ${err instanceof Error ? err.message : "execution failed"}`);
    } finally {
      setExecuting(false);
    }
  };

  const remove = async (s: McpServerRecord) => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(s.id);
    try {
      await api.deleteMcpServer(s.id);
      onToast(`Deleted ${s.name}`);
      setDetail(null);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusy(null);
    }
  };

  const openDetail = (s: McpServerRecord) => {
    setDetail(s);
    setTab("tools");
    setConfirmDelete(false);
    setExecTool(s.tools[0]?.name ?? "");
    setExecArgs("{}");
    setExecResult(null);
  };

  const counts = useMemo(() => {
    const list = servers ?? [];
    return {
      total: list.length,
      healthy: list.filter((s) => s.status === "healthy").length,
      tools: list.reduce((n, s) => n + (s.tools_count || 0), 0),
    };
  }, [servers]);

  const columns: Column<McpServerRecord>[] = useMemo(
    () => [
      {
        key: "name",
        label: "Server",
        cell: (s) => (
          <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontWeight: 500 }}>{s.name}</span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }} className="mono">
              {s.url}
            </span>
          </span>
        ),
        sortValue: (s) => s.name,
      },
      {
        key: "status",
        label: "Status",
        width: 120,
        cell: (s) =>
          s.enabled ? (
            <StatusBadge status={s.status === "healthy" ? "ok" : "err"} label={titleCase(s.status)} />
          ) : (
            <StatusBadge status="muted" label="Disabled" />
          ),
        sortValue: (s) => (s.enabled ? s.status : "disabled"),
      },
      {
        key: "auth",
        label: "Auth",
        width: 190,
        hideBelow: 820,
        cell: (s) => (
          <span style={{ fontSize: 12, color: "var(--text-muted)" }} className="mono">
            {s.auth_type}
            {s.oauth_connected ? " · connected" : ""}
          </span>
        ),
        sortValue: (s) => s.auth_type,
      },
      {
        key: "tools",
        label: "Tools",
        width: 80,
        align: "end",
        mono: true,
        cell: (s) => s.tools_count,
        sortValue: (s) => s.tools_count,
      },
      {
        key: "checked",
        label: "Last checked",
        width: 150,
        hideBelow: 900,
        cell: (s) => (s.last_checked_at ? when(s.last_checked_at) : "Never"),
        sortValue: (s) => s.last_checked_at ?? 0,
      },
      {
        key: "actions",
        label: "",
        width: 120,
        align: "end",
        cell: (s) => (
          <span style={{ display: "inline-flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
            <Button size="sm" variant="ghost" disabled={busy === s.id} onClick={() => void sync(s)} title="Discover tools">
              <RefreshCw size={13} /> Sync
            </Button>
          </span>
        ),
      },
    ],
    [busy, sync],
  );

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">MCP servers</h1>
        <p className="page-sub">
          Model Context Protocol endpoints whose tools your agents can call. Add a server, sync its tools, and authorize it.
        </p>
      </div>

      <SurfaceCard>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 18, fontSize: 12, color: "var(--text-muted)" }} className="mono">
            <span>{serverLoadState === "ready" ? counts.total : "—"} servers</span>
            <span>{serverLoadState === "ready" ? counts.healthy : "—"} healthy</span>
            <span>{serverLoadState === "ready" ? counts.tools : "—"} tools</span>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="ghost" size="sm" disabled={serversLoading} onClick={() => void load()}>
              <RefreshCw size={14} /> {serversLoading && serverLoadState === "ready" ? "Refreshing…" : "Refresh"}
            </Button>
            <Button variant="primary" size="sm" onClick={() => openEditor(null)}>
              <Plug size={14} /> Add server
            </Button>
          </div>
        </div>
      </SurfaceCard>

      <SurfaceCard>
        {serverLoadState === "loading" ? (
          <div role="status" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Loading MCP servers…</span>
            <div className="skel" style={{ height: 14, borderRadius: 6 }} />
          </div>
        ) : serverLoadState === "error" ? (
          <StateBanner
            kind="offline"
            title="Couldn't load MCP servers"
            detail={serverLoadError ?? "The Control Plane did not return a usable server list."}
            action={<Button size="sm" disabled={serversLoading} onClick={() => void load()}>Retry</Button>}
          />
        ) : (
          <>
            {serverRefreshError && (
              <div style={{ padding: "10px 12px 0" }}>
                <StateBanner
                  kind="degraded"
                  title="Couldn't refresh MCP servers"
                  detail={`Showing the last confirmed server list. ${serverRefreshError}`}
                  action={<Button size="sm" disabled={serversLoading} onClick={() => void load()}>{serversLoading ? "Refreshing…" : "Retry"}</Button>}
                />
              </div>
            )}
            {(servers ?? []).length === 0 ? (
              <EmptyState
                title="No MCP servers yet"
                detail="Connect an MCP endpoint to give your agents extra tools: GitHub, Slack, search, or your own service."
                action={
                  <Button variant="primary" size="sm" onClick={() => openEditor(null)}>
                    Add the first server
                  </Button>
                }
              />
            ) : (
              <DataTable
                columns={columns}
                rows={servers ?? []}
                rowKey={(s) => s.id}
                density={density === "compact" ? "compact" : "normal"}
                onRowClick={openDetail}
                caption="MCP servers"
              />
            )}
          </>
        )}
      </SurfaceCard>

      {/* Create / edit */}
      <Modal open={editor.open} title={editor.server ? `Edit ${editor.server.name}` : "Add MCP server"} onClose={() => setEditor(emptyEditor)} maxWidth={640}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {!editor.server && templates.length > 0 && (
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Start from a template
              <select className="field" value={editor.templateId} onChange={(e) => applyTemplate(e.target.value)}>
                <option value="">Custom server…</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.category})
                  </option>
                ))}
              </select>
            </label>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Name
            <input className="field" value={editor.name} onChange={(e) => setEditor({ ...editor, name: e.target.value })} placeholder="GitHub MCP" />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            URL
            <input className="field mono" value={editor.url} onChange={(e) => setEditor({ ...editor, url: e.target.value })} placeholder="https://api.githubcopilot.com/mcp" />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Transport
              <select className="field" value={editor.transport} onChange={(e) => setEditor({ ...editor, transport: e.target.value })}>
                {TRANSPORTS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Auth type
              <select className="field" value={editor.authType} onChange={(e) => setEditor({ ...editor, authType: e.target.value })}>
                {AUTH_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Auth header (optional)
              <input className="field mono" value={editor.authHeader} onChange={(e) => setEditor({ ...editor, authHeader: e.target.value })} placeholder="Authorization" />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              {editor.server ? "New token (blank = keep current)" : "Token / API key"}
              <input className="field mono" type="password" value={editor.authToken} onChange={(e) => setEditor({ ...editor, authToken: e.target.value })} placeholder={editor.server?.token_masked || "ghp_…"} />
            </label>
          </div>
          {(editor.authType === "oauth2_pkce" || editor.authType === "oauth2_client_credentials") && (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>OAuth 2.0 / 2.1 Endpoints</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!editor.url.trim()}
                  onClick={async () => {
                    try {
                      const meta = await api.discoverMcpOauth(editor.url.trim());
                      setEditor((prev) => ({
                        ...prev,
                        authUrl: typeof meta.authorization_endpoint === "string" ? meta.authorization_endpoint : prev.authUrl,
                        tokenUrl: typeof meta.token_endpoint === "string" ? meta.token_endpoint : prev.tokenUrl,
                        scopes: Array.isArray(meta.scopes_supported)
                          ? meta.scopes_supported.filter((s): s is string => typeof s === "string").join(" ")
                          : prev.scopes,
                      }));
                      onToast("Discovered OAuth endpoints from server metadata");
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : "OAuth discovery failed");
                    }
                  }}
                >
                  Discover OAuth
                </Button>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  OAuth client ID
                  <input className="field mono" value={editor.clientId} onChange={(e) => setEditor({ ...editor, clientId: e.target.value })} />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  {editor.server ? "New client secret (blank = keep)" : "OAuth client secret"}
                  <input className="field mono" type="password" value={editor.clientSecret} onChange={(e) => setEditor({ ...editor, clientSecret: e.target.value })} placeholder={editor.server?.oauth_secret_configured ? "configured" : ""} />
                </label>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Authorization URL
                  <input className="field mono" value={editor.authUrl} onChange={(e) => setEditor({ ...editor, authUrl: e.target.value })} />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Token URL
                  <input className="field mono" value={editor.tokenUrl} onChange={(e) => setEditor({ ...editor, tokenUrl: e.target.value })} />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Scopes
                  <input className="field mono" value={editor.scopes} onChange={(e) => setEditor({ ...editor, scopes: e.target.value })} />
                </label>
              </div>
            </>
          )}
          <Toggle checked={editor.enabled} onChange={(next) => setEditor({ ...editor, enabled: next })} label="Enabled" />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Button variant="ghost" onClick={() => setEditor(emptyEditor)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : editor.server ? "Save changes" : "Add server"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Detail */}
      <SlideOverDrawer
        open={detail !== null}
        title={detail?.name ?? ""}
        subtitle={detail ? `${detail.transport} · ${detail.auth_type}${detail.oauth_connected ? " · connected" : ""}` : undefined}
        onClose={() => setDetail(null)}
        footer={
          detail && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Button size="sm" variant="ghost" disabled={busy === detail.id} onClick={() => void sync(detail)}>
                <RefreshCw size={13} /> Sync tools
              </Button>
              <Button size="sm" variant="ghost" disabled={busy === detail.id} onClick={() => void startOauth(detail)}>
                Authorize OAuth
              </Button>
              <Button size="sm" onClick={() => openEditor(detail)}>
                Edit
              </Button>
              <Button size="sm" variant="danger" disabled={busy === detail.id} onClick={() => void remove(detail)}>
                <Trash2 size={13} /> {confirmDelete ? "Confirm delete" : "Delete"}
              </Button>
            </div>
          )
        }
      >
        {detail && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <StatusBadge status={detail.status === "healthy" ? "ok" : "err"} label={titleCase(detail.status)} />
                <span style={{ color: "var(--text-muted)" }} className="mono">
                  {detail.tools_count} tools · checked {detail.last_checked_at ? when(detail.last_checked_at) : "never"}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 12, wordBreak: "break-all" }}>
                {detail.url}
              </div>
              {detail.last_error && <div style={{ fontSize: 12, color: "var(--err, #e5484d)" }}>{detail.last_error}</div>}
            </div>

            <UnderlineTabs
              tabs={[
                { id: "tools", label: `Tools (${detail.tools_count})` },
                { id: "execute", label: "Test a tool" },
              ]}
              value={tab}
              onChange={setTab}
            />

            {tab === "tools" ? (
              detail.tools.length === 0 ? (
                <EmptyState title="No tools discovered" detail="Press Sync tools to query this server for its tool list." />
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {detail.tools.map((t, i) => (
                    <div key={t.name ?? i} style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 10 }}>
                      <div className="mono" style={{ fontWeight: 500 }}>
                        {t.name}
                      </div>
                      {t.description && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{t.description}</div>}
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Tool
                  <select className="field" value={execTool} onChange={(e) => setExecTool(e.target.value)}>
                    <option value="">Pick a tool…</option>
                    {detail.tools.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Arguments (JSON)
                  <textarea className="field mono" rows={5} value={execArgs} onChange={(e) => setExecArgs(e.target.value)} />
                </label>
                <div>
                  <Button size="sm" variant="primary" disabled={executing || !execTool} onClick={() => void execute(detail)}>
                    <Play size={13} /> {executing ? "Running…" : "Execute"}
                  </Button>
                </div>
                {execResult && (
                  <pre className="mono" style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 10, fontSize: 11, maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>
                    {execResult}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}
      </SlideOverDrawer>
    </div>
  );
}
