import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUpDown, Download, ExternalLink, Play, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import type { ApiClient } from "../api";
import type { DeadLetterRecord, DeviceRecord, TaskRecord, TraceTimeline } from "../types";
import {
  Button,
  Chip,
  Modal,
  SlideOverDrawer,
  StateBanner,
  StatusBadge,
  SurfaceCard,
  TimelineFeed,
  Toggle,
  UnderlineTabs,
} from "../components/ui";

const PAGE_SIZE = 10;

const TASK_TEMPLATES: Array<{ label: string; tool: string; args: Record<string, unknown>; maxAttempts: string }> = [
  { label: "System Info", tool: "get_system_info", args: {}, maxAttempts: "2" },
  { label: "Resource Usage", tool: "get_resource_usage", args: {}, maxAttempts: "2" },
  { label: "Network Info", tool: "get_network_info", args: {}, maxAttempts: "2" },
  { label: "List Processes", tool: "list_processes", args: { limit: 25 }, maxAttempts: "2" },
  { label: "Docker Containers", tool: "docker_ps", args: {}, maxAttempts: "1" },
  { label: "Disk Usage", tool: "get_disk_usage", args: {}, maxAttempts: "2" },
];

function summarizeTaskResult(raw: string | null | undefined): {
  redactionCount: number;
  summary: string;
} {
  if (!raw) return { redactionCount: 0, summary: "No result payload recorded yet." };
  const redactionCount = (raw.match(/\[REDACTED[^\]]*\]|\*\*\*REDACTED\*\*\*/gi) || []).length;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      const exitCode = "returncode" in parsed ? ` · exit=${String(parsed.returncode)}` : "";
      const errMsg = typeof parsed.error === "string" ? ` · error: ${parsed.error.slice(0, 80)}` : "";
      return {
        redactionCount,
        summary: `JSON object (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? "…" : ""})${exitCode}${errMsg}`,
      };
    }
  } catch {
    // Plain text output
  }
  const lines = raw.split(/\r?\n/).filter(Boolean);
  return {
    redactionCount,
    summary: `Text payload · ${lines.length} line${lines.length === 1 ? "" : "s"} · ${raw.length} chars`,
  };
}

export function TasksView({
  api,
  tasks,
  devices,
  onRefresh,
  onToast,
  onInspectTrace,
}: {
  api: ApiClient;
  tasks: TaskRecord[];
  devices: DeviceRecord[];
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
  onInspectTrace?: (traceId: string) => void;
}) {
  const [viewTab, setViewTab] = useState<"tasks" | "dlq">("tasks");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<"created_at" | "tool" | "status">("created_at");
  const [asc, setAsc] = useState(false);
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [serverPageItems, setServerPageItems] = useState<TaskRecord[] | null>(null);
  const [serverTotal, setServerTotal] = useState<number | null>(null);
  const pagedRequestRef = useRef(0);

  // Dead-letter queue state (Release 2)
  const [dlqItems, setDlqItems] = useState<DeadLetterRecord[]>([]);
  const [includeReplayed, setIncludeReplayed] = useState(false);
  const [dlqLoading, setDlqLoading] = useState(true);
  const [dlqLoadState, setDlqLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [dlqLoadError, setDlqLoadError] = useState<string | null>(null);
  const [dlqRefreshError, setDlqRefreshError] = useState<string | null>(null);
  const dlqLoadedRef = useRef(false);
  const dlqRequestRef = useRef(0);
  const [dlqBusyId, setDlqBusyId] = useState<string | null>(null);

  /** Export the visible task list. Same JSONL shape as the audit export. */
  async function handleExportJsonl() {
    try {
      const rows = tasks.map((t) => ({
        id: t.id,
        device_id: t.device_id,
        tool: t.tool,
        tier: t.tier ?? null,
        status: t.status,
        attempt: t.attempt ?? 1,
        created_by: t.created_by ?? null,
        created_at: t.created_at,
        updated_at: t.updated_at,
        trace_id: t.trace_id ?? null,
      }));
      const blob = new Blob(
        rows.map((r) => JSON.stringify(r) + "\n"),
        { type: "application/x-ndjson;charset=utf-8" },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "tasks.jsonl";
      a.click();
      URL.revokeObjectURL(url);
      onToast(`Exported ${rows.length} tasks as JSONL`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Export failed");
    }
  }

  // Inspector Drawer
  const [inspectedTask, setInspectedTask] = useState<TaskRecord | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskRecord | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [taskTrace, setTaskTrace] = useState<TraceTimeline | null>(null);
  const [taskEvents, setTaskEvents] = useState<Array<{ id: string; event: string; created_at: number; detail_json?: string }>>([]);
  const [timelineState, setTimelineState] = useState<"loading" | "ready" | "partial" | "error">("loading");
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const inspectorRequestRef = useRef(0);
  const timelineRequestRef = useRef(0);
  const [rerunConfirmOpen, setRerunConfirmOpen] = useState(false);
  const [rerunning, setRerunning] = useState(false);

  // Dispatch Modal
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [targetDevice, setTargetDevice] = useState(devices[0]?.id ?? "local");
  const [toolName, setToolName] = useState("get_system_info");
  const [argsJson, setArgsJson] = useState("{}");
  const [maxAttempts, setMaxAttempts] = useState("1");
  const [preflight, setPreflight] = useState<Record<string, unknown> | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadDlq = useCallback(async () => {
    const requestId = ++dlqRequestRef.current;
    const hasConfirmedList = dlqLoadedRef.current;
    setDlqLoading(true);
    if (!hasConfirmedList) {
      setDlqLoadState("loading");
      setDlqLoadError(null);
      setDlqRefreshError(null);
    }

    try {
      const response: unknown = await api.listDeadLetterTasks(includeReplayed);
      if (!response || typeof response !== "object" || Array.isArray(response)) {
        throw new Error("The Control Plane returned an invalid dead-letter queue response.");
      }
      const payload = response as Record<string, unknown>;
      if (
        !Array.isArray(payload.items) ||
        typeof payload.count !== "number" ||
        !Number.isInteger(payload.count) ||
        payload.count < 0
      ) {
        throw new Error("The Control Plane returned an incomplete dead-letter queue response.");
      }
      if (requestId !== dlqRequestRef.current) return;
      dlqLoadedRef.current = true;
      setDlqItems(payload.items as DeadLetterRecord[]);
      setDlqLoadState("ready");
      setDlqLoadError(null);
      setDlqRefreshError(null);
    } catch (error) {
      if (requestId !== dlqRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading the dead-letter queue.";
      if (dlqLoadedRef.current) {
        setDlqRefreshError(message);
      } else {
        setDlqLoadState("error");
        setDlqLoadError(message);
      }
    } finally {
      if (requestId === dlqRequestRef.current) setDlqLoading(false);
    }
  }, [api, includeReplayed]);

  useEffect(() => {
    dlqRequestRef.current += 1;
    dlqLoadedRef.current = false;
    setDlqItems([]);
    setDlqLoadState("loading");
    setDlqLoadError(null);
    setDlqRefreshError(null);
    setDlqLoading(true);
    void loadDlq();
    return () => {
      dlqRequestRef.current += 1;
    };
  }, [loadDlq]);

  const unreplayedDlqCount = useMemo(
    () => dlqItems.filter((item) => !item.replayed_task_id).length,
    [dlqItems],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks
      .filter((t) => {
        if (filterStatus !== "all" && t.status !== filterStatus) return false;
        if (!q) return true;
        return (
          t.id.toLowerCase().includes(q) ||
          t.tool.toLowerCase().includes(q) ||
          t.device_id.toLowerCase().includes(q) ||
          (t.trace_id || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (sortKey === "created_at") {
          const av = a.created_at ?? 0;
          const bv = b.created_at ?? 0;
          return asc ? av - bv : bv - av;
        }
        const av = String(a[sortKey] ?? "").toLowerCase();
        const bv = String(b[sortKey] ?? "").toLowerCase();
        return asc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
  }, [tasks, filterStatus, query, sortKey, asc]);

  useEffect(() => {
    const useServerPaging = viewTab === "tasks" && !query.trim() && sortKey === "created_at" && !asc;
    if (!useServerPaging) {
      setServerPageItems(null);
      setServerTotal(null);
      return;
    }
    const reqId = ++pagedRequestRef.current;
    void api
      .listTasksPaged({
        status: filterStatus,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      })
      .then((res) => {
        if (reqId !== pagedRequestRef.current) return;
        setServerPageItems(res.items);
        setServerTotal(res.total);
      })
      .catch(() => {
        if (reqId !== pagedRequestRef.current) return;
        setServerPageItems(null);
        setServerTotal(null);
      });
  }, [api, viewTab, filterStatus, page, query, sortKey, asc, tasks]);

  const usingServerPage = serverPageItems !== null && serverTotal !== null && !query.trim() && sortKey === "created_at" && !asc;
  const totalPages = Math.max(1, Math.ceil((usingServerPage ? serverTotal : filtered.length) / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const slice = usingServerPage ? serverPageItems : filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  function statusKind(s: string): "ok" | "warn" | "err" | "muted" {
    if (s === "completed") return "ok";
    if (s === "queued" || s === "running" || s === "needs_approval") return "warn";
    if (s === "failed" || s === "timed_out") return "err";
    return "muted";
  }

  async function loadTaskTimeline(taskId: string, traceId: string | undefined, inspectorRequestId: number) {
    const requestId = ++timelineRequestRef.current;
    const isCurrent = () =>
      inspectorRequestId === inspectorRequestRef.current && requestId === timelineRequestRef.current;

    setTimelineState("loading");
    setTimelineError(null);
    setTaskTrace(null);
    setTaskEvents([]);

    let traceError: string | null = null;
    if (traceId) {
      try {
        const trace = await api.getTrace(traceId);
        if (!isCurrent()) return;
        setTaskTrace(trace);
        setTimelineState("ready");
        return;
      } catch (error) {
        if (!isCurrent()) return;
        traceError = error instanceof Error ? error.message : "Trace request failed.";
      }
    }

    try {
      const events = await api.getTaskEvents(taskId);
      if (!isCurrent()) return;
      setTaskEvents(events);
      if (traceError) {
        setTimelineState("partial");
        setTimelineError(`The full trace could not be loaded. Showing task events only. ${traceError}`);
      } else {
        setTimelineState("ready");
      }
    } catch (error) {
      if (!isCurrent()) return;
      const eventsError = error instanceof Error ? error.message : "Task events request failed.";
      setTimelineState("error");
      setTimelineError(
        traceError
          ? `Neither the full trace nor task events could be loaded. Trace: ${traceError} Events: ${eventsError}`
          : eventsError,
      );
    }
  }

  function closeTaskDrawer() {
    inspectorRequestRef.current += 1;
    timelineRequestRef.current += 1;
    setInspectedTask(null);
    setLoadingDetail(false);
    setTimelineState("loading");
    setTimelineError(null);
  }

  async function openTaskDrawer(task: TaskRecord) {
    const inspectorRequestId = ++inspectorRequestRef.current;
    setInspectedTask(task);
    setTaskDetail(task);
    setTaskTrace(null);
    setTaskEvents([]);
    setTimelineState("loading");
    setTimelineError(null);
    setRerunConfirmOpen(false);
    setLoadingDetail(true);
    let full = task;
    try {
      full = await api.getTask(task.id);
      if (inspectorRequestId !== inspectorRequestRef.current) return;
      setTaskDetail(full);
    } catch {
      // Keep projected task data if detail fetch fails
    } finally {
      if (inspectorRequestId === inspectorRequestRef.current) setLoadingDetail(false);
    }
    if (inspectorRequestId !== inspectorRequestRef.current) return;
    await loadTaskTimeline(task.id, full.trace_id || task.trace_id, inspectorRequestId);
  }

  async function handlePreflight() {
    if (!toolName.trim()) return;
    setPreflightLoading(true);
    try {
      const res = await api.simulatePolicy(toolName.trim());
      setPreflight(res);
    } catch (err) {
      setPreflight({ decision: "error", reason: err instanceof Error ? err.message : "Preflight failed" });
    } finally {
      setPreflightLoading(false);
    }
  }

  async function handleRerunTask(task: TaskRecord) {
    setRerunning(true);
    try {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = task.args_json ? (JSON.parse(task.args_json) as Record<string, unknown>) : {};
      } catch {
        parsedArgs = {};
      }
      const res = await api.submitTask({
        device_id: task.device_id,
        tool: task.tool,
        args: parsedArgs,
        max_attempts: task.max_attempts ?? 1,
      });
      setRerunConfirmOpen(false);
      onToast(`Re-ran ${task.tool} as ${String(res.task_id || "new task")}`);
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Re-run failed");
    } finally {
      setRerunning(false);
    }
  }

  async function handleDispatch() {
    setSubmitting(true);
    try {
      const parsedArgs = argsJson.trim() ? (JSON.parse(argsJson) as Record<string, unknown>) : {};
      const attempts = Math.max(1, Math.min(5, Number(maxAttempts) || 1));
      await api.submitTask({
        device_id: targetDevice || devices[0]?.id || "local",
        tool: toolName.trim(),
        args: parsedArgs,
        max_attempts: attempts,
      });
      setDispatchOpen(false);
      onToast(`Task ${toolName} queued (max attempts: ${attempts})`);
      await onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to queue task");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReplayDlq(item: DeadLetterRecord) {
    setDlqBusyId(item.id);
    try {
      const res = await api.replayDeadLetterTask(item.id);
      onToast(`Replayed ${item.task_id} as new task ${String(res.task_id || "")}`);
      await Promise.all([loadDlq(), onRefresh()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Replay failed");
    } finally {
      setDlqBusyId(null);
    }
  }

  async function handlePurgeDlq(item: DeadLetterRecord) {
    setDlqBusyId(item.id);
    try {
      await api.deleteDeadLetterTask(item.id);
      onToast(`Purged dead-letter entry ${item.id}`);
      await loadDlq();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Purge requires admin role");
    } finally {
      setDlqBusyId(null);
    }
  }

  function toggleSort(k: "created_at" | "tool" | "status") {
    if (sortKey === k) setAsc((v) => !v);
    else {
      setSortKey(k);
      setAsc(k !== "created_at");
    }
  }

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div>
          <h1 className="page-title">
            Task Explorer &amp; Dead-Letter Queue
          </h1>
          <p className="page-sub">
            Inspect remote tool invocations, retry budgets, dead-lettered failures, and end-to-end traces.
          </p>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          <Button size="sm" onClick={() => void handleExportJsonl()}>
            <Download size={13} /> Export JSONL
          </Button>
          <Button
            size="sm"
            onClick={async () => {
              const res = await api.clearFinishedTasks();
              onToast(`Cleared ${res.deleted_count} finished tasks`);
              await onRefresh();
            }}
          >
            <Trash2 size={13} /> Clear Finished
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              if (!targetDevice && devices[0]) setTargetDevice(devices[0].id);
              setDispatchOpen(true);
            }}
          >
            <Plus size={14} /> Run Task
          </Button>
        </div>
      </div>

      <UnderlineTabs
        value={viewTab}
        onChange={setViewTab}
        tabs={[
          { id: "tasks", label: `All Tasks (${tasks.length})` },
          {
            id: "dlq",
            label: `Dead-Letter Queue (${unreplayedDlqCount})`,
          },
        ]}
      />

      {viewTab === "tasks" ? (
        <SurfaceCard style={{ overflow: "hidden" }}>
          <div
            style={{
              padding: "12px 16px",
              borderBottom: "1px solid var(--border-hair)",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <input
                type="text"
                className="field"
                style={{ width: 250 }}
                placeholder="Search task ID, tool, device, trace"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
              />
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {(["all", "completed", "queued", "running", "needs_approval", "failed", "timed_out"] as const).map(
                  (st) => (
                    <Chip
                      key={st}
                      active={filterStatus === st}
                      onClick={() => {
                        setFilterStatus(st);
                        setPage(1);
                      }}
                    >
                      {st === "all" ? "All" : st.replace("_", " ")}
                    </Chip>
                  ),
                )}
              </div>
            </div>

            <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {selectedIds.size} selected
            </span>
          </div>

          <div className="table-wrap">
            <table className="saas-table">
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    <input
                      type="checkbox"
                      checked={slice.length > 0 && slice.every((t) => selectedIds.has(t.id))}
                      onChange={(e) => {
                        const next = new Set(selectedIds);
                        if (e.target.checked) slice.forEach((t) => next.add(t.id));
                        else slice.forEach((t) => next.delete(t.id));
                        setSelectedIds(next);
                      }}
                    />
                  </th>
                  <th>Task ID</th>
                  <th style={{ cursor: "pointer" }} onClick={() => toggleSort("tool")}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      Tool <ArrowUpDown size={12} />
                    </span>
                  </th>
                  <th>Node</th>
                  <th style={{ cursor: "pointer" }} onClick={() => toggleSort("status")}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      Status <ArrowUpDown size={12} />
                    </span>
                  </th>
                  <th>Trace</th>
                  <th style={{ cursor: "pointer" }} onClick={() => toggleSort("created_at")}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      Created <ArrowUpDown size={12} />
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {slice.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ textAlign: "center", padding: 28, color: "var(--text-muted)" }}>
                      No tasks match your filter.
                    </td>
                  </tr>
                ) : (
                  slice.map((t) => (
                    <tr key={t.id} style={{ cursor: "pointer" }} onClick={() => void openTaskDrawer(t)}>
                      <td onClick={(e) => e.stopPropagation()} style={{ cursor: "default" }}>
                        <input
                          type="checkbox"
                          checked={selectedIds.has(t.id)}
                          onChange={(e) => {
                            const next = new Set(selectedIds);
                            if (e.target.checked) next.add(t.id);
                            else next.delete(t.id);
                            setSelectedIds(next);
                          }}
                        />
                      </td>
                      <td className="mono" style={{ fontWeight: 500 }}>
                        {t.id}
                        {Boolean(t.dead_lettered) && (
                          <span
                            className="mono"
                            style={{
                              marginLeft: 6,
                              fontSize: 10,
                              padding: "1px 5px",
                              borderRadius: 4,
                              background: "rgba(239,68,68,0.16)",
                              color: "var(--err)",
                            }}
                          >
                            DLQ
                          </span>
                        )}
                      </td>
                      <td>
                        <div>{t.tool}</div>
                        {(t.max_attempts ?? 1) > 1 && (
                          <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            attempt {t.attempt ?? 0}/{t.max_attempts}
                          </div>
                        )}
                      </td>
                      <td className="mono" style={{ color: "var(--text-secondary)" }}>
                        {t.device_id}
                      </td>
                      <td>
                        <StatusBadge status={statusKind(t.status)} label={t.status} />
                        {t.failure_class && (
                          <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                            {t.failure_class}
                          </div>
                        )}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        {t.trace_id ? (
                          <Chip
                            onClick={() => onInspectTrace?.(t.trace_id!)}
                          >
                            <span className="mono" style={{ fontSize: 11 }}>
                              {t.trace_id.slice(0, 14)}…
                            </span>
                          </Chip>
                        ) : (
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>—</span>
                        )}
                      </td>
                      <td className="mono" style={{ color: "var(--text-muted)" }}>
                        {t.created_at ? new Date(t.created_at * 1000).toLocaleTimeString() : "—"}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div
            style={{
              padding: "10px 16px",
              borderTop: "1px solid var(--border-hair)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <span>
              Page {safePage} of {totalPages} ({filtered.length} tasks)
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <Button size="sm" disabled={safePage <= 1} onClick={() => setPage((p) => p - 1)}>
                Prev
              </Button>
              <Button size="sm" disabled={safePage >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          </div>
        </SurfaceCard>
      ) : (
        <SurfaceCard style={{ overflow: "hidden" }}>
          <div
            style={{
              padding: "12px 16px",
              borderBottom: "1px solid var(--border-hair)",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 500 }}>
              <AlertTriangle size={15} style={{ color: "var(--warn)" }} />
              Dead-Lettered Tasks ({dlqLoadState === "ready" ? dlqItems.length : "—"})
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-secondary)" }}>
                <Toggle checked={includeReplayed} onChange={setIncludeReplayed} />
                Include replayed
              </label>
              <Button size="sm" disabled={dlqLoading} onClick={() => void loadDlq()}>
                <RefreshCw size={12} /> {dlqLoading && dlqLoadState === "ready" ? "Refreshing…" : "Refresh"}
              </Button>
            </div>
          </div>

          {dlqLoadState === "ready" && dlqRefreshError && (
            <div style={{ padding: "10px 12px 0" }}>
              <StateBanner
                kind="degraded"
                title="Couldn't refresh the dead-letter queue"
                detail={`Showing the last confirmed list. ${dlqRefreshError}`}
                action={
                  <Button size="sm" disabled={dlqLoading} onClick={() => void loadDlq()}>
                    {dlqLoading ? "Refreshing…" : "Retry"}
                  </Button>
                }
              />
            </div>
          )}

          <div className="table-wrap">
            <table className="saas-table">
              <thead>
                <tr>
                  <th>DLQ / Task</th>
                  <th>Tool &amp; Node</th>
                  <th>Failure Classification</th>
                  <th>Attempts</th>
                  <th>Trace</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {dlqLoadState === "loading" ? (
                  <tr>
                    <td colSpan={6} style={{ padding: 20 }}>
                      <div role="status" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading dead-letter queue…</span>
                        <div className="skel" style={{ height: 14, borderRadius: 6 }} />
                      </div>
                    </td>
                  </tr>
                ) : dlqLoadState === "error" ? (
                  <tr>
                    <td colSpan={6} style={{ padding: 12 }}>
                      <StateBanner
                        kind="offline"
                        title="Couldn't load the dead-letter queue"
                        detail={dlqLoadError ?? "The Control Plane did not return a usable dead-letter queue."}
                        action={<Button size="sm" disabled={dlqLoading} onClick={() => void loadDlq()}>Retry</Button>}
                      />
                    </td>
                  </tr>
                ) : dlqItems.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: "center", padding: 28, color: "var(--text-muted)" }}>
                      No dead-lettered tasks. Exhausted retries and lease timeouts appear here.
                    </td>
                  </tr>
                ) : (
                  dlqItems.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <div className="mono" style={{ fontWeight: 500, fontSize: 12 }}>{item.task_id}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {item.id} · {new Date(item.created_at * 1000).toLocaleString()}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 500 }}>{item.tool}</div>
                        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          node: {item.device_id}
                        </div>
                      </td>
                      <td>
                        <StatusBadge status="err" label={item.failure_class || "permanent"} />
                        <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 3, maxWidth: 260 }}>
                          {item.failure_reason || item.last_error || "—"}
                        </div>
                      </td>
                      <td className="mono">{item.attempts}</td>
                      <td>
                        {item.trace_id ? (
                          <Chip onClick={() => onInspectTrace?.(item.trace_id!)}>
                            <span className="mono" style={{ fontSize: 11 }}>
                              {item.trace_id.slice(0, 14)}…
                            </span>
                          </Chip>
                        ) : (
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>—</span>
                        )}
                      </td>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          {item.replayed_task_id ? (
                            <StatusBadge status="ok" label={`Replayed → ${item.replayed_task_id}`} />
                          ) : (
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={dlqBusyId === item.id}
                              onClick={() => void handleReplayDlq(item)}
                            >
                              <RotateCcw size={11} /> Replay
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={dlqBusyId === item.id}
                            onClick={() => void handlePurgeDlq(item)}
                          >
                            <Trash2 size={11} />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </SurfaceCard>
      )}

      {/* Run Task Modal */}
      <Modal
        open={dispatchOpen}
        title="Dispatch Remote Task"
        onClose={() => {
          setDispatchOpen(false);
          setPreflight(null);
        }}
        maxWidth={540}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>
            <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
              Quick Templates (Tier 1 Read-Only Diagnostics):
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {TASK_TEMPLATES.map((tpl) => (
                <Chip
                  key={tpl.tool}
                  active={toolName === tpl.tool}
                  onClick={() => {
                    setToolName(tpl.tool);
                    setArgsJson(JSON.stringify(tpl.args, null, 2));
                    setMaxAttempts(tpl.maxAttempts);
                    setPreflight(null);
                  }}
                >
                  {tpl.label}
                </Chip>
              ))}
            </div>
          </div>

          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 5 }}>
              Target Device
            </label>
            <select
              className="field mono"
              value={targetDevice}
              onChange={(e) => setTargetDevice(e.target.value)}
            >
              <option value="local">local (Control Plane Host)</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.id} · {d.revoked ? "revoked" : d.status})
                </option>
              ))}
            </select>
          </div>
          <div className="split-2">
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 5 }}>
                Tool Name
              </label>
              <input
                type="text"
                className="field mono"
                value={toolName}
                onChange={(e) => {
                  setToolName(e.target.value);
                  setPreflight(null);
                }}
                placeholder="get_system_info, list_processes"
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 5 }}>
                Max Attempts (Idempotent Retry)
              </label>
              <select
                className="field mono"
                value={maxAttempts}
                onChange={(e) => setMaxAttempts(e.target.value)}
              >
                <option value="1">1 (no auto-retry)</option>
                <option value="2">2 attempts</option>
                <option value="3">3 attempts</option>
                <option value="5">5 attempts</option>
              </select>
            </div>
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 5 }}>
              Arguments (JSON)
            </label>
            <textarea
              rows={3}
              className="field mono"
              value={argsJson}
              onChange={(e) => setArgsJson(e.target.value)}
            />
          </div>

          {preflight && (
            <SurfaceCard style={{ padding: 12, background: "var(--bg-raised)" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                <span style={{ fontSize: 12, fontWeight: 500 }}>Dry-Run / Policy Preflight</span>
                <StatusBadge
                  status={
                    preflight.decision === "allowed" || preflight.allowed === true
                      ? "ok"
                      : preflight.decision === "needs_approval"
                        ? "warn"
                        : "err"
                  }
                  label={String(preflight.decision ?? (preflight.allowed ? "allowed" : "denied"))}
                />
              </div>
              <div className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                Tier {String(preflight.tier ?? "?")} · {String(preflight.reason ?? "Evaluated against live global policy")}
              </div>
            </SurfaceCard>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, paddingTop: 8 }}>
            <Button size="sm" disabled={preflightLoading || !toolName.trim()} onClick={() => void handlePreflight()}>
              <ShieldCheck size={13} /> {preflightLoading ? "Checking..." : "Dry-Run Preflight"}
            </Button>
            <div style={{ display: "flex", gap: 8 }}>
              <Button variant="ghost" onClick={() => setDispatchOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" disabled={submitting} onClick={() => void handleDispatch()}>
                {submitting ? "Queueing..." : "Queue Task"}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* Slide-Over Task Inspector */}
      <SlideOverDrawer
        open={Boolean(inspectedTask)}
        title={inspectedTask ? `Task · ${inspectedTask.tool}` : "Task Inspector"}
        subtitle={inspectedTask?.id}
        onClose={closeTaskDrawer}
        footer={
          inspectedTask && (
            <>
              {taskDetail && (
                <Button
                  size="sm"
                  disabled={rerunning}
                  onClick={() => {
                    if ((taskDetail.tier ?? 1) >= 3) {
                      setRerunConfirmOpen(true);
                    } else {
                      void handleRerunTask(taskDetail);
                    }
                  }}
                >
                  <Play size={12} /> {rerunning ? "Re-running..." : "Re-Run"}
                </Button>
              )}
              {taskDetail?.trace_id && onInspectTrace && (
                <Button
                  onClick={() => {
                    const tid = taskDetail.trace_id!;
                    closeTaskDrawer();
                    onInspectTrace(tid);
                  }}
                >
                  <ExternalLink size={12} /> Inspect Trace
                </Button>
              )}
              {(inspectedTask.status === "queued" || inspectedTask.status === "running") && (
                <Button
                  variant="danger"
                  onClick={async () => {
                    await api.cancelTask(inspectedTask.id);
                    onToast(`Cancelled ${inspectedTask.id}`);
                    closeTaskDrawer();
                    await onRefresh();
                  }}
                >
                  Cancel Task
                </Button>
              )}
              <Button variant="primary" onClick={closeTaskDrawer}>
                Close
              </Button>
            </>
          )
        }
      >
        {taskDetail && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {rerunConfirmOpen && (
              <StateBanner
                kind="denied"
                title={`Confirm guarded re-run of Tier ${taskDetail.tier ?? 3} tool`}
                detail={`Re-running ${taskDetail.tool} on ${taskDetail.device_id} may have side effects and will go through policy/approval gates again.`}
                action={
                  <div style={{ display: "flex", gap: 6 }}>
                    <Button size="sm" variant="ghost" onClick={() => setRerunConfirmOpen(false)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={rerunning}
                      onClick={() => void handleRerunTask(taskDetail)}
                    >
                      Confirm Re-Run
                    </Button>
                  </div>
                }
              />
            )}

            <SurfaceCard style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--text-muted)" }}>Status</span>
                <StatusBadge status={statusKind(taskDetail.status)} label={taskDetail.status} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--text-muted)" }}>Owner / Requested By</span>
                <span className="mono">{taskDetail.created_by || "system"}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--text-muted)" }}>Node</span>
                <span className="mono">{taskDetail.device_id}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--text-muted)" }}>Security Tier</span>
                <span className="mono">Tier {taskDetail.tier ?? 1}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--text-muted)" }}>Attempts</span>
                <span className="mono">
                  {taskDetail.attempt ?? 0} / {taskDetail.max_attempts ?? 1}
                </span>
              </div>
              {taskDetail.progress_pct != null && (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                  <span style={{ color: "var(--text-muted)" }}>Progress</span>
                  <span className="mono">
                    {taskDetail.progress_pct}% {taskDetail.status_message ? `· ${taskDetail.status_message}` : ""}
                  </span>
                </div>
              )}
              {taskDetail.failure_class && (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                  <span style={{ color: "var(--text-muted)" }}>Failure</span>
                  <span className="mono" style={{ color: "var(--err)" }}>
                    {taskDetail.failure_class}: {taskDetail.failure_reason || "—"}
                  </span>
                </div>
              )}
              {taskDetail.trace_id && (
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
                  <span style={{ color: "var(--text-muted)" }}>Trace ID</span>
                  <span className="mono" style={{ fontSize: 11 }}>{taskDetail.trace_id}</span>
                </div>
              )}
            </SurfaceCard>

            <div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
                Arguments
              </div>
              <div className="terminal">{taskDetail.args_json || "{}"}</div>
            </div>

            {(() => {
              const { redactionCount, summary } = summarizeTaskResult(taskDetail.result);
              return (
                <div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 12,
                      color: "var(--text-muted)",
                      marginBottom: 6,
                    }}
                  >
                    <span>Redacted Result Summary {loadingDetail ? "(loading...)" : ""}</span>
                    {redactionCount > 0 && (
                      <StatusBadge status="warn" label={`${redactionCount} secret(s) redacted`} />
                    )}
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 11,
                      padding: "6px 10px",
                      borderRadius: 6,
                      background: "var(--bg-raised)",
                      border: "1px solid var(--border-hair)",
                      marginBottom: 6,
                      color: "var(--text-secondary)",
                    }}
                  >
                    {summary}
                  </div>
                  <pre className="terminal" style={{ margin: 0, whiteSpace: "pre-wrap", maxHeight: 280 }}>
                    {taskDetail.result || "(No result output yet)"}
                  </pre>
                </div>
              );
            })()}

            {/* Approval-to-Audit Timeline (Release 3) */}
            <div>
              <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 8 }}>
                Approval-to-Audit Timeline
              </div>
              {timelineState === "loading" && (
                <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  Loading task timeline…
                </span>
              )}
              {(timelineState === "partial" || timelineState === "error") && (
                <StateBanner
                  kind={timelineState === "error" ? "offline" : "degraded"}
                  title={timelineState === "error" ? "Couldn't load task timeline" : "Full trace unavailable"}
                  detail={timelineError ?? "Retry to load the task timeline."}
                  action={
                    <Button
                      size="sm"
                      onClick={() => {
                        if (!inspectedTask) return;
                        void loadTaskTimeline(
                          inspectedTask.id,
                          taskDetail.trace_id || inspectedTask.trace_id,
                          inspectorRequestRef.current,
                        );
                      }}
                    >
                      <RefreshCw size={12} /> Retry
                    </Button>
                  }
                />
              )}
              {(timelineState === "ready" || timelineState === "partial") && (() => {
                const items: Array<{ id: string; title: string; meta: string; color: string; ts: number }> = [];
                if (taskTrace) {
                  for (const ap of taskTrace.approvals || []) {
                    items.push({
                      id: `ap-${ap.id}`,
                      title: `Approval ${ap.status} · ${ap.tool || taskDetail.tool}`,
                      meta: `${ap.decided_by || ap.requested_by || "operator"} · ${ap.reason || "policy gate"}`,
                      color: ap.status === "approved" ? "var(--ok)" : ap.status === "denied" ? "var(--err)" : "var(--warn)",
                      ts: ap.decided_at || ap.created_at || 0,
                    });
                  }
                  for (const ev of taskTrace.task_events || []) {
                    items.push({
                      id: `tev-${ev.id}`,
                      title: `Task event · ${ev.event}`,
                      meta: new Date(ev.created_at * 1000).toLocaleTimeString(),
                      color: "var(--accent)",
                      ts: ev.created_at,
                    });
                  }
                  for (const au of taskTrace.audit || []) {
                    items.push({
                      id: `au-${au.id}`,
                      title: `Audit · ${au.tool} (${au.decision})`,
                      meta: `${new Date(au.ts * 1000).toLocaleTimeString()} · actor=${au.actor || "system"}`,
                      color: au.decision === "denied" ? "var(--err)" : "var(--ok)",
                      ts: au.ts,
                    });
                  }
                } else {
                  for (const ev of taskEvents) {
                    items.push({
                      id: `ev-${ev.id}`,
                      title: `Task event · ${ev.event}`,
                      meta: new Date(ev.created_at * 1000).toLocaleTimeString(),
                      color: "var(--accent)",
                      ts: ev.created_at,
                    });
                  }
                }
                items.sort((a, b) => a.ts - b.ts);
                return items.length > 0 ? (
                  <TimelineFeed items={items} />
                ) : (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    No lifecycle or audit events are available for this task yet.
                  </div>
                );
              })()}
            </div>
          </div>
        )}
      </SlideOverDrawer>
    </div>
  );
}
