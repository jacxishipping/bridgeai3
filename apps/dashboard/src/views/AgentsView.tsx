import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bot, Play, RefreshCw, Send, Trash2 } from "lucide-react";
import type { ApiClient } from "../api";
import type { AgentMemoryChunk, AgentRecord, AgentRunRecord, Density, DeviceRecord } from "../types";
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
import { fmtDateTime, fmtSec, shortId, titleCase } from "../lib/format";

const PROVIDERS = ["openai", "anthropic", "gemini", "groq", "deepseek", "ollama", "custom"];

/** Backend timestamps are epoch seconds; the formatter takes milliseconds. */
function when(ts: number | null | undefined): string {
  return fmtDateTime(ts ? ts * 1000 : ts);
}

type EditorState = {
  open: boolean;
  agent: AgentRecord | null;
  name: string;
  instruction: string;
  provider: string;
  model: string;
  interval: number;
  enabled: boolean;
  deviceIds: string[];
  allowedTools: string;
};

const emptyEditor: EditorState = {
  open: false,
  agent: null,
  name: "",
  instruction: "",
  provider: "openai",
  model: "",
  interval: 300,
  enabled: true,
  deviceIds: [],
  allowedTools: "",
};

type DetailTab = "runs" | "memory";

/**
 * Custom agents are autonomous workers: an objective, a schedule, device
 * scope, memory and tool access. This is the operator surface for the
 * /api/agents API: create and tune them, run or ask one by hand, and review
 * what each run did.
 */
export function AgentsView({
  api,
  devices,
  density,
  onToast,
}: {
  api: ApiClient;
  devices: DeviceRecord[];
  density: Density;
  onToast: (msg: string) => void;
}) {
  const [agents, setAgents] = useState<AgentRecord[] | null>(null);
  const [agentLoadState, setAgentLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [agentLoadError, setAgentLoadError] = useState<string | null>(null);
  const [agentRefreshError, setAgentRefreshError] = useState<string | null>(null);
  const [agentListLoading, setAgentListLoading] = useState(true);
  const agentsLoadedRef = useRef(false);
  const agentRequestRef = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>(emptyEditor);
  const [saving, setSaving] = useState(false);

  const [detail, setDetail] = useState<AgentRecord | null>(null);
  const [tab, setTab] = useState<DetailTab>("runs");
  const [runs, setRuns] = useState<AgentRunRecord[] | null>(null);
  const [memory, setMemory] = useState<AgentMemoryChunk[] | null>(null);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [askTarget, setAskTarget] = useState<AgentRecord | null>(null);
  const [askPrompt, setAskPrompt] = useState("");
  const [askAnswer, setAskAnswer] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    const requestId = ++agentRequestRef.current;
    const hasConfirmedList = agentsLoadedRef.current;
    setAgentListLoading(true);
    if (!hasConfirmedList) {
      setAgentLoadState("loading");
      setAgentLoadError(null);
      setAgentRefreshError(null);
    }

    try {
      const result = await api.listAgents();
      if (requestId !== agentRequestRef.current) return;
      agentsLoadedRef.current = true;
      setAgents(result);
      setAgentLoadState("ready");
      setAgentLoadError(null);
      setAgentRefreshError(null);
    } catch (error) {
      if (requestId !== agentRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading agents.";
      if (agentsLoadedRef.current) {
        setAgentRefreshError(message);
      } else {
        setAgentLoadState("error");
        setAgentLoadError(message);
      }
    } finally {
      if (requestId === agentRequestRef.current) setAgentListLoading(false);
    }
  }, [api]);

  useEffect(() => {
    agentRequestRef.current += 1;
    agentsLoadedRef.current = false;
    setAgents(null);
    setAgentLoadState("loading");
    setAgentLoadError(null);
    setAgentRefreshError(null);
    setAgentListLoading(true);
    void load();
    return () => {
      agentRequestRef.current += 1;
    };
  }, [load]);

  const openEditor = (agent: AgentRecord | null) => {
    setEditor({
      open: true,
      agent,
      name: agent?.name ?? "",
      instruction: agent?.instruction ?? "",
      provider: agent?.provider ?? "openai",
      model: agent?.model ?? "",
      interval: agent?.interval_seconds ?? 300,
      enabled: agent?.enabled ?? true,
      deviceIds: agent?.device_ids ?? [],
      allowedTools: (agent?.allowed_tools ?? []).join(", "),
    });
  };

  const save = async () => {
    if (!editor.name.trim() || !editor.instruction.trim()) {
      onToast("Name and objective are required");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: editor.name.trim(),
        instruction: editor.instruction.trim(),
        provider: editor.provider,
        model: editor.model.trim() || null,
        device_ids: editor.deviceIds,
        interval_seconds: editor.interval,
        enabled: editor.enabled,
        allowed_tools: editor.allowedTools
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      };
      if (editor.agent) {
        await api.updateAgent(editor.agent.id, payload);
        onToast(`Updated ${payload.name}`);
      } else {
        await api.createAgent(payload);
        onToast(`Created ${payload.name}`);
      }
      setEditor(emptyEditor);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const runNow = async (agent: AgentRecord) => {
    setBusy(agent.id);
    try {
      await api.runAgent(agent.id);
      onToast(`Queued a run for ${agent.name}`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Run failed");
    } finally {
      setBusy(null);
    }
  };

  const openDetail = async (agent: AgentRecord) => {
    setDetail(agent);
    setTab("runs");
    setRuns(null);
    setMemory(null);
    setMemoryDraft("");
    setConfirmDelete(false);
    try {
      const [r, m] = await Promise.all([api.listAgentRuns(agent.id), api.listAgentMemory(agent.id)]);
      setRuns(r);
      setMemory(m);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not load agent details");
    }
  };

  const remove = async (agent: AgentRecord) => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(agent.id);
    try {
      await api.deleteAgent(agent.id);
      onToast(`Deleted ${agent.name}`);
      setDetail(null);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusy(null);
    }
  };

  const addMemory = async () => {
    if (!detail || !memoryDraft.trim()) return;
    try {
      await api.addAgentMemory(detail.id, { content: memoryDraft.trim() });
      setMemoryDraft("");
      setMemory(await api.listAgentMemory(detail.id));
      onToast("Memory chunk added");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not add memory");
    }
  };

  const clearMemory = async () => {
    if (!detail) return;
    try {
      await api.clearAgentMemory(detail.id);
      setMemory(await api.listAgentMemory(detail.id));
      onToast("Memory cleared");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not clear memory");
    }
  };

  const ask = async () => {
    if (!askTarget || !askPrompt.trim()) return;
    setAsking(true);
    setAskAnswer(null);
    try {
      const res = await api.askAgent(askTarget.id, askPrompt.trim());
      setAskAnswer(res.response || "(the agent returned no text)");
      await load();
    } catch (err) {
      setAskAnswer(`Error: ${err instanceof Error ? err.message : "ask failed"}`);
    } finally {
      setAsking(false);
    }
  };

  const counts = useMemo(() => {
    const list = agents ?? [];
    return {
      total: list.length,
      active: list.filter((a) => a.enabled).length,
      failing: list.filter((a) => a.consecutive_failures > 0).length,
    };
  }, [agents]);

  const columns: Column<AgentRecord>[] = useMemo(
    () => [
      {
        key: "name",
        label: "Agent",
        cell: (a) => (
          <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontWeight: 500 }}>{a.name}</span>
            <span style={{ fontSize: 11, color: "var(--text-muted)", maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {a.instruction}
            </span>
          </span>
        ),
        sortValue: (a) => a.name,
      },
      {
        key: "status",
        label: "Status",
        width: 120,
        cell: (a) =>
          a.enabled ? (
            <StatusBadge
              status={a.status === "failed" ? "err" : a.status === "running" ? "warn" : "ok"}
              label={titleCase(a.status)}
            />
          ) : (
            <StatusBadge status="muted" label="Paused" />
          ),
        sortValue: (a) => (a.enabled ? a.status : "paused"),
      },
      {
        key: "model",
        label: "Model",
        width: 160,
        hideBelow: 900,
        mono: true,
        cell: (a) => `${a.provider}${a.model ? ` · ${a.model}` : ""}`,
        sortValue: (a) => `${a.provider}${a.model ?? ""}`,
      },
      {
        key: "devices",
        label: "Devices",
        width: 180,
        hideBelow: 760,
        cell: (a) => (
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {a.devices.length ? a.devices.map((d) => d.name).join(", ") : "none"}
          </span>
        ),
        sortValue: (a) => a.devices.length,
      },
      {
        key: "interval",
        label: "Every",
        width: 90,
        hideBelow: 900,
        mono: true,
        cell: (a) => fmtSec(a.interval_seconds),
        sortValue: (a) => a.interval_seconds,
      },
      {
        key: "runs",
        label: "Runs",
        width: 100,
        align: "end",
        mono: true,
        cell: (a) => (
          <span>
            {a.run_count}
            {a.consecutive_failures > 0 && (
              <span style={{ color: "var(--err, #e5484d)" }}> · {a.consecutive_failures} fail</span>
            )}
          </span>
        ),
        sortValue: (a) => a.run_count,
      },
      {
        key: "lastRun",
        label: "Last run",
        width: 140,
        hideBelow: 900,
        cell: (a) => (a.last_run_at ? when(a.last_run_at) : "Never"),
        sortValue: (a) => a.last_run_at ?? 0,
      },
      {
        key: "actions",
        label: "",
        width: 130,
        align: "end",
        cell: (a) => (
          <span style={{ display: "inline-flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
            <Button size="sm" variant="ghost" disabled={busy === a.id || !a.enabled} onClick={() => void runNow(a)} title="Run now">
              <Play size={13} /> Run
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setAskTarget(a);
                setAskPrompt("");
                setAskAnswer(null);
              }}
              title="Ask this agent"
            >
              <Send size={13} /> Ask
            </Button>
          </span>
        ),
      },
    ],
    [busy, runNow],
  );

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">Agents</h1>
        <p className="page-sub">
          Autonomous agents that work your fleet on a schedule, with their own memory and tool access.
        </p>
      </div>

      <SurfaceCard>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 18, fontSize: 12, color: "var(--text-muted)" }} className="mono">
            <span>{agentLoadState === "ready" ? counts.total : "—"} total</span>
            <span>{agentLoadState === "ready" ? counts.active : "—"} active</span>
            <span>{agentLoadState === "ready" ? counts.failing : "—"} failing</span>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <Button variant="ghost" size="sm" disabled={agentListLoading} onClick={() => void load()}>
              <RefreshCw size={14} /> {agentListLoading && agentLoadState === "ready" ? "Refreshing…" : "Refresh"}
            </Button>
            <Button variant="primary" size="sm" onClick={() => openEditor(null)}>
              <Bot size={14} /> New agent
            </Button>
          </div>
        </div>
      </SurfaceCard>

      <SurfaceCard>
        {agentLoadState === "loading" ? (
          <div role="status" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Loading agents…</span>
            <div className="skel" style={{ height: 14, borderRadius: 6 }} />
          </div>
        ) : agentLoadState === "error" ? (
          <StateBanner
            kind="offline"
            title="Couldn't load agents"
            detail={agentLoadError ?? "The Control Plane did not return a usable agents list."}
            action={<Button size="sm" disabled={agentListLoading} onClick={() => void load()}>Retry</Button>}
          />
        ) : (
          <>
            {agentRefreshError && (
              <div style={{ padding: "10px 12px 0" }}>
                <StateBanner
                  kind="degraded"
                  title="Couldn't refresh agents"
                  detail={`Showing the last confirmed agent list. ${agentRefreshError}`}
                  action={
                    <Button size="sm" disabled={agentListLoading} onClick={() => void load()}>
                      {agentListLoading ? "Refreshing…" : "Retry"}
                    </Button>
                  }
                />
              </div>
            )}
            {(agents ?? []).length === 0 ? (
              <EmptyState
                title="No agents yet"
                detail="An agent is an objective plus a schedule. Create one to let it inspect devices, run tools and keep memory between runs."
                action={
                  <Button variant="primary" size="sm" onClick={() => openEditor(null)}>
                    Create the first agent
                  </Button>
                }
              />
            ) : (
              <DataTable
                columns={columns}
                rows={agents ?? []}
                rowKey={(a) => a.id}
                density={density === "compact" ? "compact" : "normal"}
                onRowClick={(a) => void openDetail(a)}
                caption="Custom agents"
              />
            )}
          </>
        )}
      </SurfaceCard>

      {/* Create / edit */}
      <Modal open={editor.open} title={editor.agent ? `Edit ${editor.agent.name}` : "New agent"} onClose={() => setEditor(emptyEditor)} maxWidth={640}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Name
            <input
              className="field"
              value={editor.name}
              onChange={(e) => setEditor({ ...editor, name: e.target.value })}
              placeholder="Nightly fleet health sweep"
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Objective
            <textarea
              className="field"
              rows={5}
              value={editor.instruction}
              onChange={(e) => setEditor({ ...editor, instruction: e.target.value })}
              placeholder="Check disk usage and failed services on every assigned device, summarize, and remember anything that needs follow-up."
            />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 140px", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Provider
              <select className="field" value={editor.provider} onChange={(e) => setEditor({ ...editor, provider: e.target.value })}>
                {PROVIDERS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Model (optional)
              <input className="field" value={editor.model} onChange={(e) => setEditor({ ...editor, model: e.target.value })} placeholder="gpt-4o-mini" />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Every (seconds)
              <input
                className="field"
                type="number"
                min={30}
                max={86400}
                value={editor.interval}
                onChange={(e) => setEditor({ ...editor, interval: Number(e.target.value) || 300 })}
              />
            </label>
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Allowed tools (comma separated, empty = default set)
            <input className="field mono" value={editor.allowedTools} onChange={(e) => setEditor({ ...editor, allowedTools: e.target.value })} placeholder="get_system_info, run_shell" />
          </label>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            Devices
            <div style={{ maxHeight: 150, overflow: "auto", border: "1px solid var(--border-hair)", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              {devices.length === 0 && <span style={{ color: "var(--text-muted)" }}>No devices enrolled yet.</span>}
              {devices.map((d) => (
                <label key={d.id} style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={editor.deviceIds.includes(d.id)}
                    onChange={(e) =>
                      setEditor({
                        ...editor,
                        deviceIds: e.target.checked ? [...editor.deviceIds, d.id] : editor.deviceIds.filter((x) => x !== d.id),
                      })
                    }
                  />
                  <span>{d.name}</span>
                  <span style={{ color: "var(--text-muted)" }}>· {d.os || "unknown"}</span>
                </label>
              ))}
            </div>
          </div>
          <Toggle checked={editor.enabled} onChange={(next) => setEditor({ ...editor, enabled: next })} label="Enabled (runs on its interval)" />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Button variant="ghost" onClick={() => setEditor(emptyEditor)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : editor.agent ? "Save changes" : "Create agent"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Detail drawer */}
      <SlideOverDrawer
        open={detail !== null}
        title={detail?.name ?? ""}
        subtitle={detail ? `${shortId(detail.id)} · ${detail.provider}${detail.model ? ` · ${detail.model}` : ""}` : undefined}
        onClose={() => setDetail(null)}
        footer={
          detail && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Button size="sm" variant="ghost" disabled={busy === detail.id || !detail.enabled} onClick={() => void runNow(detail)}>
                <Play size={13} /> Run now
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setAskTarget(detail);
                  setAskPrompt("");
                  setAskAnswer(null);
                }}
              >
                <Send size={13} /> Ask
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
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <StatusBadge status={detail.enabled ? "ok" : "muted"} label={detail.enabled ? titleCase(detail.status) : "Paused"} />
                <span style={{ color: "var(--text-muted)" }} className="mono">
                  every {fmtSec(detail.interval_seconds)} · {detail.devices.length} device{detail.devices.length === 1 ? "" : "s"}
                </span>
              </div>
              <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.5 }}>{detail.instruction}</div>
              {detail.last_result && (
                <div style={{ fontSize: 12, color: "var(--text-muted)", whiteSpace: "pre-wrap" }}>
                  Last result: {detail.last_result}
                </div>
              )}
            </div>

            <UnderlineTabs
              tabs={[
                { id: "runs", label: "Runs" },
                { id: "memory", label: "Memory" },
              ]}
              value={tab}
              onChange={setTab}
            />

            {tab === "runs" ? (
              runs === null ? (
                <span style={{ color: "var(--text-muted)" }}>Loading runs…</span>
              ) : runs.length === 0 ? (
                <EmptyState title="No runs yet" detail="Runs appear here after the agent executes on its schedule or when you press Run now." />
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {runs.map((r) => (
                    <div key={r.id} style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 10, display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                        <StatusBadge status={r.status === "completed" ? "ok" : r.status === "failed" ? "err" : "warn"} label={titleCase(r.status)} />
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }} className="mono">
                          {when(r.started_at)}
                          {r.duration_ms ? ` · ${r.duration_ms} ms` : ""}
                        </span>
                      </div>
                      {r.response && <div style={{ fontSize: 12, whiteSpace: "pre-wrap" }}>{r.response}</div>}
                      {r.error && <div style={{ fontSize: 12, color: "var(--err, #e5484d)", whiteSpace: "pre-wrap" }}>{r.error}</div>}
                    </div>
                  ))}
                </div>
              )
            ) : memory === null ? (
              <span style={{ color: "var(--text-muted)" }}>Loading memory…</span>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", gap: 8 }}>
                  <textarea className="field" rows={3} value={memoryDraft} onChange={(e) => setMemoryDraft(e.target.value)} placeholder="Add a memory chunk the agent will recall in later runs…" style={{ flex: 1 }} />
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <Button size="sm" variant="primary" disabled={!memoryDraft.trim()} onClick={() => void addMemory()}>
                      Add
                    </Button>
                    <Button size="sm" variant="ghost" disabled={memory.length === 0} onClick={() => void clearMemory()}>
                      Clear all
                    </Button>
                  </div>
                </div>
                {memory.length === 0 ? (
                  <span style={{ color: "var(--text-muted)" }}>No memory chunks.</span>
                ) : (
                  memory.map((c, i) => (
                    <div key={c.id ?? i} style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 10, fontSize: 12, whiteSpace: "pre-wrap" }}>
                      {c.content}
                      {(c.project || c.task) && (
                        <div style={{ marginTop: 4, color: "var(--text-muted)" }} className="mono">
                          {c.project ? `project: ${c.project}` : ""} {c.task ? `task: ${c.task}` : ""}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </SlideOverDrawer>

      {/* Ask */}
      <Modal open={askTarget !== null} title={`Ask ${askTarget?.name ?? ""}`} onClose={() => setAskTarget(null)} maxWidth={560}>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <textarea
            className="field"
            rows={4}
            value={askPrompt}
            onChange={(e) => setAskPrompt(e.target.value)}
            placeholder="What should the agent do right now?"
          />
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <Button variant="primary" disabled={asking || !askPrompt.trim()} onClick={() => void ask()}>
              {asking ? "Thinking…" : "Send"}
            </Button>
          </div>
          {askAnswer && (
            <div style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 10, fontSize: 12, whiteSpace: "pre-wrap", maxHeight: 320, overflow: "auto" }}>
              {askAnswer}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
