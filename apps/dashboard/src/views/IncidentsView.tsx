import { useCallback, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../api";
import type { Density, DeviceRecord, IncidentInboxResponse, IncidentRecord } from "../types";
import { DataTable, type Column } from "../components/DataTable";
import { EmptyState } from "../components/EmptyState";
import { Button, StateBanner, SurfaceCard, UnderlineTabs } from "../components/ui";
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
  inboxLoadState,
  inboxLoadError,
  inboxRefreshError,
  inboxLoading,
  onRetryInbox,
  density,
  onRefresh,
  onToast,
  onInspectDevice,
  onInspectTrace,
}: {
  api: ApiClient;
  inbox: IncidentInboxResponse | null;
  inboxLoadState: "loading" | "ready" | "error";
  inboxLoadError: string | null;
  inboxRefreshError: string | null;
  inboxLoading: boolean;
  onRetryInbox: () => Promise<void>;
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
  const [resolvedLoadState, setResolvedLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [resolvedLoadError, setResolvedLoadError] = useState<string | null>(null);
  const [resolvedRefreshError, setResolvedRefreshError] = useState<string | null>(null);
  const [resolvedLoading, setResolvedLoading] = useState(false);
  const resolvedRequestRef = useRef(0);

  const loadResolved = useCallback(async () => {
    const requestId = ++resolvedRequestRef.current;
    const hasConfirmedHistory = includeResolved;
    setResolvedLoading(true);
    if (!hasConfirmedHistory) {
      setResolvedLoadState("loading");
      setResolvedLoadError(null);
      setResolvedRefreshError(null);
    }
    try {
      const res = await api.listIncidents(true);
      if (requestId !== resolvedRequestRef.current) return;
      setExtra(res.items ?? []);
      setIncludeResolved(true);
      setResolvedLoadState("ready");
      setResolvedLoadError(null);
      setResolvedRefreshError(null);
    } catch (err) {
      if (requestId !== resolvedRequestRef.current) return;
      const message = err instanceof Error ? err.message : "Could not load incident history.";
      if (includeResolved) {
        setResolvedRefreshError(message);
      } else {
        setResolvedLoadState("error");
        setResolvedLoadError(message);
      }
    } finally {
      if (requestId === resolvedRequestRef.current) setResolvedLoading(false);
    }
  }, [api, includeResolved]);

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

  const source = tab === "resolved" ? extra ?? [] : inbox?.items ?? [];
  const rows = useMemo(
    () => (tab === "open" ? source.filter((i) => i.status !== "resolved") : source),
    [source, tab],
  );

  const counts = inboxLoadState === "ready" ? inbox?.counts ?? {} : {};
  const openCount = inboxLoadState === "ready" && inbox ? inbox.count : null;
  const currentLoadState = tab === "open" ? inboxLoadState : resolvedLoadState === "idle" ? "loading" : resolvedLoadState;
  const currentLoading = tab === "open" ? inboxLoading : resolvedLoading;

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
          <span className={`lamp ${openCount === null ? "" : openCount > 0 ? "lamp-warn" : "lamp-ok"}`} aria-hidden="true" />
          {openCount ?? "—"} open · {inboxLoadState === "ready" ? counts.high ?? 0 : "—"} high · {inboxLoadState === "ready" ? counts.medium ?? 0 : "—"} medium
        </div>
      </div>

      <SurfaceCard>
        <UnderlineTabs
          value={tab}
          onChange={(next) => {
            setTab(next);
            if (next === "resolved" && !includeResolved && resolvedLoadState !== "loading") void loadResolved();
          }}
          tabs={[
            { id: "open", label: `Open (${openCount ?? "—"})` },
            { id: "resolved", label: "All" },
          ]}
        />
        {inboxLoadState === "ready" && inboxRefreshError && (
          <div style={{ padding: "12px 16px 0" }}>
            <StateBanner
              kind="degraded"
              title="Couldn't refresh the incident inbox"
              detail={`Showing the last confirmed incident inbox. ${inboxRefreshError}`}
              action={<Button size="sm" disabled={inboxLoading} onClick={() => void onRetryInbox()}>{inboxLoading ? "Refreshing…" : "Retry"}</Button>}
            />
          </div>
        )}
        {tab === "resolved" && inboxLoadState === "error" && (
          <div style={{ padding: "12px 16px 0" }}>
            <StateBanner
              kind="offline"
              title="Couldn't load current incident counts"
              detail={inboxLoadError ?? "The incident inbox did not return data."}
              action={<Button size="sm" disabled={inboxLoading} onClick={() => void onRetryInbox()}>{inboxLoading ? "Retrying…" : "Retry inbox"}</Button>}
            />
          </div>
        )}
        {tab === "resolved" && resolvedLoadState === "ready" && resolvedRefreshError && (
          <div style={{ padding: "12px 16px 0" }}>
            <StateBanner
              kind="degraded"
              title="Couldn't refresh incident history"
              detail={`Showing the last confirmed history. ${resolvedRefreshError}`}
              action={<Button size="sm" disabled={resolvedLoading} onClick={() => void loadResolved()}>{resolvedLoading ? "Refreshing…" : "Retry"}</Button>}
            />
          </div>
        )}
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
              <Button
                size="sm"
                variant="ghost"
                disabled={currentLoading}
                onClick={() => {
                  onRefresh();
                  if (tab === "resolved" && includeResolved) void loadResolved();
                }}
              >
                {currentLoading ? "Refreshing…" : "Refresh"}
              </Button>
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {currentLoadState === "ready" ? `${rows.length} shown` : currentLoadState === "error" ? "Unavailable" : "Loading…"}
              </span>
            </>
          }
          emptyState={tab === "open" ? (
            inboxLoadState === "loading" ? (
              <div role="status" style={{ padding: 24, display: "flex", flexDirection: "column", gap: 8 }}>
                <span style={{ color: "var(--text-muted)" }}>Loading incident inbox…</span>
                <div className="skel" style={{ height: 14, borderRadius: 6 }} />
              </div>
            ) : inboxLoadState === "error" ? (
              <StateBanner
                kind="offline"
                title="Couldn't load the incident inbox"
                detail={inboxLoadError ?? "The incident inbox did not return data."}
                action={<Button size="sm" disabled={inboxLoading} onClick={() => void onRetryInbox()}>{inboxLoading ? "Retrying…" : "Retry"}</Button>}
              />
            ) : (
              <EmptyState
                title="Nothing open"
                detail="Every incident has been acknowledged or resolved. New ones land here as tasks fail, devices go offline, or approvals expire."
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      setTab("resolved");
                      if (!includeResolved && resolvedLoadState !== "loading") void loadResolved();
                    }}
                  >
                    Show history
                  </Button>
                }
              />
            )
          ) : resolvedLoadState === "ready" ? (
            <EmptyState
              title="No incidents recorded"
              detail="This tenant has no incident history yet. Incidents are recorded when tasks fail, devices go offline, or approvals expire unused."
              action={<Button size="sm" variant="ghost" disabled={resolvedLoading} onClick={() => void loadResolved()}>{resolvedLoading ? "Refreshing…" : "Refresh history"}</Button>}
            />
          ) : resolvedLoadState === "error" ? (
            <StateBanner
              kind="offline"
              title="Couldn't load incident history"
              detail={resolvedLoadError ?? "The Control Plane did not return incident history."}
              action={<Button size="sm" disabled={resolvedLoading} onClick={() => void loadResolved()}>{resolvedLoading ? "Retrying…" : "Retry"}</Button>}
            />
          ) : (
            <div role="status" style={{ padding: 24, display: "flex", flexDirection: "column", gap: 8 }}>
              <span style={{ color: "var(--text-muted)" }}>Loading incident history…</span>
              <div className="skel" style={{ height: 14, borderRadius: 6 }} />
            </div>
          )}
        />
      </SurfaceCard>
    </div>
  );
}
