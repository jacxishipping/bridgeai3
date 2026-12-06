import { useCallback, useMemo, useState } from "react";
import type { ApiClient } from "../api";
import type { Density, DeviceRecord, IncidentInboxResponse, IncidentRecord } from "../types";
import { DataTable, type Column } from "../components/DataTable";
import { EmptyState } from "../components/EmptyState";
import { Button, SurfaceCard, UnderlineTabs } from "../components/ui";
import { fmtDateTime, titleCase } from "../lib/format";

type Tab = "open" | "resolved";

/**
 * Incidents need a durable home. Overview surfaces a count; this is where
 * an operator works the queue: what happened, on which node, and the one
 * action that closes it.
 */
export function IncidentsView({
  api,
  inbox,
  density,
  onRefresh,
  onToast,
  onInspectDevice,
  onInspectTrace,
}: {
  api: ApiClient;
  inbox: IncidentInboxResponse | null;
  density: Density;
  onRefresh: () => void;
  onToast: (msg: string) => void;
  onInspectDevice: (device: DeviceRecord) => void;
  onInspectTrace: (traceId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("open");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [includeResolved, setIncludeResolved] = useState(false);
  const [extra, setExtra] = useState<IncidentRecord[] | null>(null);

  const loadResolved = useCallback(async () => {
    try {
      const res = await api.listIncidents(true);
      setExtra(res.items ?? []);
      setIncludeResolved(true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not load resolved incidents");
    }
  }, [api, onToast]);

  const act = useCallback(
    async (row: IncidentRecord, action: "ack" | "resolve" | "reopen") => {
      setBusyId(row.id);
      try {
        await api.updateIncident(row.id, { action });
        onToast(
          action === "ack"
            ? `Acknowledged ${row.id}`
            : action === "resolve"
              ? `Resolved ${row.id}`
              : `Reopened ${row.id}`,
        );
        onRefresh();
        if (includeResolved) void loadResolved();
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Incident update failed");
      } finally {
        setBusyId(null);
      }
    },
    [api, onToast, onRefresh, includeResolved, loadResolved],
  );

  const source = extra ?? inbox?.items ?? [];
  const rows = useMemo(
    () => (tab === "open" ? source.filter((i) => i.status !== "resolved") : source),
    [source, tab],
  );

  const counts = inbox?.counts ?? {};
  const openCount = inbox?.count ?? 0;

  const columns: Column<IncidentRecord>[] = useMemo(
    () => [
      {
        key: "severity",
        label: "Severity",
        width: 92,
        cell: (r) => (
          <span className={`incident-sev sev-${r.severity}`}>
            <span
              className={`lamp ${r.severity === "high" ? "lamp-err" : r.severity === "medium" ? "lamp-warn" : ""}`}
              aria-hidden="true"
            />
            {titleCase(r.severity)}
          </span>
        ),
        sortValue: (r) => ({ high: 0, medium: 1, low: 2 }[r.severity] ?? 3),
      },
      {
        key: "title",
        label: "What happened",
        cell: (r) => (
          <span className="incident-title">
            <span>{r.title}</span>
            <span className="incident-detail">{r.detail}</span>
          </span>
        ),
        sortValue: (r) => r.title,
      },
      {
        key: "kind",
        label: "Kind",
        width: 130,
        hideBelow: 720,
        cell: (r) => titleCase(r.kind.replace(/_/g, " ")),
        sortValue: (r) => r.kind,
      },
      {
        key: "target",
        label: "Target",
        width: 170,
        hideBelow: 720,
        mono: true,
        cell: (r) =>
          r.device_id ? (
            <button
              type="button"
              className="copyable mono"
              onClick={(e) => {
                e.stopPropagation();
                onInspectDevice({
                  id: r.device_id!,
                  name: r.device_id!,
                  status: "unknown",
                  tags: [],
                });
              }}
            >
              {r.device_id}
            </button>
          ) : r.trace_id ? (
            <button
              type="button"
              className="copyable mono"
              title="Look up this trace in the audit trail"
              onClick={(e) => {
                e.stopPropagation();
                onInspectTrace(r.trace_id!);
              }}
            >
              {r.trace_id.slice(0, 12)}…
            </button>
          ) : (
            "—"
          ),
        sortValue: (r) => r.device_id ?? r.task_id ?? r.trace_id ?? "",
      },
      {
        key: "when",
        label: "Occurred",
        width: 140,
        align: "end",
        mono: true,
        cell: (r) => fmtDateTime(r.occurred_at),
        sortValue: (r) => r.occurred_at,
      },
      {
        key: "status",
        label: "Status",
        width: 116,
        cell: (r) => titleCase(r.status),
        sortValue: (r) => r.status,
      },
      {
        key: "act",
        label: "",
        width: 148,
        align: "end",
        cell: (r) => (
          <span className="incident-actions">
            {r.status === "open" && (
              <Button
                size="sm"
                disabled={busyId === r.id}
                onClick={() => void act(r, "ack")}
              >
                {busyId === r.id ? "Working" : "Acknowledge"}
              </Button>
            )}
            {r.status !== "resolved" ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busyId === r.id}
                onClick={() => void act(r, "resolve")}
              >
                Resolve
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={busyId === r.id}
                onClick={() => void act(r, "reopen")}
              >
                Reopen
              </Button>
            )}
          </span>
        ),
      },
    ],
    [act, busyId, onInspectDevice, onInspectTrace],
  );

  return (
    <div className="anim-enter view-stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Incidents</h1>
          <p className="page-sub">
            Failed tasks, offline devices and expired approvals that need a decision.
          </p>
        </div>
        <div className="link-stat-value mono">
          <span className={`lamp ${openCount > 0 ? "lamp-warn" : "lamp-ok"}`} aria-hidden="true" />
          {openCount} open · {counts.high ?? 0} high · {counts.medium ?? 0} medium
        </div>
      </div>

      <SurfaceCard>
        <UnderlineTabs
          value={tab}
          onChange={(next) => {
            setTab(next);
            if (next === "resolved" && !includeResolved) void loadResolved();
          }}
          tabs={[
            { id: "open", label: `Open (${openCount})` },
            { id: "resolved", label: "All" },
          ]}
        />
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          density={density}
          caption="Incident queue"
          defaultSort={{ key: "when", dir: "desc" }}
          rowTone={(r) =>
            r.status === "resolved" ? null : r.severity === "high" ? "err" : r.severity === "medium" ? "warn" : null
          }
          toolbar={
            <>
              <Button size="sm" variant="ghost" onClick={onRefresh}>
                Refresh
              </Button>
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {rows.length} shown
              </span>
            </>
          }
          emptyState={
            <EmptyState
              title={tab === "open" ? "Nothing open" : "No incidents recorded"}
              detail={
                tab === "open"
                  ? "Every incident has been acknowledged or resolved. New ones land here as tasks fail, devices go offline, or approvals expire."
                  : "This tenant has no incident history yet. They are recorded the first time a task fails, a device drops, or an approval expires unused."
              }
              action={
                tab === "open" ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      setTab("resolved");
                      if (!includeResolved) void loadResolved();
                    }}
                  >
                    Show history
                  </Button>
                ) : undefined
              }
            />
          }
        />
      </SurfaceCard>
    </div>
  );
}
