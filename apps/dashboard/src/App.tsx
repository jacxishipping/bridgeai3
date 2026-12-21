import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Cable,
  Command,
  FileSearch,
  Gauge,
  GitBranch,
  ListChecks,
  Menu,
  Monitor,
  Plug,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Shield,
  Terminal,
  Sun,
  Moon,
  X,
} from "lucide-react";
import {
  ApiClient,
  loadStoredSession,
  saveStoredSession,
} from "./api";
import type {
  ApprovalRecord,
  AuditRecord,
  AuthSession,
  Density,
  DeviceRecord,
  FleetTelemetrySummary,
  IncidentInboxResponse,
  NavSection,
  TaskRecord,
  ThemeMode,
} from "./types";
import type { Sample } from "./components/TimeSeriesChart";
import {
  Button,
  DropdownMenu,
  Modal,
  SkeletonCard,
  StateBanner,
  StatusBadge,
  ToastBanner,
} from "./components/ui";
import { FreshnessReadout } from "./components/Freshness";
import { useStaleness, usePageHidden } from "./lib/useStaleness";
import { useGoChords } from "./lib/useHotkeys";
import {
  applyLocaleDocument,
  loadStoredLocale,
  saveStoredLocale,
  t,
  type Locale,
} from "./i18n";
import { SignInView } from "./views/SignInView";
import { IncidentsView } from "./views/IncidentsView";
import { OverviewView } from "./views/OverviewView";
import { FleetView } from "./views/FleetView";
import { TerminalView } from "./views/TerminalView";
import { TasksView } from "./views/TasksView";
import { DesktopView } from "./views/DesktopView";
import { WorkflowsView } from "./views/WorkflowsView";
import { AgentsView } from "./views/AgentsView";
import { McpServersView } from "./views/McpServersView";
import { PlatformAdminView } from "./views/PlatformAdminView";
import { AiConsoleView } from "./views/AiConsoleView";
import { FleetOpsView } from "./views/FleetOpsView";
import { SecurityView } from "./views/SecurityView";
import { AuditLogsView } from "./views/AuditLogsView";
import { ConnectionsView } from "./views/ConnectionsView";
import { SettingsView } from "./views/SettingsView";

const NAV_ITEMS: Array<{
  group: string;
  id: NavSection;
  label: string;
  icon: typeof Activity;
}> = [
  { group: "Core", id: "overview", label: "Overview", icon: Activity },
  { group: "Core", id: "devices", label: "Fleet & Devices", icon: Server },
  { group: "Core", id: "terminal", label: "Live Terminal", icon: Terminal },
  { group: "Core", id: "desktop", label: "Live Desktop", icon: Monitor },
  { group: "Automation", id: "tasks", label: "Task Explorer", icon: ListChecks },
  { group: "Automation", id: "workflows", label: "Workflows & Agents", icon: GitBranch },
  { group: "Automation", id: "agents", label: "Agents", icon: Bot },
  { group: "Automation", id: "fleetops", label: "Fleet Ops & Cron", icon: Radio },
  { group: "Governance", id: "security", label: "Security & Policy", icon: Shield },
  { group: "Governance", id: "incidents", label: "Incidents", icon: AlertTriangle },
  { group: "Governance", id: "audit", label: "Audit & Logs", icon: FileSearch },
  { group: "Platform", id: "connections", label: "Connections & MCP", icon: Cable },
  { group: "Platform", id: "mcpservers", label: "MCP Servers", icon: Plug },
  { group: "Platform", id: "platform", label: "Platform Admin", icon: Gauge },
  { group: "Platform", id: "aiconsole", label: "AI Console", icon: Bot },
  { group: "Platform", id: "settings", label: "Admin & Settings", icon: Settings },
];

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem("aibridge.theme");
    return saved === "light" ? "light" : "dark";
  });
  const [locale, setLocale] = useState<Locale>(() => loadStoredLocale());
  const [session, setSession] = useState<AuthSession | null>(() => loadStoredSession());
  const api = useMemo(() => new ApiClient(session), [session]);

  const [section, setSection] = useState<NavSection>("overview");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIdx, setPaletteIdx] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  // Live Control Plane State
  const [loading, setLoading] = useState(false);
  const [refreshSpin, setRefreshSpin] = useState(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [emergencyStop, setEmergencyStop] = useState(false);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [audit, setAudit] = useState<AuditRecord[]>([]);
  const [auditLoadState, setAuditLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [auditLoadError, setAuditLoadError] = useState<string | null>(null);
  const [auditRefreshError, setAuditRefreshError] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(true);
  const auditLoadedRef = useRef(false);
  const auditRequestRef = useRef(0);
  const [telemetry, setTelemetry] = useState<FleetTelemetrySummary | null>(null);
  const [incidents, setIncidents] = useState<IncidentInboxResponse | null>(null);
  const [incidentLoadState, setIncidentLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [incidentLoadError, setIncidentLoadError] = useState<string | null>(null);
  const [incidentRefreshError, setIncidentRefreshError] = useState<string | null>(null);
  const [incidentLoading, setIncidentLoading] = useState(true);
  const incidentLoadedRef = useRef(false);
  const incidentRequestRef = useRef(0);
  const [inspectedDevice, setInspectedDevice] = useState<DeviceRecord | null>(null);
  const [inspectedTraceId, setInspectedTraceId] = useState<string>("");
  const [tenantOptions, setTenantOptions] = useState<string[]>([]);
  const [activeTenant, setActiveTenant] = useState<string>(() => session?.tenant || "default");
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [density, setDensity] = useState<Density>(() =>
    (localStorage.getItem("aibridge.density") as Density) === "compact" ? "compact" : "normal",
  );
  /** Real samples with timestamps. The x-axis is wall clock, never an index. */
  const [liveSamples, setLiveSamples] = useState<Sample[]>([]);

  const hidden = usePageHidden();
  const freshness = useStaleness(lastOkAt, 12000);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("aibridge.theme", theme);
  }, [theme]);

  useEffect(() => {
    applyLocaleDocument(locale);
    saveStoredLocale(locale);
  }, [locale]);

  useEffect(() => {
    try {
      localStorage.setItem("aibridge.density", density);
    } catch {
      /* storage blocked */
    }
  }, [density]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const nav = document.querySelector<HTMLElement>(".sidebar.mobile-open");
    const focusables = () =>
      nav
        ? Array.from(
            nav.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];
    (focusables()[0] ?? nav)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileNavOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === nav)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const onResize = () => {
      if (window.innerWidth > 860) {
        setMobileNavOpen(false);
        document.querySelector<HTMLButtonElement>(".sidebar .nav-item")?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      if (window.innerWidth <= 860) mobileMenuButtonRef.current?.focus();
    };
  }, [mobileNavOpen]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      showToast(`Switched to ${next} theme`);
      return next;
    });
  }, [showToast]);

  const refreshAudit = useCallback(async () => {
    const requestId = ++auditRequestRef.current;
    const hasConfirmedAudit = auditLoadedRef.current;
    setAuditLoading(true);
    if (!hasConfirmedAudit) {
      setAuditLoadState("loading");
      setAuditLoadError(null);
      setAuditRefreshError(null);
    }

    try {
      const records = await api.listAudit();
      if (requestId !== auditRequestRef.current) return;
      auditLoadedRef.current = true;
      setAudit(records);
      setAuditLoadState("ready");
      setAuditLoadError(null);
      setAuditRefreshError(null);
    } catch (error) {
      if (requestId !== auditRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading the audit ledger.";
      if (auditLoadedRef.current) {
        setAuditRefreshError(message);
      } else {
        setAuditLoadState("error");
        setAuditLoadError(message);
      }
    } finally {
      if (requestId === auditRequestRef.current) setAuditLoading(false);
    }
  }, [api]);

  const refreshIncidents = useCallback(async () => {
    const requestId = ++incidentRequestRef.current;
    const hasConfirmedInbox = incidentLoadedRef.current;
    setIncidentLoading(true);
    if (!hasConfirmedInbox) {
      setIncidentLoadState("loading");
      setIncidentLoadError(null);
      setIncidentRefreshError(null);
    }

    try {
      const inbox = await api.listIncidents(false);
      if (requestId !== incidentRequestRef.current) return;
      incidentLoadedRef.current = true;
      setIncidents(inbox);
      setIncidentLoadState("ready");
      setIncidentLoadError(null);
      setIncidentRefreshError(null);
    } catch (error) {
      if (requestId !== incidentRequestRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading incidents.";
      if (incidentLoadedRef.current) {
        setIncidentRefreshError(message);
      } else {
        setIncidentLoadState("error");
        setIncidentLoadError(message);
      }
    } finally {
      if (requestId === incidentRequestRef.current) setIncidentLoading(false);
    }
  }, [api]);

  const refreshAll = useCallback(
    async (initial = false) => {
      if (!session) return;
      if (initial) setLoading(true);
      setRefreshSpin(true);
      void refreshAudit();
      void refreshIncidents();
      try {
        const [healthRes, devList, taskList, approvalList, fleetTel] =
          await Promise.all([
            api.pingHealth(session.controlUrl),
            api.listDevices(),
            api.listTasks(),
            api.listApprovals().catch(() => [] as ApprovalRecord[]),
            api.getFleetTelemetry().catch(() => null),
          ]);
        const okAt = Date.now();
        setLatencyMs(healthRes.latencyMs);
        setPollError(null);
        setLastOkAt(okAt);
        setEmergencyStop(Boolean(healthRes.data.emergency_stop));
        setDevices(devList);
        setTasks(taskList);
        setApprovals(approvalList);
        setTelemetry(fleetTel);
        if (fleetTel) {
          // Record one real sample per poll. Real timestamps, no synthesis.
          setLiveSamples((prev) => {
            const next = prev.concat({
              t: okAt,
              values: {
                cpu: typeof fleetTel.avg_cpu_percent === "number" ? fleetTel.avg_cpu_percent : null,
                mem: typeof fleetTel.avg_memory_percent === "number" ? fleetTel.avg_memory_percent : null,
              },
            });
            return next.length > 240 ? next.slice(next.length - 240) : next;
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Refresh error";
        if (msg.includes("401") || msg.toLowerCase().includes("session") || msg.toLowerCase().includes("token")) {
          saveStoredSession(null);
          setSession(null);
          showToast("Session expired — please sign in again");
        } else {
          setPollError(msg);
          showToast(msg);
        }
      } finally {
        setLoading(false);
        window.setTimeout(() => setRefreshSpin(false), 380);
      }
    },
    [api, refreshAudit, refreshIncidents, session, showToast],
  );

  useEffect(() => {
    if (!session) return;
    setActiveTenant(session.tenant || "default");
    void (async () => {
      const own = session.tenant || "default";
      if (session.mode !== "admin_token") {
        setTenantOptions([own]);
        return;
      }
      try {
        const res = await api.listTenants();
        const ids = (res.items || []).map((t) => t.tenant_id).filter(Boolean);
        const merged = Array.from(
          new Set([...(res.tenants || []), ...ids, own].filter(Boolean)),
        );
        setTenantOptions(merged);
      } catch {
        setTenantOptions([own]);
      }
    })();
  }, [api, session]);

  useEffect(() => {
    if (!session) return;
    // Legacy admin token may address any tenant via ?tenant=; session users stay scoped server-side.
    api.setTenantFilter(session.mode === "admin_token" ? activeTenant || "default" : null);
  }, [activeTenant, api, session]);

  useEffect(() => {
    auditRequestRef.current += 1;
    auditLoadedRef.current = false;
    setAudit([]);
    setAuditLoadState("loading");
    setAuditLoadError(null);
    setAuditRefreshError(null);
    setAuditLoading(Boolean(session));
  }, [activeTenant, session]);

  useEffect(() => {
    incidentRequestRef.current += 1;
    incidentLoadedRef.current = false;
    setIncidents(null);
    setIncidentLoadState("loading");
    setIncidentLoadError(null);
    setIncidentRefreshError(null);
    setIncidentLoading(Boolean(session));
  }, [activeTenant, session]);

  useEffect(() => {
    if (!session) return;
    // Polling is suspended while the tab is hidden. Burning requests against
    // an offscreen tab is wasted work and it lies about freshness.
    if (hidden) return;
    void refreshAll(true);
    const id = window.setInterval(() => {
      void refreshAll(false);
    }, 12000);
    return () => window.clearInterval(id);
  }, [session, refreshAll, activeTenant, hidden]);

  // G-then-key chords. The topbar advertises these, so they have to be real.
  useGoChords(
    {
      f: () => setSection("devices"),
      t: () => setSection("terminal"),
      s: () => setSection("security"),
      o: () => setSection("overview"),
      a: () => setSection("audit"),
      i: () => setSection("incidents"),
      k: () => setSection("tasks"),
      d: () => setSection("desktop"),
    },
    { enabled: Boolean(session) },
  );

  // Ctrl+K / Cmd+K Quick Jump Shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        setPaletteQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!session) {
    return (
      <>
        <SignInView
          api={api}
          theme={theme}
          onToggleTheme={toggleTheme}
          onSignedIn={(next) => {
            saveStoredSession(next);
            setSession(next);
            showToast(`Signed in as ${next.username}`);
          }}
          onToast={showToast}
        />
        <ToastBanner message={toast} />
      </>
    );
  }

  const activeNav = NAV_ITEMS.find((n) => n.id === section) ?? NAV_ITEMS[0];
  const groups = Array.from(new Set(NAV_ITEMS.map((i) => i.group)));
  const pendingCount = approvals.filter((a) => a.status === "pending").length;

  const paletteCommands = [
    ...NAV_ITEMS.map((i) => ({
      id: `nav-${i.id}`,
      label: `Go to ${i.label}`,
      meta: i.group,
      run: () => setSection(i.id),
    })),
    {
      id: "act-theme",
      label: `Switch to ${theme === "dark" ? "Light" : "Dark"} Theme`,
      meta: "Appearance",
      run: toggleTheme,
    },
    {
      id: "act-refresh",
      label: "Refresh fleet telemetry",
      meta: "Action",
      run: () => void refreshAll(false),
    },
    {
      id: "act-density",
      label: `Switch to ${density === "compact" ? "Normal" : "Compact"} density`,
      meta: "Appearance",
      run: () => setDensity((d) => (d === "compact" ? "normal" : "compact")),
    },
    {
      id: "act-failed",
      label: "Show failed tasks",
      meta: "Action",
      run: () => {
        setSection("tasks");
        showToast("Task Explorer — filter for failed to narrow the list");
      },
    },
    {
      id: "act-incidents",
      label: `Open incident inbox (${incidents?.count ?? 0} open)`,
      meta: "Action",
      run: () => setSection("incidents"),
    },
    {
      id: "act-trace",
      label: "Look up a trace ID",
      meta: "Action",
      run: () => {
        setInspectedTraceId("");
        setSection("audit");
        showToast("Audit — use Trace Viewer to look up a correlation ID");
      },
    },
  ].filter(
    (c) =>
      !paletteQuery.trim() ||
      c.label.toLowerCase().includes(paletteQuery.toLowerCase()) ||
      c.meta.toLowerCase().includes(paletteQuery.toLowerCase()),
  );

  return (
    <div className="shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <div
        className={`mobile-sidebar-backdrop ${mobileNavOpen ? "open" : ""}`}
        aria-hidden="true"
        onClick={() => setMobileNavOpen(false)}
      />

      <aside
        id="primary-navigation"
        className={`sidebar ${mobileNavOpen ? "mobile-open" : ""}`}
        aria-label="Primary navigation"
        role={mobileNavOpen ? "dialog" : undefined}
        aria-modal={mobileNavOpen ? true : undefined}
      >
        <div className="sidebar-brand">
          <div className="sidebar-mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M2 11h12" />
              <path d="M4 11V7" />
              <path d="M8 11V5" />
              <path d="M12 11V7" />
              <path d="M2 7c2-3 4-3 6 0 2 3 4 3 6 0" />
            </svg>
          </div>
          <div>
            <div className="sidebar-name">AI Bridge</div>
            <div className="sidebar-meta mono">Control Plane v0.3.0</div>
          </div>
          <Button
            size="icon"
            variant="ghost"
            className="sidebar-mobile-close"
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </div>

        <div className="nav-stack">
          {groups.map((grp) => (
            <div key={grp}>
              <div className="nav-group-label">{t(locale, `nav.group.${grp}`, grp)}</div>
              <nav className="nav-list" aria-label={grp}>
                {NAV_ITEMS.filter((n) => n.group === grp).map((item) => {
                  const Icon = item.icon;
                  const active = item.id === section;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      className={`nav-item ${active ? "active" : ""}`}
                      onClick={() => {
                        setSection(item.id);
                        setMobileNavOpen(false);
                      }}
                    >
                      <span className="nav-icon">
                        <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                      </span>
                      <span>{t(locale, `nav.${item.id}`, item.label)}</span>
                      {item.id === "security" && pendingCount > 0 && (
                        <span
                          className="mono nav-count"
                          aria-label={`${pendingCount} pending approvals`}
                        >
                          {pendingCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          ))}
        </div>

        {/* Signature: a 6px lamp + mono latency readout, wherever a connection is named. */}
        <button
          type="button"
          className="link-stat"
          aria-label="Open Control Plane settings"
          onClick={() => {
            setSection("settings");
            setMobileNavOpen(false);
          }}
        >
          <div className="link-stat-row">
            <span className="link-stat-label">{t(locale, "status.controlLink")}</span>
            <span className="link-stat-value mono tnum">
              {latencyMs !== null ? `${latencyMs} ms` : "—"}
            </span>
          </div>
          <StatusBadge
            status={emergencyStop ? "err" : pollError ? "err" : latencyMs !== null ? "ok" : "warn"}
            label={
              emergencyStop
                ? t(locale, "status.lockdown")
                : pollError
                  ? t(locale, "status.degraded")
                  : latencyMs !== null
                    ? t(locale, "status.connected")
                    : t(locale, "status.connecting")
            }
          />
        </button>
      </aside>

      <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
        <header className="topbar">
          <div className="topbar-primary" style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
            <button
              type="button"
              className="btn btn-icon mobile-menu-btn"
              ref={mobileMenuButtonRef}
              aria-label="Open menu"
              aria-controls="primary-navigation"
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={16} aria-hidden="true" />
            </button>

            <nav
              aria-label="Breadcrumb"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                fontSize: 12,
                color: "var(--text-muted)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: 1,
                minWidth: 0,
              }}
            >
              <span className="breadcrumb-prefix">AI Bridge</span>
              <span className="breadcrumb-prefix" aria-hidden="true">/</span>
              <span className="breadcrumb-prefix">{activeNav.group}</span>
              <span className="breadcrumb-prefix" aria-hidden="true">/</span>
              <span
                className="breadcrumb-current"
                aria-current="page"
                style={{
                  fontWeight: 500,
                  color: "var(--text-primary)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {activeNav.label}
              </span>
            </nav>
          </div>

          <div className="topbar-actions" style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                color: "var(--text-muted)",
              }}
              title={
                session.mode === "admin_token"
                  ? "Switch active tenant filter across Devices, Tasks, Workflows, and Desktop"
                  : "Session users are scoped to their own tenant"
              }
            >
              <span className="breadcrumb-prefix">Tenant</span>
              <select
                className="field mono"
                aria-label="Active tenant"
                value={activeTenant}
                disabled={session.mode !== "admin_token" && tenantOptions.length <= 1}
                onChange={(e) => {
                  const next = e.target.value;
                  setActiveTenant(next);
                  showToast(`Active tenant: ${next}`);
                }}
                style={{
                  width: "auto",
                  minWidth: 110,
                  maxWidth: 180,
                  padding: "4px 8px",
                  fontSize: 12,
                  height: 32,
                }}
              >
                {tenantOptions.map((tn) => (
                  <option key={tn} value={tn}>
                    {tn}
                  </option>
                ))}
              </select>
            </label>

            <FreshnessReadout state={freshness} label={t(locale, "status.updated", "Updated")} />

            <Button
              size="sm"
              aria-label="Open quick jump command palette"
              title="Quick jump (Ctrl+K)"
              onClick={() => {
                setPaletteQuery("");
                setPaletteIdx(0);
                setPaletteOpen(true);
              }}
            >
              <Command size={13} aria-hidden="true" />
              <span className="kbd cmd-kbd" aria-hidden="true">Ctrl K</span>
            </Button>

            <Button
              size="icon"
              aria-label="Refresh telemetry"
              title="Refresh telemetry"
              onClick={() => void refreshAll(false)}
            >
              <RefreshCw
                size={14}
                aria-hidden="true"
                style={{
                  transition: "transform 0.4s ease",
                  transform: refreshSpin ? "rotate(360deg)" : "rotate(0deg)",
                }}
              />
            </Button>

            <Button
              size="icon"
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            </Button>

            <DropdownMenu
              label={session.username}
              items={[
                { label: "Fleet & Devices", shortcut: "G F", onClick: () => setSection("devices") },
                { label: "Live Terminal", shortcut: "G T", onClick: () => setSection("terminal") },
                { label: "Security & Policy", shortcut: "G S", onClick: () => setSection("security") },
                { label: "Incidents", shortcut: "G I", onClick: () => setSection("incidents") },
                { label: "Audit & Logs", shortcut: "G A", onClick: () => setSection("audit") },
                { type: "divider" },
                {
                  label: emergencyStop ? "Clear Emergency Stop" : "Emergency Stop",
                  danger: !emergencyStop,
                  onClick: async () => {
                    try {
                      const res = await api.setEmergencyStop(!emergencyStop);
                      setEmergencyStop(res.emergency_stop);
                      showToast(res.emergency_stop ? "Emergency stop engaged" : "Emergency stop cleared");
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : "Failed");
                    }
                  },
                },
                {
                  label: "Sign Out",
                  danger: true,
                  onClick: async () => {
                    await api.logout();
                    saveStoredSession(null);
                    setSession(null);
                  },
                },
              ]}
            />
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="main-content">
          {pollError && (
            <div style={{ marginBottom: 16 }}>
              <StateBanner
                kind="offline"
                title={t(locale, "state.offlineTitle")}
                detail={`${t(locale, "state.offlineDetail")} (${pollError})`}
                action={
                  <Button size="sm" onClick={() => void refreshAll(false)}>
                    Retry now
                  </Button>
                }
              />
            </div>
          )}
          {loading ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <SkeletonCard lines={2} />
              <div className="split-2">
                <SkeletonCard lines={4} />
                <SkeletonCard lines={4} />
              </div>
            </div>
          ) : section === "overview" ? (
            <OverviewView
              api={api}
              devices={devices}
              tasks={tasks}
              audit={audit}
              telemetry={telemetry}
              latencyMs={latencyMs}
              emergencyStop={emergencyStop}
              liveSamples={liveSamples}
              freshness={freshness}
              density={density}
              incidentCount={incidents?.count ?? 0}
              onNavigate={setSection}
              onInspectDevice={(dev) => {
                setInspectedDevice(dev);
                setSection("devices");
              }}
              onToast={showToast}
            />
          ) : section === "devices" ? (
            <FleetView
              api={api}
              devices={devices}
              selectedDevice={inspectedDevice}
              onSelectDevice={setInspectedDevice}
              onRefresh={() => refreshAll(false)}
              onToast={showToast}
            />
          ) : section === "terminal" ? (
            <TerminalView api={api} devices={devices} onToast={showToast} />
          ) : section === "desktop" ? (
            <DesktopView api={api} devices={devices} onToast={showToast} />
          ) : section === "tasks" ? (
            <TasksView
              api={api}
              tasks={tasks}
              devices={devices}
              onRefresh={() => refreshAll(false)}
              onToast={showToast}
              onInspectTrace={(traceId) => {
                setInspectedTraceId(traceId);
                setSection("audit");
              }}
            />
          ) : section === "workflows" ? (
            <WorkflowsView api={api} devices={devices} onToast={showToast} />
          ) : section === "agents" ? (
            <AgentsView api={api} devices={devices} density={density} onToast={showToast} />
          ) : section === "fleetops" ? (
            <FleetOpsView api={api} devices={devices} onToast={showToast} />
          ) : section === "security" ? (
            <SecurityView
              api={api}
              approvals={approvals}
              audit={audit}
              devices={devices}
              density={density}
              onRefresh={() => refreshAll(false)}
              onToast={showToast}
            />
          ) : section === "incidents" ? (
            <IncidentsView
              key={activeTenant}
              api={api}
              inbox={incidents}
              inboxLoadState={incidentLoadState}
              inboxLoadError={incidentLoadError}
              inboxRefreshError={incidentRefreshError}
              inboxLoading={incidentLoading}
              onRetryInbox={refreshIncidents}
              density={density}
              onRefresh={() => refreshAll(false)}
              onToast={showToast}
              onInspectDevice={(dev) => {
                setInspectedDevice(dev);
                setSection("devices");
              }}
              onInspectTrace={(traceId) => {
                setInspectedTraceId(traceId);
                setSection("audit");
              }}
            />
          ) : section === "audit" ? (
            <AuditLogsView
              api={api}
              audit={audit}
              auditLoadState={auditLoadState}
              auditLoadError={auditLoadError}
              auditRefreshError={auditRefreshError}
              auditLoading={auditLoading}
              onRetryAudit={refreshAudit}
              initialTraceId={inspectedTraceId}
              onToast={showToast}
            />
          ) : section === "connections" ? (
            <ConnectionsView api={api} onToast={showToast} />
          ) : section === "mcpservers" ? (
            <McpServersView api={api} density={density} onToast={showToast} />
          ) : section === "platform" ? (
            <PlatformAdminView api={api} devices={devices} tenant={session.tenant} onToast={showToast} />
          ) : section === "aiconsole" ? (
            <AiConsoleView api={api} onToast={showToast} />
          ) : (
            <SettingsView
              api={api}
              session={session}
              theme={theme}
              locale={locale}
              density={density}
              onDensityChange={setDensity}
              emergencyStop={emergencyStop}
              onToggleTheme={toggleTheme}
              onLocaleChange={(next) => {
                setLocale(next);
                showToast(next === "ar" ? "Switched to Arabic (RTL)" : "Switched to English (LTR)");
              }}
              onEmergencyStopChange={async (next) => {
                const res = await api.setEmergencyStop(next);
                setEmergencyStop(res.emergency_stop);
                showToast(res.emergency_stop ? "Emergency stop engaged" : "Emergency stop cleared");
              }}
              onLogout={async () => {
                await api.logout();
                saveStoredSession(null);
                setSession(null);
              }}
              onToast={showToast}
            />
          )}
        </main>
      </div>

      <Modal
        open={paletteOpen}
        title="Quick jump"
        onClose={() => setPaletteOpen(false)}
        maxWidth={440}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <input
            type="text"
            aria-label="Filter commands"
            className="field"
            autoFocus
            placeholder="Jump to view or action"
            value={paletteQuery}
            onChange={(e) => {
              setPaletteQuery(e.target.value);
              setPaletteIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPaletteIdx((i) => (paletteCommands.length ? (i + 1) % paletteCommands.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setPaletteIdx((i) =>
                  paletteCommands.length ? (i - 1 + paletteCommands.length) % paletteCommands.length : 0,
                );
              } else if (e.key === "Enter" && paletteCommands.length > 0) {
                e.preventDefault();
                const target = paletteCommands[Math.min(paletteIdx, paletteCommands.length - 1)];
                setPaletteOpen(false);
                target.run();
              }
            }}
          />
          <div role="listbox" aria-label="Quick jump commands" style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 340, overflowY: "auto" }}>
            {paletteCommands.length === 0 ? (
              <div style={{ padding: "18px 8px", textAlign: "center", fontSize: 12, color: "var(--text-muted)" }}>
                No matching views or actions.
              </div>
            ) : (
              paletteCommands.map((cmd, idx) => {
                const selected = idx === Math.min(paletteIdx, paletteCommands.length - 1);
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`nav-item ${selected ? "active" : ""}`}
                    onMouseEnter={() => setPaletteIdx(idx)}
                    onClick={() => {
                      setPaletteOpen(false);
                      cmd.run();
                    }}
                  >
                    <span style={{ flex: 1 }}>{cmd.label}</span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {cmd.meta}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      </Modal>

      <ToastBanner message={toast} />
    </div>
  );
}
