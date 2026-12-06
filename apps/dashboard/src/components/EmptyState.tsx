import React from "react";
import { CopyButton } from "./CopyButton";

/**
 * Empty states are where people stall. Each one says what is missing, why it
 * matters, and the one action that fills it — with the exact command when the
 * fix is a command.
 */
export function EmptyState({
  title,
  detail,
  action,
  command,
  status = "empty",
}: {
  title: string;
  detail: string;
  action?: React.ReactNode;
  /** A shell or PowerShell line to enroll / configure. Shown with a copy button. */
  command?: { label: string; text: string; os: "linux" | "windows" | "macos" };
  status?: "empty" | "offline" | "denied" | "degraded";
}) {
  return (
    <div role="status" className={`empty-state empty-${status}`}>
      <div className="empty-state-body">
        <h3 className="empty-state-title">{title}</h3>
        <p className="empty-state-detail">{detail}</p>
        {command && <EnrollCommand {...command} />}
      </div>
      {action && <div className="empty-state-action">{action}</div>}
    </div>
  );
}

export function EnrollCommand({
  label,
  text,
  os,
}: {
  label: string;
  text: string;
  os: "linux" | "windows" | "macos";
}) {
  return (
    <div className="enroll-command">
      <div className="enroll-command-head">
        <span className="enroll-command-label">{label}</span>
        <CopyButton value={text} label="Copy" />
      </div>
      <pre className="terminal enroll-command-body">{text}</pre>
      <p className="enroll-command-foot">
        {os === "windows"
          ? "Run in an elevated PowerShell. The agent registers with the control plane and starts reporting within a minute."
          : "Run with sudo. The agent registers with the control plane and starts reporting within a minute."}
      </p>
    </div>
  );
}

/**
 * First-run path for a brand new deployment: enroll one node, then what.
 * The goal is to turn "nothing is here" into "here is the next thing to do".
 */
export function FirstRun({
  step,
  total,
  title,
  detail,
  command,
  action,
  done,
}: {
  step: number;
  total: number;
  title: string;
  detail: string;
  command?: { label: string; text: string; os: "linux" | "windows" | "macos" };
  action?: React.ReactNode;
  done?: boolean;
}) {
  return (
    <div className={`first-run ${done ? "is-done" : ""}`}>
      <div className="first-run-meta">
        <span className="mono">
          Step {step} of {total}
        </span>
        <span className={`lamp ${done ? "lamp-ok" : ""}`} aria-hidden="true" />
        <span>{done ? "Done" : "Waiting"}</span>
      </div>
      <h3 className="empty-state-title">{title}</h3>
      <p className="empty-state-detail">{detail}</p>
      {command && !done && <EnrollCommand {...command} />}
      {action && !done && <div className="empty-state-action">{action}</div>}
    </div>
  );
}
