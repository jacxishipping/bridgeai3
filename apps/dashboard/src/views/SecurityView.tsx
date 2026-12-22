import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Check, Download, RefreshCw, ShieldAlert, Upload, X } from "lucide-react";
import type { ApiClient } from "../api";
import type { ApprovalRecord, AuditRecord, DeviceRecord, PolicyHistoryEntry, PolicyState } from "../types";
import {
  Accordion,
  Button,
  Modal,
  StateBanner,
  StatusBadge,
  SurfaceCard,
  TimelineFeed,
} from "../components/ui";
import { PolicyForm } from "../components/PolicyForm";

const DEFAULT_POLICY: PolicyState = {
  allow_writes: true,
  allow_tier3: false,
  allow_shell: false,
  allow_file_deletion: false,
  allow_package_install: false,
  desktop_enabled: false,
  max_tier_unattended: 2,
  allowed_apps: [],
  note: "Updated via dashboard",
};

const POLICY_DIFF_FIELDS: Array<{ key: keyof PolicyState; label: string; riskOnEnable?: boolean }> = [
  { key: "allow_writes", label: "Tier 2 File Writes", riskOnEnable: true },
  { key: "allow_tier3", label: "Tier 3 System Actions", riskOnEnable: true },
  { key: "allow_shell", label: "Shell Execution (run_shell)", riskOnEnable: true },
  { key: "allow_package_install", label: "Package Install", riskOnEnable: true },
  { key: "desktop_enabled", label: "Interactive Desktop Automation", riskOnEnable: true },
  { key: "allow_file_deletion", label: "Tier 4 File Deletion", riskOnEnable: true },
  { key: "max_tier_unattended", label: "Max Unattended Tier", riskOnEnable: true },
  { key: "allowed_apps", label: "Allowed Desktop Apps" },
  { key: "allowed_services", label: "Allowed Services" },
];

const PREPUBLISH_SIM_TOOLS = [
  "get_system_info",
  "write_workspace_file",
  "run_shell",
  "mouse_click",
  "delete_workspace_file",
];

type PolicyLoadStatus = "loading" | "ready" | "error";

type PolicyResponse = {
  version: number;
  policy: Partial<PolicyState>;
  note?: string;
};

const POLICY_BOOLEAN_FIELDS = [
  "allow_writes",
  "allow_tier3",
  "allow_file_deletion",
  "allow_shell",
  "allow_package_install",
  "desktop_enabled",
] as const;
const POLICY_LIST_FIELDS = ["allowed_apps", "allowed_services"] as const;
const POLICY_FIELDS = new Set<string>([
  ...POLICY_BOOLEAN_FIELDS,
  ...POLICY_LIST_FIELDS,
  "max_tier_unattended",
]);

function parsePolicyResponse(value: unknown): PolicyResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The Control Plane returned an invalid policy response.");
  }

  const response = value as Record<string, unknown>;
  const rawPolicy = response.policy;
  if (
    typeof response.version !== "number" ||
    !Number.isInteger(response.version) ||
    response.version < 0 ||
    !rawPolicy ||
    typeof rawPolicy !== "object" ||
    Array.isArray(rawPolicy) ||
    (response.note !== undefined && typeof response.note !== "string")
  ) {
    throw new Error("The Control Plane returned an incomplete policy response.");
  }

  const policy = rawPolicy as Record<string, unknown>;
  if (!Object.keys(policy).some((key) => POLICY_FIELDS.has(key))) {
    throw new Error("The Control Plane returned a policy with no recognized settings.");
  }
  for (const key of POLICY_BOOLEAN_FIELDS) {
    if (key in policy && typeof policy[key] !== "boolean") {
      throw new Error(`The Control Plane returned an invalid policy setting: ${key}.`);
    }
  }
  for (const key of POLICY_LIST_FIELDS) {
    if (key in policy && (!Array.isArray(policy[key]) || policy[key].some((item) => typeof item !== "string"))) {
      throw new Error(`The Control Plane returned an invalid policy setting: ${key}.`);
    }
  }
  if (
    "max_tier_unattended" in policy &&
    (typeof policy.max_tier_unattended !== "number" || !Number.isInteger(policy.max_tier_unattended))
  ) {
    throw new Error("The Control Plane returned an invalid policy setting: max_tier_unattended.");
  }
  if ("note" in policy && typeof policy.note !== "string") {
    throw new Error("The Control Plane returned an invalid policy setting: note.");
  }

  return {
    version: response.version,
    policy: policy as Partial<PolicyState>,
    ...(typeof response.note === "string" ? { note: response.note } : {}),
  };
}

function PolicyStateNotice({
  kind,
  title,
  detail,
  action,
}: {
  kind: "loading" | "info" | "error";
  title: string;
  detail: string;
  action?: ReactNode;
}) {
  const isError = kind === "error";
  return (
    <div
      role={isError ? "alert" : "status"}
      className="state-banner"
      style={{
        padding: "12px 14px",
        borderRadius: 10,
        border: `1px solid ${isError ? "rgba(229, 72, 77, 0.35)" : "var(--border-hair)"}`,
        background: isError ? "rgba(229, 72, 77, 0.08)" : "var(--bg-raised)",
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 500, color: isError ? "var(--err)" : "var(--text-primary)" }}>
          {title}
        </span>
        <span style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}>{detail}</span>
      </div>
      {action && <div style={{ flexShrink: 0 }}>{action}</div>}
    </div>
  );
}

function formatExpiry(expiresAt?: number | null): { label: string; expired: boolean } {
  if (!expiresAt) return { label: "No expiry set", expired: false };
  const remainingSec = Math.floor(expiresAt - Date.now() / 1000);
  if (remainingSec <= 0) return { label: "Expired", expired: true };
  if (remainingSec < 60) return { label: `Expires in ${remainingSec}s`, expired: false };
  const mins = Math.floor(remainingSec / 60);
  return { label: `Expires in ${mins}m ${remainingSec % 60}s`, expired: false };
}

export function SecurityView({
  api,
  approvals,
  audit,
  devices,
  density = "normal",
  onRefresh,
  onToast,
}: {
  api: ApiClient;
  approvals: ApprovalRecord[];
  audit: AuditRecord[];
  devices: DeviceRecord[];
  density?: "compact" | "normal";
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [policyVersion, setPolicyVersion] = useState(0);
  const [history, setHistory] = useState<PolicyHistoryEntry[]>([]);
  const [livePolicy, setLivePolicy] = useState<PolicyState>(DEFAULT_POLICY);
  const [policy, setPolicy] = useState<PolicyState>(DEFAULT_POLICY);
  const [policyLoadState, setPolicyLoadState] = useState<PolicyLoadStatus>("loading");
  const [policyLoadError, setPolicyLoadError] = useState<string | null>(null);
  const [policyRefreshError, setPolicyRefreshError] = useState<string | null>(null);
  const [policyNote, setPolicyNote] = useState<string | null>(null);
  const [policyRefreshing, setPolicyRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const confirmedPolicyRef = useRef<PolicyResponse | null>(null);
  const policyReady = policyLoadState === "ready" && !policyRefreshing;

  // Pre-publish Diff + Blast Radius + Simulation Review Modal (Release 3)
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewSims, setReviewSims] = useState<Array<{ tool: string; result: Record<string, unknown> }>>([]);
  const [reviewLoading, setReviewLoading] = useState(false);

  // Policy-as-Code Signed Import/Export Modal (Release 4)
  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState("");
  const [importPreview, setImportPreview] = useState<Record<string, unknown> | null>(null);
  const [importBusy, setImportBusy] = useState(false);

  // Simulator
  const [simTool, setSimTool] = useState("run_shell");
  const [simResult, setSimResult] = useState<string>("");

  function applyPolicyResponse(response: PolicyResponse) {
    const merged = { ...DEFAULT_POLICY, ...response.policy };
    confirmedPolicyRef.current = { ...response, policy: merged };
    setPolicyVersion(response.version);
    setLivePolicy(merged);
    setPolicy(merged);
    setPolicyNote(response.note ?? null);
    setPolicyLoadState("ready");
    setPolicyLoadError(null);
    setPolicyRefreshError(null);
  }

  async function loadPolicyState() {
    if (confirmedPolicyRef.current) {
      setPolicyRefreshing(true);
      setPolicyRefreshError(null);
    } else {
      setPolicyLoadState("loading");
      setPolicyLoadError(null);
    }

    void api.getPolicyHistory().then(setHistory).catch(() => setHistory([]));
    try {
      applyPolicyResponse(parsePolicyResponse(await api.getPolicy()));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error while loading policy.";
      if (confirmedPolicyRef.current) {
        setPolicyLoadState("ready");
        setPolicyRefreshError(message);
      } else {
        setPolicyLoadState("error");
        setPolicyLoadError(message);
      }
    } finally {
      setPolicyRefreshing(false);
    }
  }

  useEffect(() => {
    void loadPolicyState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const devicesById = useMemo(() => {
    const map = new Map<string, DeviceRecord>();
    devices.forEach((d) => map.set(d.id, d));
    return map;
  }, [devices]);

  const inheritingDevices = useMemo(
    () => devices.filter((d) => !d.revoked && !d.has_custom_policy),
    [devices],
  );
  const overrideDevicesCount = useMemo(
    () => devices.filter((d) => !d.revoked && d.has_custom_policy).length,
    [devices],
  );

  const policyDiffs = useMemo(() => {
    return POLICY_DIFF_FIELDS.filter(({ key }) => {
      return JSON.stringify(livePolicy[key]) !== JSON.stringify(policy[key]);
    }).map(({ key, label, riskOnEnable }) => {
      const before = livePolicy[key];
      const after = policy[key];
      const widened =
        Boolean(riskOnEnable) &&
        ((typeof after === "boolean" && after && !before) ||
          (typeof after === "number" && typeof before === "number" && after > before));
      return { key, label, before, after, widened };
    });
  }, [livePolicy, policy]);

  async function openPublishReview() {
    if (!policyReady) return;
    setReviewOpen(true);
    setReviewLoading(true);
    try {
      const results = await Promise.all(
        PREPUBLISH_SIM_TOOLS.map(async (tool) => {
          try {
            const res = await api.simulatePolicy(tool, policy);
            return { tool, result: res };
          } catch (err) {
            return { tool, result: { decision: "error", reason: err instanceof Error ? err.message : "sim error" } };
          }
        }),
      );
      setReviewSims(results);
    } finally {
      setReviewLoading(false);
    }
  }

  async function confirmPublishPolicy() {
    if (!policyReady) return;
    setSaving(true);
    try {
      const res = parsePolicyResponse(await api.savePolicy(policy));
      if (res.version < 1) throw new Error("The Control Plane returned an invalid published policy version.");
      applyPolicyResponse(res);
      setReviewOpen(false);
      onToast(`Published global policy v${res.version}`);
      await loadPolicyState();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save policy");
    } finally {
      setSaving(false);
    }
  }

  const pendingApprovals = approvals.filter((a) => a.status === "pending");

  const timelineItems = audit.slice(0, 6).map((a) => ({
    id: a.id,
    title: `${a.tool} · ${a.decision}`,
    meta: `${new Date(a.ts * 1000).toLocaleString()} · actor=${a.actor || "system"}`,
    color:
      a.decision === "allowed" || a.decision === "executed"
        ? "var(--ok)"
        : a.decision === "denied"
          ? "var(--err)"
          : "var(--accent)",
  }));

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">
          Security Policy, Allowlists &amp; Approvals
        </h1>
        <p className="page-sub">
          Review Tier 3/4 human approvals with rule, device context, expiry, and blast radius; diff and simulate policies before publishing.
        </p>
      </div>

      {/* Approvals Queue */}
      <SurfaceCard style={{ padding: 18 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 12,
          }}
        >
          <span style={{ fontSize: 14, fontWeight: 500 }}>Pending Human-in-the-Loop Approvals</span>
          <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {pendingApprovals.length} pending
          </span>
        </div>

        {pendingApprovals.length === 0 ? (
          <StateBanner
            kind="empty"
            title="No pending approvals"
            detail="Tier 3/4 requests requiring human confirmation will appear here with full arguments, device context, expiry, and blast radius."
          />
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {pendingApprovals.map((ap) => {
              const dev = ap.device_id ? devicesById.get(ap.device_id) : undefined;
              const expiry = formatExpiry(ap.expires_at);
              return (
                <div
                  key={ap.id}
                  style={{
                    padding: 14,
                    borderRadius: 8,
                    background: "var(--bg-raised)",
                    border: "1px solid var(--border-hair)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <div>
                      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 500 }}>
                        <span>{ap.tool || "task"}</span>
                        <StatusBadge status={(ap.tier ?? 3) >= 4 ? "err" : "warn"} label={`Tier ${ap.tier ?? 3}`} />
                        <StatusBadge status={expiry.expired ? "err" : "muted"} label={expiry.label} />
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 4 }}>
                        id={ap.id} · requested_by={ap.requested_by || "agent"}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={expiry.expired}
                        onClick={async () => {
                          await api.decideApproval(ap.id, "approved", "Approved in dashboard");
                          onToast(`Approved ${ap.id}`);
                          await onRefresh();
                        }}
                      >
                        <Check size={13} /> Approve
                      </Button>
                      <Button
                        size="sm"
                        onClick={async () => {
                          await api.replanApproval(ap.id, "Operator requested non-destructive replan.");
                          onToast(`Sent ${ap.id} for replan`);
                          await onRefresh();
                        }}
                      >
                        <RefreshCw size={12} /> Replan
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          await api.decideApproval(ap.id, "denied", "Denied in dashboard");
                          onToast(`Denied ${ap.id}`);
                          await onRefresh();
                        }}
                      >
                        <X size={13} /> Deny
                      </Button>
                    </div>
                  </div>

                  {/* Rule, Device Context & Blast Radius Grid */}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                      gap: 8,
                      padding: 10,
                      borderRadius: 6,
                      background: "var(--bg-card)",
                      border: "1px solid var(--border-hair)",
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Rule / Reason</div>
                      <div className="mono">{ap.reason || `Tier ${ap.tier ?? 3} requires explicit human approval`}</div>
                    </div>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Device Context</div>
                      <div className="mono">
                        {dev
                          ? `${dev.name} (${dev.os || "node"} · ${dev.status}${dev.group ? ` · grp:${dev.group}` : ""})`
                          : ap.device_id || "local"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Blast Radius</div>
                      <div className="mono">
                        1 endpoint ({dev?.name || ap.device_id || "local"})
                      </div>
                    </div>
                  </div>

                  {ap.args_json && (
                    <div>
                      <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
                        Exact Invocation Arguments:
                      </div>
                      <pre className="terminal" style={{ margin: 0, padding: 10, fontSize: 11 }}>
                        {ap.args_json}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SurfaceCard>

      {/* Policy Controls + Simulator */}
      <div className="split-2">
        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 14, fontWeight: 500 }}>Global Execution Policy</span>
            <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {policyReady
                ? `v${policyVersion}`
                : policyLoadState === "error"
                  ? "Baseline unavailable"
                  : "Loading baseline"} · {inheritingDevices.length} inheriting
            </span>
          </div>

          {(policyLoadState === "loading" || policyRefreshing) ? (
            <PolicyStateNotice
              kind="loading"
              title={policyRefreshing ? "Refreshing policy baseline" : "Loading policy baseline"}
              detail="Policy controls will be available once the Control Plane confirms the current policy."
            />
          ) : policyLoadState === "error" ? (
            <PolicyStateNotice
              kind="error"
              title="Couldn't load the current policy"
              detail={policyLoadError ?? "The Control Plane did not return a usable policy baseline."}
              action={<Button size="sm" onClick={() => void loadPolicyState()}>Retry</Button>}
            />
          ) : (
            <>
              {policyRefreshError && (
                <PolicyStateNotice
                  kind="error"
                  title="Couldn't refresh the current policy"
                  detail={`Showing the last confirmed v${policyVersion}. ${policyRefreshError}`}
                  action={<Button size="sm" onClick={() => void loadPolicyState()}>Retry</Button>}
                />
              )}
              {policyVersion === 0 && (
                <PolicyStateNotice
                  kind="info"
                  title="Environment defaults are active"
                  detail={`${policyNote ?? "No versioned policy yet; environment defaults apply."} Publishing your first change will create version 1.`}
                />
              )}
              {/* Editing is a draft: nothing is live until the review gate publishes a new version. */}
              <PolicyForm
                value={policy}
                onChange={setPolicy}
                onSave={() => void openPublishReview()}
                saving={saving}
                dirty={policyDiffs.length > 0}
                onReset={() => setPolicy(livePolicy)}
                actions={
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flex: 1,
                    }}
                  >
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      <Button
                        size="sm"
                        onClick={async () => {
                          try {
                            const bundle = await api.exportPolicyBundle();
                            const blob = new Blob([JSON.stringify(bundle, null, 2)], {
                              type: "application/json",
                            });
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement("a");
                            a.href = url;
                            a.download = `policy-bundle-v${bundle.source_version}.json`;
                            a.click();
                            URL.revokeObjectURL(url);
                            onToast(`Exported signed policy bundle (v${bundle.source_version})`);
                          } catch (err) {
                            onToast(err instanceof Error ? err.message : "Export failed");
                          }
                        }}
                      >
                        <Download size={12} /> Export signed
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => {
                          setImportPreview(null);
                          setImportOpen(true);
                        }}
                      >
                        <Upload size={12} /> Import signed
                      </Button>
                      {policyDiffs.length > 0 && (
                        <Button size="sm" variant="ghost" onClick={() => setPolicy(livePolicy)}>
                          Discard
                        </Button>
                      )}
                    </div>
                    <Button
                      variant="primary"
                      disabled={saving || policyDiffs.length === 0 || !policyReady}
                      onClick={() => void openPublishReview()}
                    >
                      <ShieldAlert size={13} /> Review and publish ({policyDiffs.length})
                    </Button>
                  </div>
                }
              />
            </>
          )}
        </SurfaceCard>

        <SurfaceCard style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
          <span style={{ fontSize: 14, fontWeight: 500 }}>Policy Simulator (Dry-Run)</span>
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>
            Test how the policy engine evaluates any tool under your draft toggles without executing anything.
          </p>
          {!policyReady && (
            <PolicyStateNotice
              kind="info"
              title="Simulator unavailable"
              detail="Load a confirmed policy baseline to evaluate draft settings. Retry in the policy panel above."
            />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="field mono"
              disabled={!policyReady}
              value={simTool}
              onChange={(e) => setSimTool(e.target.value)}
              placeholder="run_shell, mouse_click, read_file"
            />
            <Button
              disabled={!policyReady}
              onClick={async () => {
                if (!policyReady) return;
                try {
                  const res = await api.simulatePolicy(simTool, policy);
                  setSimResult(JSON.stringify(res, null, 2));
                } catch (err) {
                  setSimResult(err instanceof Error ? err.message : "Simulation failed");
                }
              }}
            >
              Simulate
            </Button>
          </div>
          <pre className="terminal" style={{ margin: 0, minHeight: 150, whiteSpace: "pre-wrap" }}>
            {policyReady ? simResult || "// Click Simulate to evaluate decide()" : "// Load current policy to enable simulation"}
          </pre>

          {history.length > 0 && (
            <div style={{ marginTop: 4 }}>
              <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                Recent Policy Versions ({history.length})
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 120, overflowY: "auto" }}>
                {history.slice(0, 6).map((h) => (
                  <div key={h.version} className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    v{h.version} · {h.created_by || "admin"} · {h.note || "policy update"}
                  </div>
                ))}
              </div>
            </div>
          )}
        </SurfaceCard>
      </div>

      {/* Audit Preview & Guardrail Accordion */}
      <div className="split-wide">
        <SurfaceCard style={{ padding: 18 }}>
          <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 14 }}>
            Recent Security Decisions
          </div>
          <TimelineFeed items={timelineItems} />
        </SurfaceCard>

        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text-secondary)" }}>
            Guardrail Reference
          </span>
          <Accordion
            items={[
              {
                title: "How do Windows & Control Plane policies interact?",
                body: "Enforcement uses intersection (fail-closed): desktop control and shell execution require opt-in on both the Control Plane and the enrolled Windows agent.",
              },
              {
                title: "What protects device tokens on Windows nodes?",
                body: "Device credentials are sealed with user-scoped Windows DPAPI (CryptProtectData) locally and rotated via /api/agent/rotate.",
              },
              {
                title: "How does Emergency Stop work?",
                body: "Triggering Emergency Stop persists across Control Plane restarts, rejects new tasks, and instructs connected agents to cancel active tasks and release held inputs.",
              },
            ]}
          />
        </div>
      </div>

      {/* Pre-Publish Diff, Blast Radius & Simulation Review Modal (Release 3) */}
      <Modal
        open={reviewOpen}
        title={`Pre-Publish Review · Policy v${policyVersion} → v${policyVersion + 1}`}
        onClose={() => setReviewOpen(false)}
        maxWidth={580}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <StateBanner
            kind={policyDiffs.some((d) => d.widened) ? "denied" : "degraded"}
            title={`Blast Radius: ${inheritingDevices.length} active device${inheritingDevices.length === 1 ? "" : "s"} inherit global policy`}
            detail={`${overrideDevicesCount} device${overrideDevicesCount === 1 ? "" : "s"} use custom per-device overrides and will not be overwritten.${
              policyDiffs.some((d) => d.widened)
                ? " One or more changes widen execution permissions."
                : ""
            }`}
          />

          <div>
            <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
              Policy Diff ({policyDiffs.length} field{policyDiffs.length === 1 ? "" : "s"} changed)
            </div>
            {policyDiffs.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                No toggle differences detected against live v{policyVersion}.
              </div>
            ) : (
              <SurfaceCard style={{ overflow: "hidden" }} className={`density-${density}`}>
                <table className="saas-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th>Setting</th>
                      <th>Current (v{policyVersion})</th>
                      <th>Proposed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {policyDiffs.map((d) => (
                      <tr key={String(d.key)}>
                        <td>{d.label}</td>
                        <td className="mono" style={{ color: "var(--text-muted)" }}>
                          {JSON.stringify(d.before)}
                        </td>
                        <td
                          className="mono"
                          style={{
                            fontWeight: 500,
                            color: d.widened ? "var(--warn)" : "var(--ok)",
                          }}
                        >
                          {JSON.stringify(d.after)} {d.widened ? "widened" : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </SurfaceCard>
            )}
          </div>

          <div>
            <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
              Pre-Publish Simulation Results
            </div>
            {reviewLoading ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>Simulating representative tools...</div>
            ) : (
              <SurfaceCard style={{ overflow: "hidden" }} className={`density-${density}`}>
                <table className="saas-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th>Tool</th>
                      <th>Tier</th>
                      <th>Decision</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reviewSims.map(({ tool, result }) => {
                      const decision = String(result.decision ?? (result.allowed ? "allowed" : "denied"));
                      return (
                        <tr key={tool}>
                          <td className="mono">{tool}</td>
                          <td className="mono">Tier {String(result.tier ?? "?")}</td>
                          <td>
                            <StatusBadge
                              status={
                                decision === "allowed"
                                  ? "ok"
                                  : decision === "needs_approval"
                                    ? "warn"
                                    : "err"
                              }
                              label={decision}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </SurfaceCard>
            )}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
            <Button variant="ghost" disabled={saving} onClick={() => setReviewOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving || !policyReady} onClick={() => void confirmPublishPolicy()}>
              {saving ? "Publishing..." : `Confirm & Publish v${policyVersion + 1}`}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Policy-as-Code Signed Import Modal (Release 4) */}
      <Modal
        open={importOpen}
        title="Import Signed Policy Bundle (Policy-as-Code)"
        onClose={() => setImportOpen(false)}
        maxWidth={560}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            Paste a signed <span className="mono">ai-bridge-policy-bundle/v1</span> JSON document. Signatures and SHA-256 digests are verified server-side; run Dry-Run first to inspect diffs and simulations.
          </div>
          <textarea
            rows={7}
            className="field mono"
            placeholder='{"schema": "ai-bridge-policy-bundle/v1", "signature": "...", ...}'
            value={importJson}
            onChange={(e) => {
              setImportJson(e.target.value);
              setImportPreview(null);
            }}
          />
          {importPreview && (
            <pre className="terminal" style={{ margin: 0, maxHeight: 180, whiteSpace: "pre-wrap", fontSize: 11 }}>
              {JSON.stringify(importPreview, null, 2)}
            </pre>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="ghost" disabled={importBusy} onClick={() => setImportOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={importBusy || !importJson.trim()}
              onClick={async () => {
                setImportBusy(true);
                try {
                  const parsed = JSON.parse(importJson) as Record<string, unknown>;
                  const res = await api.importPolicyBundle(parsed, true);
                  setImportPreview(res);
                  onToast("Signature verified (dry-run)");
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Dry-run verification failed");
                } finally {
                  setImportBusy(false);
                }
              }}
            >
              Verify &amp; Dry-Run
            </Button>
            <Button
              variant="primary"
              disabled={importBusy || !importPreview || !policyReady}
              onClick={async () => {
                if (!policyReady || !importPreview) return;
                setImportBusy(true);
                try {
                  const parsed = JSON.parse(importJson) as Record<string, unknown>;
                  const res = parsePolicyResponse(await api.importPolicyBundle(parsed, false));
                  if (res.version < 1) throw new Error("The Control Plane returned an invalid imported policy version.");
                  applyPolicyResponse(res);
                  setImportOpen(false);
                  onToast(`Imported signed policy v${res.version}`);
                  await loadPolicyState();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Import apply failed");
                } finally {
                  setImportBusy(false);
                }
              }}
            >
              Apply Signed Bundle
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
