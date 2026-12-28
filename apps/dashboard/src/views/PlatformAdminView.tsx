import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Database,
  Download,
  Flag,
  Gauge,
  GitBranch,
  HardDrive,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import type { ApiClient } from "../api";
import type { BackupItem, DeviceRecord, MemorySnippetRecord, TenantUsageSummary } from "../types";
import { Button, Chip, StateBanner, SurfaceCard } from "../components/ui";
import { fmtBytes, fmtDateTime, titleCase } from "../lib/format";

function when(ts: number | null | undefined): string {
  return fmtDateTime(ts ? ts * 1000 : ts);
}

function num(source: Record<string, unknown> | null, key: string): number | null {
  const v = source?.[key];
  return typeof v === "number" ? v : null;
}

function usageBar(label: string, used: number, max: number, pct: number) {
  return (
    <div key={label} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
        <span>{label}</span>
        <span className="mono" style={{ color: "var(--text-muted)" }}>
          {used} / {max} ({pct}%)
        </span>
      </div>
      <div style={{ height: 6, borderRadius: 3, background: "var(--border-hair, #2a2a2a)", overflow: "hidden" }}>
        <div
          style={{
            width: `${Math.min(100, pct)}%`,
            height: "100%",
            background: pct >= 90 ? "var(--err, #e5484d)" : pct >= 70 ? "var(--warn, #e2a03f)" : "var(--ok, #3fb950)",
          }}
        />
      </div>
    </div>
  );
}

/**
 * Platform administration: the smaller operator surfaces that previously had
 * API support but no UI. One screen keeps them together instead of spreading
 * thin panels across the big views.
 */
export function PlatformAdminView({
  api,
  devices,
  tenant,
  onToast,
}: {
  api: ApiClient;
  devices: DeviceRecord[];
  tenant: string;
  onToast: (msg: string) => void;
}) {
  const [features, setFeatures] = useState<Record<string, { enabled: boolean; env_var: string; description: string }> | null>(null);
  const [checklist, setChecklist] = useState<Record<string, unknown> | null>(null);
  const [metrics, setMetrics] = useState<Record<string, unknown> | null>(null);
  const [usage, setUsage] = useState<TenantUsageSummary | null>(null);
  const [usageLoadState, setUsageLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [usageLoadError, setUsageLoadError] = useState<string | null>(null);
  const [usageRefreshError, setUsageRefreshError] = useState<string | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const usageLoadedRef = useRef(false);
  const usageRequestRef = useRef(0);
  const usageTenantRef = useRef(tenant);
  const [snippets, setSnippets] = useState<MemorySnippetRecord[] | null>(null);
  const [snippetsBlocked, setSnippetsBlocked] = useState(false);
  const [backups, setBackups] = useState<{ items: BackupItem[]; backend: string } | null>(null);
  const [version, setVersion] = useState<{ control_plane_version: string; git_commit: string; git_branch: string; system_time: number } | null>(null);
  const [activity, setActivity] = useState<Record<string, unknown> | null>(null);
  const [curated, setCurated] = useState<Array<Record<string, unknown>> | null>(null);
  const [timelineId, setTimelineId] = useState("");
  const [timelineResult, setTimelineResult] = useState<string | null>(null);
  const [timelineBusy, setTimelineBusy] = useState(false);
  const [recoverRole, setRecoverRole] = useState("");
  const [recoverDevice, setRecoverDevice] = useState("");
  const [recoverResult, setRecoverResult] = useState<string | null>(null);
  const [recoverBusy, setRecoverBusy] = useState(false);

  const [retentionDays, setRetentionDays] = useState(365);
  const [retentionResult, setRetentionResult] = useState<string | null>(null);
  const [retentionBusy, setRetentionBusy] = useState(false);

  const [mtlsDevice, setMtlsDevice] = useState("");
  const [mtlsFp, setMtlsFp] = useState("");
  const [mtlsBusy, setMtlsBusy] = useState(false);

  const [snipWorkspace, setSnipWorkspace] = useState("");
  const [snipTitle, setSnipTitle] = useState("");
  const [snipContent, setSnipContent] = useState("");
  const [snipSource, setSnipSource] = useState("");
  const [snipBusy, setSnipBusy] = useState(false);

  const loadTenantUsage = useCallback(async () => {
    if (usageTenantRef.current !== tenant) {
      usageTenantRef.current = tenant;
      usageLoadedRef.current = false;
      setUsage(null);
      setUsageLoadState("loading");
      setUsageLoadError(null);
      setUsageRefreshError(null);
    }

    const requestId = ++usageRequestRef.current;
    const hasConfirmedUsage = usageLoadedRef.current;
    setUsageLoading(true);
    if (!hasConfirmedUsage) {
      setUsageLoadState("loading");
      setUsageLoadError(null);
      setUsageRefreshError(null);
    } else {
      setUsageRefreshError(null);
    }

    try {
      const result = await api.getTenantUsage(tenant);
      if (requestId !== usageRequestRef.current) return;
      usageLoadedRef.current = true;
      setUsage(result);
      setUsageLoadState("ready");
      setUsageLoadError(null);
      setUsageRefreshError(null);
    } catch (error) {
      if (requestId !== usageRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Could not load tenant usage.";
      if (usageLoadedRef.current) {
        setUsageRefreshError(message);
      } else {
        setUsageLoadState("error");
        setUsageLoadError(message);
      }
    } finally {
      if (requestId === usageRequestRef.current) setUsageLoading(false);
    }
  }, [api, tenant]);

  const load = useCallback(async () => {
    void loadTenantUsage();
    const [f, m, s, b, v, a, c, chk] = await Promise.allSettled([
      api.getFeatures(),
      api.getMetricsSummary(),
      api.listMemorySnippets(),
      api.listBackups(),
      api.getFleetVersion(),
      api.getLiveActivity(30),
      api.listCuratedWorkflows(),
      api.getProductionChecklist(),
    ]);
    if (f.status === "fulfilled") setFeatures(f.value.features);
    if (m.status === "fulfilled") setMetrics(m.value);
    if (chk.status === "fulfilled") setChecklist(chk.value);
    if (s.status === "fulfilled") {
      setSnippets(s.value.items);
      setSnippetsBlocked(false);
    } else {
      setSnippets([]);
      setSnippetsBlocked(true);
    }
    if (b.status === "fulfilled") setBackups(b.value);
    if (v.status === "fulfilled") setVersion(v.value);
    if (a.status === "fulfilled") setActivity(a.value);
    setCurated(c.status === "fulfilled" ? c.value.templates : []);
  }, [api, loadTenantUsage]);

  useEffect(() => {
    void load();
  }, [load]);

  const addSnippet = async () => {
    if (!snipTitle.trim() || !snipContent.trim()) {
      onToast("Title and content are required");
      return;
    }
    setSnipBusy(true);
    try {
      await api.createMemorySnippet({
        workspace: snipWorkspace.trim(),
        title: snipTitle.trim(),
        content: snipContent.trim(),
        source: snipSource.trim(),
      });
      setSnipTitle("");
      setSnipContent("");
      setSnipSource("");
      const list = await api.listMemorySnippets();
      setSnippets(list.items);
      onToast("Memory snippet saved");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save snippet");
    } finally {
      setSnipBusy(false);
    }
  };

  const removeSnippet = async (id: string) => {
    try {
      await api.deleteMemorySnippet(id);
      setSnippets((prev) => (prev ? prev.filter((s) => s.id !== id) : prev));
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not delete snippet");
    }
  };

  const createBackup = async () => {
    try {
      await api.createBackup();
      setBackups(await api.listBackups());
      onToast("Backup created");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Backup failed");
    }
  };

  const download = async (filename: string) => {
    try {
      const blob = await api.downloadBackup(filename);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Download failed");
    }
  };

  const applyRetention = async () => {
    setRetentionBusy(true);
    setRetentionResult(null);
    try {
      const res = await api.applyAuditRetention(retentionDays);
      setRetentionResult(`Kept ${res.retention_days} days · deleted ${res.deleted_count} audit records`);
      onToast("Audit retention applied");
    } catch (err) {
      setRetentionResult(`Error: ${err instanceof Error ? err.message : "retention failed"}`);
    } finally {
      setRetentionBusy(false);
    }
  };

  const setMtls = async () => {
    if (!mtlsDevice || !mtlsFp.trim()) {
      onToast("Pick a device and paste a fingerprint");
      return;
    }
    setMtlsBusy(true);
    try {
      const res = await api.setDeviceMtlsFingerprint(mtlsDevice, mtlsFp.trim());
      onToast(`mTLS fingerprint set for ${res.device_id}`);
      setMtlsFp("");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not set fingerprint");
    } finally {
      setMtlsBusy(false);
    }
  };

  const loadTimeline = async () => {
    if (!timelineId.trim()) return;
    setTimelineBusy(true);
    setTimelineResult(null);
    try {
      const res = await api.getWorkflowTimeline(timelineId.trim());
      setTimelineResult(JSON.stringify(res, null, 2));
    } catch (err) {
      setTimelineResult(`Error: ${err instanceof Error ? err.message : "timeline failed"}`);
    } finally {
      setTimelineBusy(false);
    }
  };

  const recover = async () => {
    if (!recoverRole.trim()) {
      onToast("Enter the role to recover (e.g. supervisor)");
      return;
    }
    setRecoverBusy(true);
    setRecoverResult(null);
    try {
      const res = await api.recoverSupervisor(recoverRole.trim(), recoverDevice || undefined);
      setRecoverResult(JSON.stringify(res));
      onToast("Supervisor recovery requested");
    } catch (err) {
      setRecoverResult(`Error: ${err instanceof Error ? err.message : "recovery failed"}`);
    } finally {
      setRecoverBusy(false);
    }
  };

  const featureEntries = features ? Object.entries(features).sort((a, b) => Number(b[1].enabled) - Number(a[1].enabled) || a[0].localeCompare(b[0])) : [];

  const metricRows: Array<[string, string]> = [
    ["queue_depth", "Queue depth"],
    ["running_tasks", "Running tasks"],
    ["completed_1h", "Completed (1h)"],
    ["failed_1h", "Failed (1h)"],
    ["dead_letter_pending", "Dead-letter pending"],
    ["avg_task_duration_sec", "Avg task duration (s)"],
    ["online_devices", "Online devices"],
  ];

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 className="page-title">Platform admin</h1>
          <p className="page-sub">Feature flags, metrics, tenant quotas, memory, backups and fleet-wide settings.</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          <RefreshCw size={14} /> Refresh all
        </Button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 16 }}>
        {/* Production readiness checklist */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <ShieldCheck size={15} /> Production readiness checklist
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, maxHeight: 260, overflow: "auto" }}>
            {checklist === null ? (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading…</span>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Chip active={Boolean(checklist.ready)}>{checklist.ready ? "ready" : "needs attention"}</Chip>
                  {typeof checklist.profile === "string" && (
                    <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      profile: {checklist.profile}
                    </span>
                  )}
                </div>
                {Array.isArray(checklist.issues) && checklist.issues.length > 0 ? (
                  (checklist.issues as Array<Record<string, unknown>>).map((issue, idx) => (
                    <div key={idx} style={{ fontSize: 12, display: "flex", flexDirection: "column", gap: 2 }}>
                      <span className="mono" style={{ fontWeight: 500 }}>
                        [{String(issue.severity ?? "info")}] {String(issue.code ?? issue.check ?? "check")}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {String(issue.message ?? issue.detail ?? "")}
                      </span>
                    </div>
                  ))
                ) : (
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>No blocking issues reported.</span>
                )}
              </>
            )}
          </div>
        </SurfaceCard>

        {/* Feature flags */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Flag size={15} /> Feature flags
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, maxHeight: 260, overflow: "auto" }}>
            {features === null && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading…</span>}
            {featureEntries.map(([name, info]) => (
              <div key={name} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Chip active={info.enabled}>{info.enabled ? "on" : "off"}</Chip>
                  <span style={{ fontSize: 12, fontWeight: 500 }}>{name}</span>
                </div>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {info.env_var} · {info.description}
                </span>
              </div>
            ))}
          </div>
        </SurfaceCard>

        {/* Metrics */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Gauge size={15} /> Metrics (last hour)
          </h2>
          <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {metricRows.map(([key, label]) => (
              <div key={key} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, borderBottom: "1px solid var(--border-hair)", padding: "4px 0" }}>
                <span style={{ color: "var(--text-muted)" }}>{label}</span>
                <span className="mono">{metrics ? (num(metrics, key) ?? "—") : "…"}</span>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 8, fontSize: 11, color: "var(--text-muted)" }}>Snapshot {metrics ? when(num(metrics, "ts")) : "not loaded"}</div>
        </SurfaceCard>

        {/* Tenant usage */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Database size={15} /> Tenant usage · {tenant}
          </h2>
          {usage === null && usageLoadState === "loading" && (
            <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading tenant usage…</span>
          )}
          {usage === null && usageLoadState === "error" && (
            <StateBanner
              kind="offline"
              title="Couldn't load tenant usage"
              detail={usageLoadError ?? "The Control Plane did not return a tenant usage summary."}
              action={
                <Button size="sm" disabled={usageLoading} onClick={() => void loadTenantUsage()}>
                  {usageLoading ? "Retrying…" : "Retry"}
                </Button>
              }
            />
          )}
          {usage !== null && (
            <>
              {usageLoading && (
                <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>Refreshing tenant usage…</span>
              )}
              {usageRefreshError && (
                <StateBanner
                  kind="degraded"
                  title="Couldn't refresh tenant usage"
                  detail={`Showing the last confirmed summary. ${usageRefreshError}`}
                  action={
                    <Button size="sm" disabled={usageLoading} onClick={() => void loadTenantUsage()}>
                      {usageLoading ? "Retrying…" : "Retry"}
                    </Button>
                  }
                />
              )}
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontSize: 12 }}>
                  Plan <b>{titleCase(usage.plan_tier)}</b> · status <b>{titleCase(usage.status)}</b>
                </div>
                {usageBar("Devices", usage.usage.active_devices, usage.quotas.max_devices, usage.utilization_pct.devices)}
                {usageBar("Streams", usage.usage.active_streams, usage.quotas.max_concurrent_streams, usage.utilization_pct.streams)}
                {usageBar("Daily tasks", usage.usage.daily_tasks, usage.quotas.max_daily_tasks, usage.utilization_pct.daily_tasks)}
                {usageBar("Memory chunks", usage.usage.memory_chunks, usage.quotas.max_memory_chunks, usage.utilization_pct.memory_chunks)}
              </div>
            </>
          )}
        </SurfaceCard>

        {/* Governed memory */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <HardDrive size={15} /> Governed memory
          </h2>
          {snippetsBlocked && (
            <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Governed memory is unavailable (feature flag off or insufficient role).
            </p>
          )}
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <input className="field" placeholder="Workspace (optional)" value={snipWorkspace} onChange={(e) => setSnipWorkspace(e.target.value)} />
              <input className="field" placeholder="Source (e.g. runbook URL)" value={snipSource} onChange={(e) => setSnipSource(e.target.value)} />
            </div>
            <input className="field" placeholder="Title" value={snipTitle} onChange={(e) => setSnipTitle(e.target.value)} />
            <textarea className="field" rows={3} placeholder="What should the agent remember?" value={snipContent} onChange={(e) => setSnipContent(e.target.value)} />
            <div>
              <Button size="sm" variant="primary" disabled={snipBusy} onClick={() => void addSnippet()}>
                Add snippet
              </Button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220, overflow: "auto" }}>
              {snippets?.map((s) => (
                <div key={s.id} style={{ border: "1px solid var(--border-hair)", borderRadius: 8, padding: 8, fontSize: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <b>{s.title}</b>
                    <Button size="sm" variant="ghost" onClick={() => void removeSnippet(s.id)}>
                      Delete
                    </Button>
                  </div>
                  <div style={{ color: "var(--text-muted)", whiteSpace: "pre-wrap" }}>{s.content}</div>
                  <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                    {s.workspace || "global"} · {s.source || "no source"} · {s.created_by}
                  </div>
                </div>
              ))}
              {snippets?.length === 0 && !snippetsBlocked && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>No snippets stored.</span>}
            </div>
          </div>
        </SurfaceCard>

        {/* Backups */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Database size={15} /> Backups {backups ? `(${backups.backend})` : ""}
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            <div>
              <Button size="sm" onClick={() => void createBackup()}>
                Create backup
              </Button>
            </div>
            {backups?.items.length === 0 && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>No backups yet.</span>}
            {backups?.items.map((b) => (
              <div key={b.filename} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12, borderBottom: "1px solid var(--border-hair)", paddingBottom: 4 }}>
                <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                  {b.filename}
                </span>
                <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                  {fmtBytes(b.size_bytes)} · {when(b.created_at)}
                </span>
                <Button size="sm" variant="ghost" onClick={() => void download(b.filename)} title="Download">
                  <Download size={13} />
                </Button>
              </div>
            ))}
          </div>
        </SurfaceCard>

        {/* Fleet version + mTLS */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <KeyRound size={15} /> Fleet version & device mTLS
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, fontSize: 12 }}>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 12px" }}>
              <span style={{ color: "var(--text-muted)" }}>Control plane</span>
              <span className="mono">{version?.control_plane_version ?? "…"}</span>
              <span style={{ color: "var(--text-muted)" }}>Git</span>
              <span className="mono">
                {version ? `${version.git_branch}@${version.git_commit}` : "…"}
              </span>
              <span style={{ color: "var(--text-muted)" }}>Server time</span>
              <span className="mono">{version ? when(version.system_time) : "…"}</span>
            </div>
            <div style={{ height: 1, background: "var(--border-hair)", margin: "4px 0" }} />
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ color: "var(--text-muted)" }}>Pin a device mTLS fingerprint</span>
              <select className="field" value={mtlsDevice} onChange={(e) => setMtlsDevice(e.target.value)}>
                <option value="">Pick a device…</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} ({d.id})
                  </option>
                ))}
              </select>
              <input className="field mono" placeholder="SHA-256 fingerprint" value={mtlsFp} onChange={(e) => setMtlsFp(e.target.value)} />
              <div>
                <Button size="sm" disabled={mtlsBusy} onClick={() => void setMtls()}>
                  Set fingerprint
                </Button>
              </div>
            </div>
          </div>
        </SurfaceCard>

        {/* Audit retention */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <ShieldCheck size={15} /> Audit retention
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8, fontSize: 12 }}>
            <span style={{ color: "var(--text-muted)" }}>Delete audit records older than the given number of days (30–3650).</span>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input
                className="field mono"
                type="number"
                min={30}
                max={3650}
                value={retentionDays}
                onChange={(e) => setRetentionDays(Number(e.target.value) || 365)}
                style={{ width: 120 }}
              />
              <span style={{ color: "var(--text-muted)" }}>days</span>
              <Button size="sm" variant="danger" disabled={retentionBusy} onClick={() => void applyRetention()}>
                {retentionBusy ? "Applying…" : "Apply retention"}
              </Button>
            </div>
            {retentionResult && <span className="mono">{retentionResult}</span>}
          </div>
        </SurfaceCard>

        {/* Workflows & supervisor */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <GitBranch size={15} /> Workflows & supervisor
          </h2>
          <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ color: "var(--text-muted)" }}>Curated read-only diagnostic templates</span>
              {curated?.length === 0 && <span style={{ color: "var(--text-muted)" }}>None available (feature flag off).</span>}
              {curated?.slice(0, 6).map((t, i) => (
                <div key={String(t.id ?? i)} style={{ borderLeft: "2px solid var(--border-hair)", paddingLeft: 8 }}>
                  <div style={{ fontWeight: 500 }}>{String(t.name ?? t.id ?? "template")}</div>
                  <div style={{ color: "var(--text-muted)" }}>
                    {String(t.description ?? "")}
                    {Array.isArray(t.steps) ? ` · ${(t.steps as unknown[]).length} steps` : ""}
                  </div>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input className="field mono" placeholder="Workflow ID for timeline" value={timelineId} onChange={(e) => setTimelineId(e.target.value)} style={{ flex: 1 }} />
              <Button size="sm" disabled={timelineBusy} onClick={() => void loadTimeline()}>
                Timeline
              </Button>
            </div>
            {timelineResult && (
              <pre className="mono" style={{ maxHeight: 180, overflow: "auto", fontSize: 10, border: "1px solid var(--border-hair)", borderRadius: 8, padding: 8 }}>
                {timelineResult}
              </pre>
            )}
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input className="field mono" placeholder="Role (e.g. supervisor)" value={recoverRole} onChange={(e) => setRecoverRole(e.target.value)} style={{ flex: 1 }} />
              <select className="field" value={recoverDevice} onChange={(e) => setRecoverDevice(e.target.value)} style={{ width: 160 }}>
                <option value="">Any device</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
              <Button size="sm" variant="danger" disabled={recoverBusy} onClick={() => void recover()}>
                Recover
              </Button>
            </div>
            {recoverResult && <span className="mono">{recoverResult}</span>}
          </div>
        </SurfaceCard>

        {/* Live activity */}
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Activity size={15} /> Live activity
          </h2>
          {activity === null ? (
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading…</span>
          ) : (
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
              <div style={{ display: "flex", gap: 16 }}>
                <span>Active tasks: <b>{(activity.items as unknown[] | undefined)?.length ?? 0}</b></span>
                <span>Recent failures: <b>{(activity.recent_failures as unknown[] | undefined)?.length ?? 0}</b></span>
                <span>Running agents: <b>{(activity.running_agents as unknown[] | undefined)?.length ?? 0}</b></span>
              </div>
              {(activity.agents_with_errors as Array<{ name?: string; consecutive_failures?: number; last_error?: string }> | undefined)?.map((a, i) => (
                <div key={i} style={{ borderLeft: "2px solid var(--err, #e5484d)", paddingLeft: 8 }}>
                  <b>{a.name}</b> · {a.consecutive_failures} consecutive failures
                  {a.last_error && <div style={{ color: "var(--text-muted)" }}>{a.last_error}</div>}
                </div>
              ))}
              {(activity.items as Array<{ tool?: string; status?: string; device_id?: string }> | undefined)?.slice(0, 8).map((t, i) => (
                <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span className="mono">{t.tool}</span>
                  <span style={{ color: "var(--text-muted)" }}>{t.status} · {t.device_id}</span>
                </div>
              ))}
              {activity.emergency_stop === true && <div style={{ color: "var(--err, #e5484d)" }}>Emergency stop is active.</div>}
            </div>
          )}
        </SurfaceCard>
      </div>
    </div>
  );
}
