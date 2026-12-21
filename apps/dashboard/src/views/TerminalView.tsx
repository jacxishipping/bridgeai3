import { useEffect, useRef, useState } from "react";
import { Play, Plus, Square, Terminal } from "lucide-react";
import type { ApiClient } from "../api";
import type { DeviceRecord, TerminalSessionSummary } from "../types";
import { Button, Chip, StateBanner, StatusBadge, SurfaceCard } from "../components/ui";
import { SessionStatePanel, type SessionPhase } from "../components/SessionState";
import { EmptyState } from "../components/EmptyState";

const QUICK_SNIPPETS = [
  { label: "System Info", cmd: "uname -a || systeminfo | findstr /B /C:\"OS\"\n" },
  { label: "Top Processes", cmd: "ps aux --sort=-%cpu | head -n 12 || tasklist | head -n 15\n" },
  { label: "Disk Free", cmd: "df -h || wmic logicaldisk get size,freespace,caption\n" },
  { label: "Network Ports", cmd: "ss -tulpn || netstat -ano | findstr LISTENING\n" },
];

export function TerminalView({
  api,
  devices,
  onToast,
}: {
  api: ApiClient;
  devices: DeviceRecord[];
  onToast: (msg: string) => void;
}) {
  const [deviceId, setDeviceId] = useState(devices[0]?.id ?? "local");
  const [sessions, setSessions] = useState<TerminalSessionSummary[]>([]);
  const [sessionsLoadState, setSessionsLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [sessionsLoadError, setSessionsLoadError] = useState<string | null>(null);
  const [sessionsRefreshError, setSessionsRefreshError] = useState<string | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [outputLines, setOutputLines] = useState<string[]>([
    "AI Bridge Interactive PTY Terminal — select a node and open a session.",
  ]);
  const [cmdInput, setCmdInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<SessionPhase>("idle");
  const [failReason, setFailReason] = useState<string | undefined>(undefined);
  const [policyRule, setPolicyRule] = useState<string | undefined>(undefined);
  const [attempts, setAttempts] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const termEndRef = useRef<HTMLDivElement>(null);
  const selectedDeviceRef = useRef(deviceId);
  const loadedSessionsDeviceRef = useRef<string | null>(null);
  const sessionRequestRef = useRef(0);

  async function refreshSessions(targetDev: string) {
    if (targetDev !== selectedDeviceRef.current) return;
    const requestId = ++sessionRequestRef.current;
    const hasConfirmedSessions = loadedSessionsDeviceRef.current === targetDev;
    setSessionsLoading(true);
    if (!hasConfirmedSessions) {
      setSessions([]);
      setSessionsLoadState("loading");
      setSessionsLoadError(null);
      setSessionsRefreshError(null);
    }

    try {
      const list = await api.listTerminalSessions(targetDev);
      if (requestId !== sessionRequestRef.current || targetDev !== selectedDeviceRef.current) return;
      loadedSessionsDeviceRef.current = targetDev;
      setSessions(list);
      setSessionsLoadState("ready");
      setSessionsLoadError(null);
      setSessionsRefreshError(null);
      if (list.length > 0 && !activeSessionId) {
        setActiveSessionId(list[0].session_id);
        setPhase("live");
      }
    } catch (error) {
      if (requestId !== sessionRequestRef.current || targetDev !== selectedDeviceRef.current) return;
      const message = error instanceof Error ? error.message : "Unknown error while loading terminal sessions.";
      if (hasConfirmedSessions) {
        setSessionsRefreshError(message);
      } else {
        setSessionsLoadState("error");
        setSessionsLoadError(message);
      }
    } finally {
      if (requestId === sessionRequestRef.current && targetDev === selectedDeviceRef.current) {
        setSessionsLoading(false);
      }
    }
  }

  function selectDevice(nextDeviceId: string) {
    if (nextDeviceId === selectedDeviceRef.current) return;
    selectedDeviceRef.current = nextDeviceId;
    sessionRequestRef.current += 1;
    loadedSessionsDeviceRef.current = null;
    setDeviceId(nextDeviceId);
    setSessions([]);
    setActiveSessionId(null);
    setSessionsLoadState("loading");
    setSessionsLoadError(null);
    setSessionsRefreshError(null);
    setSessionsLoading(true);
    setPhase("idle");
    setFailReason(undefined);
    setPolicyRule(undefined);
    setAttempts(0);
  }

  /** Map an API failure to a named session state so the operator knows
   *  whether to retry, pick another device, or change policy. */
  function classifyError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    setFailReason(msg);
    if (/policy|tier|not allowed|forbidden|403/i.test(msg)) {
      setPhase("denied");
      setPolicyRule(/tier\s*([0-9])/i.exec(msg)?.[0]);
    } else if (/404|not found|unsupported|capability/i.test(msg)) {
      setPhase("unsupported");
    } else if (/reach|offline|timeout|unavailable|ECONN|network/i.test(msg)) {
      setPhase("unreachable");
    } else {
      setPhase("dropped");
    }
    onToast(msg);
  }

  useEffect(() => {
    void refreshSessions(deviceId);
    return () => {
      sessionRequestRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  useEffect(() => {
    termEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [outputLines]);

  useEffect(() => {
    if (!activeSessionId) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    let seq = 0;
    const url = api.resolveUrl(
      `/api/devices/${encodeURIComponent(deviceId)}/terminal/${encodeURIComponent(activeSessionId)}/stream?since_seq=${seq}`,
    );

    fetch(url, {
      headers: { ...api.authHeaders() },
      signal: ctrl.signal,
    })
      .then(async (resp) => {
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buffer = "";
        while (!ctrl.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += dec.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const f of frames) {
            const dataLine = f
              .split("\n")
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim();
            if (!dataLine) continue;
            try {
              const ev = JSON.parse(dataLine) as { seq?: number; data?: string; output?: string };
              if (typeof ev.seq === "number") seq = ev.seq;
              const chunk = ev.data ?? ev.output ?? "";
              if (chunk) {
                setOutputLines((prev) => [...prev.slice(-300), chunk]);
              }
            } catch {
              setOutputLines((prev) => [...prev.slice(-300), dataLine]);
            }
          }
        }
      })
      .catch(() => {
        // Closed / aborted
      });

    return () => ctrl.abort();
  }, [api, deviceId, activeSessionId]);

  async function handleStartSession() {
    setBusy(true);
    setFailReason(undefined);
    setPolicyRule(undefined);
    setPhase("connecting");
    setAttempts((a) => a + 1);
    try {
      const s = await api.createTerminalSession(deviceId, 120, 32);
      setOutputLines([`[session ${s.session_id} attached to ${deviceId}]`]);
      setActiveSessionId(s.session_id);
      setPhase("live");
      setAttempts(0);
      await refreshSessions(deviceId);
      onToast(`Terminal session ${s.session_id} started`);
    } catch (err) {
      classifyError(err);
    } finally {
      setBusy(false);
    }
  }

  async function handleSend(text: string) {
    if (!activeSessionId || !text) return;
    try {
      await api.sendTerminalInput(deviceId, activeSessionId, text);
      if (phase !== "live") setPhase("live");
    } catch (err) {
      classifyError(err);
      setActiveSessionId(null);
    }
  }

  async function handleCloseSession() {
    if (!activeSessionId) return;
    try {
      await api.closeTerminalSession(deviceId, activeSessionId);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Close failed");
    }
    setActiveSessionId(null);
    setPhase("idle");
    await refreshSessions(deviceId);
    onToast("Terminal session closed");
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
            Live Interactive Terminal
          </h1>
          <p className="page-sub">
            Policy-gated PTY / relayed shell sessions streamed via SSE into enrolled endpoints.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <StatusBadge
            status={activeSessionId ? "ok" : "muted"}
            label={activeSessionId ? `Attached (${activeSessionId.slice(0, 8)})` : "Detached"}
          />
          <Button variant="primary" disabled={busy} onClick={() => void handleStartSession()}>
            <Plus size={14} /> New PTY Session
          </Button>
          {activeSessionId && (
            <Button variant="danger" size="sm" onClick={() => void handleCloseSession()}>
              <Square size={12} /> Close
            </Button>
          )}
        </div>
      </div>

      <SurfaceCard
        style={{
          padding: 14,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <select
            className="field mono"
            style={{ width: 230 }}
            value={deviceId}
            onChange={(e) => selectDevice(e.target.value)}
          >
            <option value="local">local (Control Plane Host)</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.os || d.id})
              </option>
            ))}
          </select>

          {sessions.map((s) => (
            <Chip
              key={s.session_id}
              active={s.session_id === activeSessionId}
              onClick={() => setActiveSessionId(s.session_id)}
            >
              <Terminal size={12} /> {s.session_id.slice(0, 8)}
            </Chip>
          ))}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {QUICK_SNIPPETS.map((sn) => (
            <Chip
              key={sn.label}
              onClick={() => void handleSend(sn.cmd)}
              title={sn.cmd.trim()}
            >
              {sn.label}
            </Chip>
          ))}
        </div>
        {sessionsLoadState === "loading" && (
          <div role="status" style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
            <span>Loading sessions…</span>
            <div className="skel" style={{ height: 12, width: 96, borderRadius: 6 }} />
          </div>
        )}
        {sessionsLoadState === "ready" && sessionsLoading && (
          <div role="status" style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
            <span>Refreshing sessions…</span>
            <div className="skel" style={{ height: 12, width: 96, borderRadius: 6 }} />
          </div>
        )}
        {sessionsLoadState === "error" && (
          <div style={{ flexBasis: "100%" }}>
            <StateBanner
              kind="offline"
              title="Couldn't load terminal sessions"
              detail={sessionsLoadError ?? "The Control Plane did not return a usable session list."}
              action={<Button size="sm" disabled={sessionsLoading} onClick={() => void refreshSessions(deviceId)}>Retry</Button>}
            />
          </div>
        )}
        {sessionsRefreshError && sessionsLoadState === "ready" && (
          <div style={{ flexBasis: "100%" }}>
            <StateBanner
              kind="degraded"
              title="Couldn't refresh terminal sessions"
              detail={`Showing the last confirmed session list. ${sessionsRefreshError}`}
              action={<Button size="sm" disabled={sessionsLoading} onClick={() => void refreshSessions(deviceId)}>{sessionsLoading ? "Retrying…" : "Retry"}</Button>}
            />
          </div>
        )}
      </SurfaceCard>

      {!activeSessionId && sessionsLoadState !== "ready" ? null : devices.length === 0 && !activeSessionId ? (
        <EmptyState
          title="No devices enrolled"
          detail="A PTY session runs on an enrolled device. Install the agent on a machine you want a shell on, then pick it from the device list."
          action={
            <Button size="sm" variant="primary" onClick={() => onToast("Enroll a node from Fleet & Devices first")}>
              How to enroll
            </Button>
          }
        />
      ) : !activeSessionId || phase !== "live" ? (
        <SessionStatePanel
          phase={busy ? "connecting" : phase}
          reason={failReason}
          policyRule={policyRule}
          attempt={attempts > 0 ? attempts : undefined}
          maxAttempts={3}
          deviceName={devices.find((d) => d.id === deviceId)?.name ?? deviceId}
          onStart={() => void handleStartSession()}
          onRetry={() => {
            setPhase("idle");
            setFailReason(undefined);
          }}
          onReconnect={() => void handleStartSession()}
          onCancel={() => {
            abortRef.current?.abort();
            setBusy(false);
            setPhase("idle");
          }}
          onSelectDevice={() => onToast("Pick a device above — only enrolled nodes can host a PTY")}
        />
      ) : (
        <div
          className="terminal"
          style={{
            minHeight: 390,
            maxHeight: "62vh",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
          }}
        >
          <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", flex: 1 }}>
            {outputLines.join("")}
          </pre>
          <div ref={termEndRef} />
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!cmdInput.trim()) return;
          void handleSend(cmdInput + "\n");
          setCmdInput("");
        }}
        style={{ display: "flex", gap: 8 }}
      >
        <input
          type="text"
          className="field mono"
          placeholder={
            activeSessionId
              ? "Type a command and press Enter"
              : "Start a session first"
          }
          disabled={!activeSessionId}
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
        />
        <Button type="submit" variant="primary" disabled={!activeSessionId}>
          <Play size={13} /> Send
        </Button>
      </form>
    </div>
  );
}
