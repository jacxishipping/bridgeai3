import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, Terminal, Zap } from "lucide-react";
import type { ApiClient } from "../api";
import type {
  AuditRecord,
  Density,
  DeviceIntelligenceProfile,
  DeviceRecord,
  FleetTelemetrySummary,
  FleetTrendsReport,
  NavSection,
  TaskRecord,
} from "../types";
import {
  Button,
  Chip,
  StatusBadge,
  SurfaceCard,
  TimelineFeed,
} from "../components/ui";
import { TimeSeriesChart, type Sample } from "../components/TimeSeriesChart";
import { LiveLamp } from "../components/Freshness";
import { FirstRun } from "../components/EmptyState";
import { fmtClock, fmtDate } from "../lib/format";
import type { StalenessState } from "../lib/useStaleness";

export function OverviewView({
  api,
  devices,
  tasks,
  audit,
  telemetry,
  latencyMs,
  emergencyStop,
  liveSamples,
  freshness,
  density,
  incidentCount,
  onNavigate,
  onInspectDevice,
  onToast,
}: {
  api: ApiClient;
  devices: DeviceRecord[];
  tasks: TaskRecord[];
  audit: AuditRecord[];
  telemetry: FleetTelemetrySummary | null;
  latencyMs: number | null;
  emergencyStop: boolean;
  liveSamples: Sample[];
  freshness: StalenessState;
  density: Density;
  incidentCount: number;
  onNavigate: (sec: NavSection) => void;
  onInspectDevice: (device: DeviceRecord) => void;
  onToast: (msg: string) => void;
}) {
  const [trends, setTrends] = useState<FleetTrendsReport | null>(null);
  const [fleetIntel, setFleetIntel] = useState<{
    fleet_health_score: number;
    total_anomalies: number;
    optimal_devices: number;
    devices: DeviceIntelligenceProfile[];
  } | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // Incidents have their own view now; Overview only shows the count from App.
  const loadAnalytics = useCallback(async () => {
    const [tr, intel] = await Promise.all([
      api.getFleetTrends(14).catch(() => null),
      api.getFleetIntelligence().catch(() => null),
    ]);
    if (tr) setTrends(tr);
    if (intel) {
      setFleetIntel({
        fleet_health_score: intel.fleet_health_score,
        total_anomalies: intel.total_anomalies,
        optimal_devices: intel.optimal_devices,
        devices: intel.devices || [],
      });
    }
  }, [api]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics, tasks.length, devices.length]);

  const intelByDevice = useMemo(() => {
    const map = new Map<string, DeviceIntelligenceProfile>();
    for (const d of fleetIntel?.devices ?? []) map.set(d.device_id, d);
    return map;
  }, [fleetIntel]);

  async function runSuggestedAction(deviceId: string, tool: string, title: string) {
    const key = `${deviceId}:${tool}`;
    setActionBusy(key);
    try {
      await api.submitTask({ device_id: deviceId, tool, args: {} });
      onToast(`Queued suggested action: ${title}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to queue suggested action");
    } finally {
      setActionBusy(null);
    }
  }

  async function handleExportCsv() {
    try {
      const csv = await api.downloadFleetTrendsCsv(14);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "fleet-trends.csv";
      a.click();
      URL.revokeObjectURL(url);
      onToast("Downloaded 14-day fleet trends CSV");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "CSV export failed");
    }
  }

  const onlineDevices = devices.filter((d) => d.status === "online" && !d.revoked).length;
  const pendingOrRunning = tasks.filter(
    (t) => t.status === "queued" || t.status === "running" || t.status === "needs_approval",
  ).length;
  const failedTasks = tasks.filter((t) => t.status === "failed").length;

  const avgCpu = telemetry?.avg_cpu_percent;
  const avgMem = telemetry?.avg_memory_percent;

  // Real daily points from fleet analytics. `date` is a real calendar day, so
  // the x-axis is wall-clock time — never a sample index pretending to be one.
  const trendSamples = useMemo<Sample[]>(
    () =>
      (trends?.trends ?? []).map((p) => ({
        t: Date.parse(`${p.date}T00:00:00Z`) || 0,
        values: {
          cpu: typeof p.avg_cpu_percent === "number" ? p.avg_cpu_percent : null,
          mem: typeof p.avg_memory_percent === "number" ? p.avg_memory_percent : null,
        },
      })),
    [trends],
  );

  const reportingNodes = useMemo(
    () =>
      (telemetry?.devices ?? []).filter(
        (d) => typeof d.telemetry?.cpu_percent === "number" || typeof d.telemetry?.memory_percent === "number",
      ).length,
    [telemetry],
  );

  // Real per-node readings only, highest CPU first. Never fabricated samples.
  const rankedNodes = useMemo(
    () =>
      [...(telemetry?.devices ?? [])]
        .filter(
          (d) =>
            typeof d.telemetry?.cpu_percent === "number" ||
            typeof d.telemetry?.memory_percent === "number",
        )
        .sort(
          (a, b) => (b.telemetry?.cpu_percent ?? -1) - (a.telemetry?.cpu_percent ?? -1),
        )
        .slice(0, 8),
    [telemetry],
  );

  const timelineItems = audit.slice(0, 5).map((a) => ({
    id: a.id,
    title: `${a.tool || "event"} · ${a.decision}`,
    meta: `${new Date(a.ts * 1000).toLocaleTimeString()} · ${a.actor || "system"}${
      a.device_id ? ` · ${a.device_id}` : ""
    }`,
    color:
      a.decision === "allowed" || a.decision === "executed"
        ? "var(--ok)"
        : a.decision === "denied"
          ? "var(--err)"
          : "var(--accent)",
  }));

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
          <h1 className="page-title text-balance">
            Fleet Overview
          </h1>
          <p className="page-sub text-pretty">
            Live fleet status, telemetry, and recent activity from the control plane.
          </p>
        </div>

        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
        <div className="link-stat-value" style={{ flexWrap: "wrap", gap: 16 }}>
          {fleetIntel && (
            <span className="mono tnum" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              <span
                className={`lamp ${
                  fleetIntel.fleet_health_score >= 80
                    ? "lamp-ok"
                    : fleetIntel.fleet_health_score >= 50
                      ? "lamp-warn"
                      : "lamp-err"
                }`}
                aria-hidden="true"
              />
              {fleetIntel.fleet_health_score}/100 health
              <span style={{ color: "var(--text-muted)" }}>
                · {fleetIntel.optimal_devices} optimal · {fleetIntel.total_anomalies} anomalies
              </span>
            </span>
          )}
          <span className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <span className={`lamp ${reportingNodes > 0 ? "lamp-ok" : ""}`} aria-hidden="true" />
            {reportingNodes > 0
              ? `${reportingNodes} node${reportingNodes === 1 ? "" : "s"} reporting`
              : "No telemetry"}
          </span>
          {incidentCount > 0 && (
            <button
              type="button"
              className="link-stat-value mono"
              style={{ background: "transparent", border: 0, cursor: "pointer", color: "var(--warn)", padding: 0 }}
              onClick={() => onNavigate("incidents")}
            >
              <span className="lamp lamp-warn" aria-hidden="true" />
              {incidentCount} incident{incidentCount === 1 ? "" : "s"}
            </button>
          )}
        </div>
        </div>
      </div>

      {devices.length === 0 && (
        <FirstRun
          step={1}
          total={3}
          title="Enroll one node"
          detail="Nothing streams until a device is enrolled. Install the agent on a machine you want the console to manage — one is enough to start."
          command={{
            label: "Linux and macOS",
            os: "linux",
            text: `curl -sSL ${typeof window !== "undefined" ? window.location.origin : ""}/install.sh | sudo bash -s -- --control-url ${typeof window !== "undefined" ? window.location.origin : ""} --admin-token <token>`,
          }}
          action={
            <Button size="sm" variant="primary" onClick={() => onNavigate("devices")}>
              Open enrollment
            </Button>
          }
        />
      )}

      {/* Stats — label, figure, change. Numbers only. Figures announce on
          change so a screen reader is not left staring at a moving number. */}
      <div className="kpi-grid">
        <SurfaceCard className="stat">
          <span className="stat-label">Online nodes</span>
          <span className="stat-value tnum" aria-live="polite">
            {onlineDevices}
          </span>
          <span className="stat-delta">
            of {devices.length} enrolled
            {reportingNodes > 0 ? ` · ${reportingNodes} with telemetry` : ""}
          </span>
        </SurfaceCard>

        <SurfaceCard className="stat">
          <span className="stat-label">Control plane latency</span>
          <span className="stat-value lead tnum" aria-live="polite">
            {latencyMs !== null ? `${latencyMs} ms` : "—"}
          </span>
          <span className="stat-delta">
            <LiveLamp freshness={freshness.freshness} ariaLabel={`Telemetry ${freshness.freshness}`} />{" "}
            {latencyMs !== null ? "Round trip" : "Not connected"}
          </span>
        </SurfaceCard>

        <SurfaceCard className="stat">
          <span className="stat-label">Active and queued tasks</span>
          <span className="stat-value tnum" aria-live="polite">
            {pendingOrRunning}
          </span>
          <span className="stat-delta">{failedTasks} failed</span>
        </SurfaceCard>

        <SurfaceCard className="stat">
          <span className="stat-label">Guardrail</span>
          <span className="stat-value" style={{ fontSize: 20 }}>
            <StatusBadge
              status={emergencyStop ? "err" : "ok"}
              label={emergencyStop ? "Lockdown active" : "Armed and enforcing"}
            />
          </span>
          <span className="stat-delta">
            {emergencyStop ? "Fleet control is halted" : "Policy is enforced"}
          </span>
        </SurfaceCard>
      </div>

      {/* One lead chart, then a narrower list — never two equal charts.
          The lead is a real daily window from fleet analytics (dates, not
          sample indices). The live buffer below it is explicitly labelled
          "since page load" so nobody reads it as history it is not. */}
      <div className="split-wide">
        <SurfaceCard className="chart-frame">
          <TimeSeriesChart
            title="Fleet CPU and memory"
            caption={
              trends
                ? trends.summary.total_devices > 0
                  ? `Daily average across ${trends.summary.total_devices} enrolled node${trends.summary.total_devices === 1 ? "" : "s"} · last ${trends.days} days`
                  : `No nodes enrolled yet · last ${trends.days} days`
                : "Daily average across enrolled nodes"
            }
            emptyLabel={
              reportingNodes > 0
                ? "Telemetry is arriving but no daily window is available yet"
                : "Needs at least two nodes reporting CPU telemetry"
            }
            height={240}
            yMin={0}
            yMax={100}
            formatX={fmtDate}
            samples={trendSamples}
            series={[
              { key: "cpu", label: "Fleet CPU", color: "var(--chart-1)", unit: "%" },
              { key: "mem", label: "Fleet memory", color: "var(--chart-2)", unit: "%" },
            ]}
          />
          <TimeSeriesChart
            title="Live this session"
            caption={`Collected since page load · ${liveSamples.length} sample${liveSamples.length === 1 ? "" : "s"} · one per poll`}
            emptyLabel="Live samples accumulate here as the console polls, one per interval"
            height={80}
            yMin={0}
            yMax={100}
            formatX={fmtClock}
            samples={liveSamples}
            series={[
              { key: "cpu", label: "CPU", color: "var(--chart-1)", unit: "%" },
              { key: "mem", label: "Memory", color: "var(--chart-2)", unit: "%" },
            ]}
          />
        </SurfaceCard>

        <SurfaceCard style={{ overflow: "hidden" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--s3)",
              height: 36,
              padding: "0 var(--s5)",
              borderBottom: "1px solid var(--border-hair)",
              fontSize: 13,
            }}
          >
            <span style={{ flex: 1 }}>Nodes by load</span>
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", width: 44, textAlign: "right" }}>cpu</span>
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", width: 44, textAlign: "right" }}>mem</span>
          </div>
          <div style={{ padding: "var(--s2) 0" }}>
            {rankedNodes.length === 0 ? (
              <div style={{ padding: "var(--s5)", fontSize: 12, color: "var(--text-muted)" }}>
                No nodes reporting yet
              </div>
            ) : (
              rankedNodes.map((d) => (
                <div
                  key={d.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "var(--s3)",
                    height: density === "compact" ? 28 : 36,
                    padding: "0 var(--s5)",
                  }}
                >
                  <span
                    className={`lamp ${d.is_online ? "lamp-ok" : ""}`}
                    aria-hidden="true"
                  />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: 13,
                    }}
                  >
                    {d.name}
                  </span>
                  <span className="mono tnum" style={{ fontSize: 12, color: "var(--text-secondary)", width: 44, textAlign: "right" }}>
                    {typeof d.telemetry?.cpu_percent === "number" ? `${d.telemetry.cpu_percent.toFixed(0)}%` : "—"}
                  </span>
                  <span className="mono tnum" style={{ fontSize: 12, color: "var(--text-muted)", width: 44, textAlign: "right" }}>
                    {typeof d.telemetry?.memory_percent === "number" ? `${d.telemetry.memory_percent.toFixed(0)}%` : "—"}
                  </span>
                </div>
              ))
            )}
          </div>
        </SurfaceCard>
      </div>

      {/* Bottom Split: Node List + Activity Timeline */}
      <div className="split-wide">
        <SurfaceCard style={{ overflow: "hidden" }}>
          <div
            style={{
              padding: "14px 16px",
              borderBottom: "1px solid var(--border-hair)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span style={{ fontSize: 14, fontWeight: 500 }}>Workstations &amp; Agents</span>
            <Button size="sm" variant="ghost" onClick={() => onNavigate("devices")}>
              Manage Fleet
            </Button>
          </div>
          <div className="table-wrap">
            <table className="saas-table">
              <thead>
                <tr>
                  <th>Node</th>
                  <th>Health</th>
                  <th>Transport / A11y</th>
                  <th>Status</th>
                  <th>Suggested</th>
                </tr>
              </thead>
              <tbody>
                {devices.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ color: "var(--text-muted)", textAlign: "center", padding: 24 }}>
                      Your fleet is empty. Use the enrollment action above to add the first node.
                    </td>
                  </tr>
                ) : (
                  devices.slice(0, 6).map((dev) => {
                    const st = dev.revoked
                      ? "err"
                      : dev.status === "online"
                        ? "ok"
                        : "muted";
                    const intel = intelByDevice.get(dev.id);
                    const suggestion = intel?.suggested_actions?.[0];
                    return (
                      <tr
                        key={dev.id}
                        style={{ cursor: "pointer" }}
                        onClick={() => onInspectDevice(dev)}
                      >
                        <td>
                          <div style={{ fontWeight: 500 }}>{dev.name}</div>
                          <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {dev.os || "—"} · {dev.id}
                          </div>
                        </td>
                        <td>
                          {intel ? (
                            <StatusBadge
                              status={
                                intel.health_score >= 80
                                  ? "ok"
                                  : intel.health_score >= 50
                                    ? "warn"
                                    : "err"
                              }
                              label={`${intel.health_score}/100`}
                            />
                          ) : (
                            <span style={{ color: "var(--text-muted)" }}>—</span>
                          )}
                        </td>
                        <td>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                            <Chip>{intel?.recommended_transport || "—"}</Chip>
                            <Chip>{intel?.recommended_a11y_backend || "—"}</Chip>
                          </div>
                        </td>
                        <td>
                          <StatusBadge
                            status={st}
                            label={dev.revoked ? "Revoked" : intel?.readiness_state || dev.status || "offline"}
                          />
                        </td>
                        <td onClick={(e) => e.stopPropagation()}>
                          {suggestion ? (
                            <Button
                              size="sm"
                              disabled={actionBusy === `${dev.id}:${suggestion.tool}`}
                              onClick={() =>
                                void runSuggestedAction(dev.id, suggestion.tool, suggestion.title)
                              }
                            >
                              <Zap size={11} /> {suggestion.title}
                            </Button>
                          ) : (
                            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </SurfaceCard>

        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <SurfaceCard style={{ padding: 16 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 14,
              }}
            >
              <span style={{ fontSize: 14, fontWeight: 500 }}>Audit Activity</span>
              <Button size="sm" variant="ghost" onClick={() => onNavigate("security")}>
                View Ledger
              </Button>
            </div>
            <TimelineFeed items={timelineItems} />
          </SurfaceCard>

          <div className="terminal">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                marginBottom: 8,
                color: "var(--text-muted)",
                fontSize: 11,
              }}
            >
              <Terminal size={12} /> Recent Task Stream
            </div>
            {tasks.slice(0, 4).map((t) => (
              <div key={t.id} style={{ marginBottom: 4 }}>
                <span style={{ color: "var(--text-muted)" }}>[{t.id.slice(0, 8)}]</span>{" "}
                <span
                  style={{
                    color:
                      t.status === "completed"
                        ? "var(--ok)"
                        : t.status === "failed"
                          ? "var(--err)"
                          : "var(--warn)",
                  }}
                >
                  [{t.status.toUpperCase()}]
                </span>{" "}
                {t.tool} ({t.device_id})
              </div>
            ))}
            {tasks.length === 0 && (
              <div style={{ color: "var(--text-muted)" }}>Waiting for task dispatches...</div>
            )}
          </div>
        </div>
      </div>

      {/* Release 4: Incident Inbox + Daily Fleet Trends & CSV Export */}
      <div className="split-2">
        <SurfaceCard style={{ overflow: "hidden", display: "flex", flexDirection: "column" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "14px 16px",
              borderBottom: "1px solid var(--border-hair)",
            }}
          >
            <span style={{ fontSize: 13 }}>Task outcomes by day</span>
            <Button size="sm" variant="ghost" onClick={() => void handleExportCsv()}>
              <Download size={12} aria-hidden="true" /> Export CSV
            </Button>
          </div>
          {/* A second chart of the same size would compete with the lead.
              A short table is the different-in-kind companion it needs. */}
          <div className="table-wrap" style={{ maxHeight: 320, overflowY: "auto" }}>
            <table className="saas-table">
              <caption className="sr-only">Task outcomes for the last 14 days</caption>
              <thead>
                <tr>
                  <th scope="col">Day</th>
                  <th scope="col" style={{ textAlign: "right" }}>Tasks</th>
                  <th scope="col" style={{ textAlign: "right" }}>Failed</th>
                  <th scope="col" style={{ textAlign: "right" }}>Success</th>
                </tr>
              </thead>
              <tbody>
                {(trends?.trends ?? [])
                  .slice()
                  .reverse()
                  .map((p) => (
                    <tr key={p.date}>
                      <td className="mono">{fmtDate(Date.parse(`${p.date}T00:00:00Z`))}</td>
                      <td className="mono tnum" style={{ textAlign: "right" }}>
                        {p.total_tasks}
                      </td>
                      <td
                        className="mono tnum"
                        style={{
                          textAlign: "right",
                          color: p.failed_tasks > 0 ? "var(--err)" : "var(--text-muted)",
                        }}
                      >
                        {p.failed_tasks}
                      </td>
                      <td className="mono tnum" style={{ textAlign: "right" }}>
                        {p.success_rate === null ? "—" : `${Math.round(p.success_rate * 100)}%`}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <div
            className="mono"
            style={{
              padding: "10px 16px",
              borderTop: "1px solid var(--border-hair)",
              display: "flex",
              flexWrap: "wrap",
              gap: 14,
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            <span>14d tasks {trends?.summary.window_total_tasks ?? 0}</span>
            <span>completed {trends?.summary.window_completed_tasks ?? 0}</span>
            <span>failed {trends?.summary.window_failed_tasks ?? 0}</span>
            {typeof avgCpu === "number" && <span>cpu {avgCpu.toFixed(1)}%</span>}
            {typeof avgMem === "number" && <span>mem {avgMem.toFixed(1)}%</span>}
          </div>
        </SurfaceCard>      </div>
    </div>
  );
}
