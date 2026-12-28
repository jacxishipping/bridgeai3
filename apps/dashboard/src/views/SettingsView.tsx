import { useEffect, useState } from "react";
import { AlertOctagon, Bell, Database, Globe, Moon, Plus, Sun, Users } from "lucide-react";
import type { ApiClient } from "../api";
import type { Locale } from "../i18n";
import type {
  AlertConfigState,
  AlertDelivery,
  AuthSession,
  BackupItem,
  ReadinessResponse,
  TenantUsageSummary,
  ThemeMode,
  UserRecord,
} from "../types";
import { Button, Modal, StateBanner, StatusBadge, SurfaceCard, Toggle } from "../components/ui";

export function SettingsView({
  api,
  session,
  theme,
  locale,
  density,
  onDensityChange,
  emergencyStop,
  onToggleTheme,
  onLocaleChange,
  onEmergencyStopChange,
  onLogout,
  onToast,
}: {
  api: ApiClient;
  session: AuthSession;
  theme: ThemeMode;
  locale: Locale;
  density: "compact" | "normal";
  onDensityChange: (next: "compact" | "normal") => void;
  emergencyStop: boolean;
  onToggleTheme: () => void;
  onLocaleChange: (next: Locale) => void;
  onEmergencyStopChange: (next: boolean) => Promise<void>;
  onLogout: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [readiness, setReadiness] = useState<ReadinessResponse | null>(null);
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [backups, setBackups] = useState<BackupItem[]>([]);
  const [backupBackend, setBackupBackend] = useState("sqlite");
  const [backupLoadState, setBackupLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [backupLoadError, setBackupLoadError] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<AlertConfigState>({
    slack_webhook: "",
    discord_webhook: "",
    telegram_chat_id: "",
    generic_webhook: "",
  });
  const [deliveries, setDeliveries] = useState<AlertDelivery[]>([]);
  const [tenants, setTenants] = useState<TenantUsageSummary[]>([]);
  const [tenantOpen, setTenantOpen] = useState(false);
  const [newTenantId, setNewTenantId] = useState("");
  const [newTenantName, setNewTenantName] = useState("");
  const [newTenantTier, setNewTenantTier] = useState<"free" | "pro" | "enterprise">("pro");
  const [editTenant, setEditTenant] = useState<TenantUsageSummary | null>(null);
  const [editTenantName, setEditTenantName] = useState("");
  const [editTenantTier, setEditTenantTier] = useState<"free" | "pro" | "enterprise">("pro");
  const [editTenantStatus, setEditTenantStatus] = useState<"active" | "suspended">("active");
  const [editMaxDevices, setEditMaxDevices] = useState("50");
  const [editMaxStreams, setEditMaxStreams] = useState("15");
  const [editMaxDailyTasks, setEditMaxDailyTasks] = useState("10000");
  const [editMaxMemoryChunks, setEditMaxMemoryChunks] = useState("5000");
  const [editRateLimitRpm, setEditRateLimitRpm] = useState("600");
  const [savingQuotas, setSavingQuotas] = useState(false);

  // Create User Modal
  const [userOpen, setUserOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"viewer" | "operator" | "admin">("operator");

  async function loadBackups() {
    setBackupLoadState("loading");
    setBackupLoadError(null);
    try {
      const response: unknown = await api.listBackups();
      if (!response || typeof response !== "object" || Array.isArray(response)) {
        throw new Error("The Control Plane returned an invalid backup list.");
      }
      const payload = response as Record<string, unknown>;
      const items = payload.items;
      if (
        !Array.isArray(items) ||
        typeof payload.backend !== "string" ||
        payload.backend.trim().length === 0 ||
        items.some((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
          const item = entry as Record<string, unknown>;
          return (
            typeof item.filename !== "string" ||
            item.filename.trim().length === 0 ||
            typeof item.size_bytes !== "number" ||
            !Number.isFinite(item.size_bytes) ||
            item.size_bytes < 0 ||
            typeof item.created_at !== "number" ||
            !Number.isFinite(item.created_at)
          );
        })
      ) {
        throw new Error("The Control Plane returned an incomplete backup list.");
      }

      setBackups(items as BackupItem[]);
      setBackupBackend(payload.backend);
      setBackupLoadState("ready");
    } catch (error) {
      setBackupLoadError(error instanceof Error ? error.message : "Unknown error while loading backups.");
      setBackupLoadState("error");
    }
  }

  async function loadAll() {
    const [rd, us, al, dl, tn] = await Promise.all([
      api.getReadiness().catch(() => null),
      api.listUsers().catch(() => []),
      api.getAlertsConfig().catch(() => null),
      api.listAlertDeliveries().catch(() => []),
      api.listTenants().catch(() => ({ tenants: ["default"], items: [] })),
    ]);
    setReadiness(rd);
    setUsers(us);
    if (al) setAlerts((prev) => ({ ...prev, ...al }));
    setDeliveries(dl);
    setTenants(tn.items || []);
  }

  useEffect(() => {
    void loadAll();
    void loadBackups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">
          Admin, RBAC, Backups &amp; Alerts
        </h1>
        <p className="page-sub">
          Operator accounts, verified SQLite/Postgres backups, multi-channel alert webhooks, and emergency lockdown.
        </p>
      </div>

      <div className="split-2">
        {/* Session & Appearance */}
        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          <span style={{ fontSize: 14, fontWeight: 500 }}>Operator Session &amp; Theme</span>

          <div
            style={{
              padding: 12,
              borderRadius: 8,
              background: "var(--bg-raised)",
              border: "1px solid var(--border-hair)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--text-muted)" }}>Principal</span>
              <span className="mono">{session.username}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--text-muted)" }}>Role / Tenant</span>
              <span className="mono">
                {session.role} · {session.tenant}
              </span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--text-muted)" }}>Auth Mode</span>
              <span className="mono">{session.mode}</span>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 13 }}>Color Theme ({theme})</span>
            <Button size="sm" onClick={onToggleTheme}>
              {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
              <span>Switch to {theme === "dark" ? "Light" : "Dark"}</span>
            </Button>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
              <Globe size={13} /> Language &amp; Direction
            </span>
            <select
              aria-label="Language and direction"
              className="field mono"
              style={{ width: 170 }}
              value={locale}
              onChange={(e) => onLocaleChange(e.target.value === "ar" ? "ar" : "en")}
            >
              <option value="en">English (LTR)</option>
              <option value="ar">العربية (RTL)</option>
            </select>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div>
              <div style={{ fontSize: 13 }}>Row density</div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                Compact fits more rows per screen. Normal is easier to scan.
              </div>
            </div>
            <select
              aria-label="Table row density"
              className="field mono"
              style={{ width: 130 }}
              value={density}
              onChange={(e) => onDensityChange(e.target.value === "compact" ? "compact" : "normal")}
            >
              <option value="normal">Normal</option>
              <option value="compact">Compact</option>
            </select>
          </div>

          <div style={{ paddingTop: 6 }}>
            <Button variant="danger" size="sm" onClick={() => void onLogout()}>
              Sign Out
            </Button>
          </div>
        </SurfaceCard>

        {/* Emergency Stop & Readiness */}
        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 14, fontWeight: 500 }}>
              <AlertOctagon size={15} style={{ color: "var(--err)" }} /> Emergency Fleet Lockdown
            </span>
            <StatusBadge
              status={emergencyStop ? "err" : "ok"}
              label={emergencyStop ? "STOPPED" : "Normal"}
            />
          </div>

          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Immediately halts task dispatch across all connected agents and broadcasts emergency-stop cancellation.
          </p>

          <Toggle
            checked={emergencyStop}
            onChange={(v) => void onEmergencyStopChange(v)}
            label={emergencyStop ? "Emergency Stop Active (toggle off to resume)" : "Activate Emergency Stop"}
          />

          <div
            style={{
              marginTop: 4,
              paddingTop: 12,
              borderTop: "1px solid var(--border-hair)",
              display: "flex",
              justifyContent: "space-between",
              fontSize: 12,
            }}
          >
            <span style={{ color: "var(--text-muted)" }}>Database / Readiness</span>
            <span className="mono">
              {readiness?.status ?? "unknown"} ({readiness?.database ?? "connected"})
            </span>
          </div>
        </SurfaceCard>
      </div>

      {/* Users & RBAC + Backups */}
      <div className="split-2">
        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 14, fontWeight: 500 }}>
              <Users size={15} /> Users &amp; RBAC ({users.length})
            </span>
            <Button size="sm" onClick={() => setUserOpen(true)}>
              <Plus size={12} /> Add User
            </Button>
          </div>
          {users.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
              No local user accounts created yet. Create an operator/admin user to enable password logins.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {users.map((u) => (
                <div
                  key={u.username}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: "var(--bg-raised)",
                    border: "1px solid var(--border-hair)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div>
                    <span className="mono" style={{ fontWeight: 500 }}>
                      {u.username}
                    </span>{" "}
                    <span className="mono" style={{ color: "var(--text-muted)" }}>
                      ({u.role})
                    </span>
                  </div>
                  <Toggle
                    checked={!u.disabled}
                    onChange={async (active) => {
                      await api.updateUser(u.username, u.role, !active);
                      onToast(`${u.username} ${active ? "enabled" : "disabled"}`);
                      await loadAll();
                    }}
                    label={u.disabled ? "Disabled" : "Active"}
                  />
                </div>
              ))}
            </div>
          )}
        </SurfaceCard>

        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 14, fontWeight: 500 }}>
              <Database size={15} /> {backupLoadState === "ready" ? `Backups (${backupBackend})` : "Backups"}
            </span>
            <Button
              size="sm"
              variant="primary"
              onClick={async () => {
                const bk = await api.createBackup();
                onToast(`Created backup ${bk.filename}`);
                await loadBackups();
              }}
            >
              <Plus size={12} /> Create Snapshot
            </Button>
          </div>
          {backupLoadState === "loading" ? (
            <div role="status" aria-label="Loading backup snapshots" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading snapshots…</span>
              <div className="skel" style={{ height: 44, borderRadius: 8 }} />
              <div className="skel" style={{ height: 44, borderRadius: 8, opacity: 0.45 }} />
            </div>
          ) : backupLoadState === "error" ? (
            <StateBanner
              kind="offline"
              title="Couldn't load backup snapshots"
              detail={backupLoadError ?? "The Control Plane did not return a usable backup list."}
              action={<Button size="sm" onClick={() => void loadBackups()}>Retry</Button>}
            />
          ) : backups.length === 0 ? (
            <StateBanner
              kind="empty"
              title="No snapshots taken yet"
              detail="Create a snapshot to establish a restore point for the Control Plane."
            />
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {backups.slice(0, 6).map((b) => (
                <div
                  key={b.filename}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: "var(--bg-raised)",
                    border: "1px solid var(--border-hair)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <div>
                    <div className="mono" style={{ fontSize: 12 }}>{b.filename}</div>
                    <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {(b.size_bytes / 1024).toFixed(1)} KB
                    </div>
                  </div>
                  <Button
                    size="sm"
                    onClick={async () => {
                      await api.restoreBackup(b.filename);
                      onToast(`Restored ${b.filename}`);
                      await loadBackups();
                    }}
                  >
                    Restore
                  </Button>
                </div>
              ))}
            </div>
          )}
        </SurfaceCard>
      </div>

      {/* Multi-Channel Alert Webhooks */}
      <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 14, fontWeight: 500 }}>
          <Bell size={15} /> Multi-Channel Alert Dispatcher
        </div>
        <div className="split-2">
          <div>
            <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
              Slack Webhook URL
            </label>
            <input
              type="url"
              className="field mono"
              placeholder="https://hooks.slack.com/services/"
              value={alerts.slack_webhook}
              onChange={(e) => setAlerts((a) => ({ ...a, slack_webhook: e.target.value }))}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
              Discord Webhook URL
            </label>
            <input
              type="url"
              className="field mono"
              placeholder="https://discord.com/api/webhooks/"
              value={alerts.discord_webhook}
              onChange={(e) => setAlerts((a) => ({ ...a, discord_webhook: e.target.value }))}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
              Telegram Chat ID
            </label>
            <input
              type="text"
              className="field mono"
              placeholder="-100"
              value={alerts.telegram_chat_id}
              onChange={(e) => setAlerts((a) => ({ ...a, telegram_chat_id: e.target.value }))}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
              Generic / PagerDuty Webhook URL
            </label>
            <input
              type="url"
              className="field mono"
              placeholder="https://"
              value={alerts.generic_webhook}
              onChange={(e) => setAlerts((a) => ({ ...a, generic_webhook: e.target.value }))}
            />
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Button
            variant="primary"
            size="sm"
            onClick={async () => {
              await api.updateAlertsConfig(alerts);
              onToast("Alert channels saved");
            }}
          >
            Save Channels
          </Button>
          <Button
            size="sm"
            onClick={async () => {
              await api.testAlerts();
              onToast("Dispatched test alert");
              await loadAll();
            }}
          >
            Send Test Alert
          </Button>
        </div>

        {deliveries.length > 0 && (
          <div style={{ fontSize: 12, color: "var(--text-muted)" }} className="mono">
            Last delivery: [{deliveries[0].channel}] {deliveries[0].title} —{" "}
            {deliveries[0].ok ? "OK" : deliveries[0].detail || "Failed"}
          </div>
        )}
      </SurfaceCard>

      {/* Pillar 9: Production SaaS Multi-Tenancy, Quotas & Usage Metering */}
      <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 14, fontWeight: 500 }}>
            <Globe size={15} style={{ color: "var(--accent)" }} /> Production SaaS Tenancy &amp; Resource Quotas ({tenants.length || 1})
          </span>
          <Button size="sm" variant="primary" onClick={() => setTenantOpen(true)}>
            <Plus size={12} /> Provision Tenant
          </Button>
        </div>

        {tenants.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Default Enterprise Workspace active. Provision additional tenants to isolate devices, tasks, streams, and memory quotas.
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 10 }}>
            {tenants.map((t) => (
              <div
                key={t.tenant_id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: "var(--bg-raised)",
                  border: "1px solid var(--border-hair)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  fontSize: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>{t.name}</div>
                    <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      tenant: {t.tenant_id} · {t.quotas.rate_limit_rpm} RPM
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <StatusBadge
                      status={t.status === "active" ? "ok" : "err"}
                      label={`${t.plan_tier.toUpperCase()} · ${t.status}`}
                    />
                    <Button
                      size="sm"
                      onClick={() => {
                        setEditTenant(t);
                        setEditTenantName(t.name);
                        setEditTenantTier(
                          t.plan_tier === "free" || t.plan_tier === "pro" || t.plan_tier === "enterprise"
                            ? t.plan_tier
                            : "pro",
                        );
                        setEditTenantStatus(t.status === "suspended" ? "suspended" : "active");
                        setEditMaxDevices(String(t.quotas.max_devices));
                        setEditMaxStreams(String(t.quotas.max_concurrent_streams));
                        setEditMaxDailyTasks(String(t.quotas.max_daily_tasks));
                        setEditMaxMemoryChunks(String(t.quotas.max_memory_chunks));
                        setEditRateLimitRpm(String(t.quotas.rate_limit_rpm));
                      }}
                    >
                      Edit Quotas
                    </Button>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, fontSize: 12 }} className="mono">
                  <div>
                    Devices: {t.usage.active_devices}/{t.quotas.max_devices} ({t.utilization_pct.devices}%)
                  </div>
                  <div>
                    Streams: {t.usage.active_streams}/{t.quotas.max_concurrent_streams}
                  </div>
                  <div>
                    24h Tasks: {t.usage.daily_tasks}/{t.quotas.max_daily_tasks}
                  </div>
                  <div>
                    Memory: {t.usage.memory_chunks}/{t.quotas.max_memory_chunks}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </SurfaceCard>

      {/* Edit Tenant Quotas Modal */}
      <Modal
        open={editTenant !== null}
        title={editTenant ? `Edit Quotas — ${editTenant.tenant_id}` : "Edit Tenant Quotas"}
        onClose={() => setEditTenant(null)}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <input
            className="field"
            placeholder="Organization / Workspace Name"
            value={editTenantName}
            onChange={(e) => setEditTenantName(e.target.value)}
          />
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Plan Tier
              <select
                className="field mono"
                value={editTenantTier}
                onChange={(e) => setEditTenantTier(e.target.value as "free" | "pro" | "enterprise")}
              >
                <option value="free">free</option>
                <option value="pro">pro</option>
                <option value="enterprise">enterprise</option>
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Status
              <select
                className="field mono"
                value={editTenantStatus}
                onChange={(e) => setEditTenantStatus(e.target.value as "active" | "suspended")}
              >
                <option value="active">active</option>
                <option value="suspended">suspended</option>
              </select>
            </label>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Max Devices
              <input type="number" min={1} className="field mono" value={editMaxDevices} onChange={(e) => setEditMaxDevices(e.target.value)} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Max Concurrent Streams
              <input type="number" min={0} className="field mono" value={editMaxStreams} onChange={(e) => setEditMaxStreams(e.target.value)} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Max Daily Tasks
              <input type="number" min={1} className="field mono" value={editMaxDailyTasks} onChange={(e) => setEditMaxDailyTasks(e.target.value)} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
              Max Memory Chunks
              <input type="number" min={0} className="field mono" value={editMaxMemoryChunks} onChange={(e) => setEditMaxMemoryChunks(e.target.value)} />
            </label>
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            Rate Limit (RPM)
            <input type="number" min={10} className="field mono" value={editRateLimitRpm} onChange={(e) => setEditRateLimitRpm(e.target.value)} />
          </label>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="ghost" onClick={() => setEditTenant(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={savingQuotas || !editTenant}
              onClick={async () => {
                if (!editTenant) return;
                setSavingQuotas(true);
                try {
                  await api.updateTenantQuotas(editTenant.tenant_id, {
                    name: editTenantName.trim() || editTenant.name,
                    plan_tier: editTenantTier,
                    status: editTenantStatus,
                    max_devices: Number(editMaxDevices) || editTenant.quotas.max_devices,
                    max_concurrent_streams: Number(editMaxStreams) || 0,
                    max_daily_tasks: Number(editMaxDailyTasks) || editTenant.quotas.max_daily_tasks,
                    max_memory_chunks: Number(editMaxMemoryChunks) || 0,
                    rate_limit_rpm: Number(editRateLimitRpm) || editTenant.quotas.rate_limit_rpm,
                  });
                  onToast(`Updated quotas for '${editTenant.tenant_id}'`);
                  setEditTenant(null);
                  await loadAll();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Failed to update tenant quotas");
                } finally {
                  setSavingQuotas(false);
                }
              }}
            >
              {savingQuotas ? "Saving…" : "Save Quotas"}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Provision SaaS Tenant Modal */}
      <Modal open={tenantOpen} title="Provision / Configure SaaS Tenant" onClose={() => setTenantOpen(false)}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <input
            className="field mono"
            placeholder="Tenant ID (e.g. acme-prod)"
            value={newTenantId}
            onChange={(e) => setNewTenantId(e.target.value)}
          />
          <input
            className="field"
            placeholder="Organization / Workspace Name (e.g. Acme Robotics)"
            value={newTenantName}
            onChange={(e) => setNewTenantName(e.target.value)}
          />
          <select
            className="field mono"
            value={newTenantTier}
            onChange={(e) => setNewTenantTier(e.target.value as "free" | "pro" | "enterprise")}
          >
            <option value="free">free (5 devices · 2 streams · 500 daily tasks)</option>
            <option value="pro">pro (50 devices · 15 streams · 10,000 daily tasks)</option>
            <option value="enterprise">enterprise (10,000 devices · 500 streams · 1M daily tasks)</option>
          </select>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="ghost" onClick={() => setTenantOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!newTenantId.trim()}
              onClick={async () => {
                try {
                  await api.createOrConfigureTenant({
                    tenant_id: newTenantId.trim(),
                    name: newTenantName.trim() || newTenantId.trim(),
                    plan_tier: newTenantTier,
                  });
                  setTenantOpen(false);
                  setNewTenantId("");
                  setNewTenantName("");
                  onToast(`Configured SaaS tenant '${newTenantId.trim()}' (${newTenantTier})`);
                  await loadAll();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Failed to configure tenant");
                }
              }}
            >
              Save Tenant
            </Button>
          </div>
        </div>
      </Modal>

      {/* Add User Modal */}
      <Modal open={userOpen} title="Create Control Plane User" onClose={() => setUserOpen(false)}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <input
            className="field"
            placeholder="Username"
            value={newUsername}
            onChange={(e) => setNewUsername(e.target.value)}
          />
          <input
            type="password"
            className="field"
            placeholder="Password (min 8 chars)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <select
            className="field mono"
            value={newRole}
            onChange={(e) => setNewRole(e.target.value as "viewer" | "operator" | "admin")}
          >
            <option value="viewer">viewer (Read-only)</option>
            <option value="operator">operator (Tasks &amp; Desktop)</option>
            <option value="admin">admin (Full Governance)</option>
          </select>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="ghost" onClick={() => setUserOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={async () => {
                try {
                  await api.createUser({ username: newUsername, password: newPassword, role: newRole });
                  setUserOpen(false);
                  setNewUsername("");
                  setNewPassword("");
                  onToast(`Created user ${newUsername}`);
                  await loadAll();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Failed to create user");
                }
              }}
            >
              Create User
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
