import React, { useEffect, useRef } from "react";
import { Button } from "./ui";

export type SessionPhase =
  | "idle"
  | "selecting"
  | "connecting"
  | "live"
  | "paused"
  | "dropped"
  | "denied"
  | "unreachable"
  | "unsupported";

export interface SessionStateSpec {
  phase: SessionPhase;
  /** Set by the caller; the copy never guesses. */
  reason?: string;
  /** What rule or setting blocked the action, when phase is denied. */
  policyRule?: string;
  /** Reconnect attempt count while phase is dropped/connecting. */
  attempt?: number;
  maxAttempts?: number;
  onStart?: () => void;
  onRetry?: () => void;
  onReconnect?: () => void;
  onCancel?: () => void;
  onSelectDevice?: () => void;
  /** For the armed takeover banner. */
  armed?: boolean;
  onDisarm?: () => void;
  deviceName?: string;
}

const COPY: Record<
  SessionPhase,
  { title: (s: SessionStateSpec) => string; detail: (s: SessionStateSpec) => string; tone: "idle" | "wait" | "err" }
> = {
  idle: {
    title: () => "Nothing running",
    detail: () => "Pick a device and start a session. Nothing is streamed until you do.",
    tone: "idle",
  },
  selecting: {
    title: () => "Choose a device",
    detail: () => "The session starts on the device you select. Enrolled and online devices only.",
    tone: "idle",
  },
  connecting: {
    title: (s) => (s.attempt ? `Connecting (attempt ${s.attempt})` : "Connecting"),
    detail: (s) =>
      s.deviceName
        ? `Opening a session to ${s.deviceName}. This can take a few seconds.`
        : "Opening a session. This can take a few seconds.",
    tone: "wait",
  },
  live: {
    title: () => "Live",
    detail: () => "Streaming. Close the session or press Escape when you are done.",
    tone: "idle",
  },
  paused: {
    title: () => "Paused",
    detail: () => "The stream is held. Input is not forwarded until you resume.",
    tone: "idle",
  },
  dropped: {
    title: (s) => (s.attempt ? `Dropped (retrying ${s.attempt})` : "Session dropped"),
    detail: (s) =>
      s.reason ??
      "The connection to the device closed. Reconnect, or check that the agent is still running on the device.",
    tone: "err",
  },
  denied: {
    title: (s) => (s.policyRule ? "Blocked by policy" : "Permission denied"),
    detail: (s) =>
      s.reason ??
      (s.policyRule
        ? `Policy rule \`${s.policyRule}\` is blocking this. Adjust it in Security & Policy, or use a device that is allowed.`
        : "Your role or the device policy does not allow this action. Nothing was sent to the device."),
    tone: "err",
  },
  unreachable: {
    title: () => "Device unreachable",
    detail: (s) =>
      s.reason ??
      "The control plane could not reach the device. It may be offline, behind a firewall, or still starting its agent.",
    tone: "err",
  },
  unsupported: {
    title: () => "Not supported on this device",
    detail: (s) =>
      s.reason ??
      "This device does not report the capability this session needs. Update the agent, or pick another device.",
    tone: "err",
  },
};

/**
 * The idle / connecting / dropped / denied states of a live session.
 * This is where operators stall, so every state names what happened and
 * offers exactly one obvious next action.
 */
export function SessionStatePanel(spec: SessionStateSpec) {
  const c = COPY[spec.phase];
  const title = c.title(spec);
  const detail = c.detail(spec);

  return (
    <div
      role={spec.phase === "denied" || spec.phase === "dropped" ? "alert" : "status"}
      className={`session-state session-${c.tone} session-${spec.phase}`}
    >
      <div className="session-state-head">
        <span className={`lamp ${c.tone === "err" ? "lamp-err" : c.tone === "wait" ? "lamp-warn" : ""}`} aria-hidden="true" />
        <span className="session-state-title">{title}</span>
        {typeof spec.attempt === "number" && spec.maxAttempts ? (
          <span className="mono session-state-attempt">
            {spec.attempt}/{spec.maxAttempts}
          </span>
        ) : null}
      </div>
      <p className="session-state-detail">{detail}</p>
      {spec.policyRule && (
        <p className="session-state-rule mono">Rule: {spec.policyRule}</p>
      )}
      <div className="session-state-actions">
        {spec.phase === "idle" && spec.onStart && (
          <Button variant="primary" size="sm" onClick={spec.onStart}>
            Start session
          </Button>
        )}
        {(spec.phase === "idle" || spec.phase === "selecting") && spec.onSelectDevice && (
          <Button size="sm" onClick={spec.onSelectDevice}>
            Choose device
          </Button>
        )}
        {spec.phase === "connecting" && spec.onCancel && (
          <Button size="sm" variant="ghost" onClick={spec.onCancel}>
            Cancel
          </Button>
        )}
        {(spec.phase === "dropped" || spec.phase === "unreachable") && spec.onReconnect && (
          <Button variant="primary" size="sm" onClick={spec.onReconnect}>
            Reconnect
          </Button>
        )}
        {(spec.phase === "denied" || spec.phase === "unsupported") && spec.onRetry && (
          <Button size="sm" onClick={spec.onRetry}>
            Try another device
          </Button>
        )}
        {spec.phase === "paused" && spec.onStart && (
          <Button variant="primary" size="sm" onClick={spec.onStart}>
            Resume
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * The armed-takeover banner. Disarming has to be reachable before the
 * operator realises they are driving someone's desktop, not after.
 */
export function ArmedBanner({
  armed,
  onArm,
  onDisarm,
  deviceName,
}: {
  armed: boolean;
  onArm: () => void;
  onDisarm: () => void;
  deviceName?: string;
}) {
  return armed ? (
    <div className="armed-banner is-armed" role="status">
      <div className="armed-banner-body">
        <span className="lamp lamp-warn" aria-hidden="true" />
        <div>
          <div className="armed-banner-title">
            Input armed on {deviceName ?? "this device"}
          </div>
          <div className="armed-banner-detail">
            Keyboard and mouse go to the remote desktop. Press <span className="kbd">Esc</span> to
            disarm and stop forwarding input.
          </div>
        </div>
      </div>
      <Button size="sm" onClick={onDisarm}>
        Disarm control
      </Button>
    </div>
  ) : (
    <div className="armed-banner" role="status">
      <div className="armed-banner-body">
        <span className="lamp" aria-hidden="true" />
        <div>
          <div className="armed-banner-title">View only</div>
          <div className="armed-banner-detail">
            You can watch the screen. Nothing you click or type is sent to the device.
          </div>
        </div>
      </div>
      <Button size="sm" variant="primary" onClick={onArm}>
        Arm control
      </Button>
    </div>
  );
}

/** Trap focus inside a dialog and restore it on close. */
export function useFocusTrap(
  active: boolean,
  onClose: () => void,
): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    const node = ref.current;
    const prev = document.activeElement as HTMLElement | null;

    const focusables = () =>
      node
        ? Array.from(
            node.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];

    // Move focus in. Prefer the first field, else the first control.
    const list = focusables();
    (list[0] ?? node)?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey && (activeEl === first || activeEl === node)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && activeEl === last) {
        e.preventDefault();
        first.focus();
      }
    };

    node?.addEventListener("keydown", onKey as EventListener);
    return () => {
      node?.removeEventListener("keydown", onKey as EventListener);
      prev?.focus?.();
    };
  }, [active, onClose]);

  return ref;
}
