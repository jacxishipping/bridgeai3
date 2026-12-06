import React, { useState } from "react";
import type { PolicyState } from "../types";
import { Button } from "./ui";

export interface PolicyFieldDef {
  key: keyof PolicyState;
  label: string;
  help: string;
  kind: "toggle" | "tier" | "number" | "tags" | "text";
}

export const POLICY_FIELDS: PolicyFieldDef[] = [
  {
    key: "allow_tier3",
    label: "Allow tier 3 tools",
    help: "System-level actions: shell, desktop control and package install. Off by default in production — the individual toggles below still apply.",
    kind: "toggle",
  },
  {
    key: "allow_writes",
    label: "Allow writes",
    help: "File create, modify and rename on enrolled devices.",
    kind: "toggle",
  },
  {
    key: "allow_shell",
    label: "Allow shell",
    help: "Remote command execution via the live terminal and task tools.",
    kind: "toggle",
  },
  {
    key: "allow_file_deletion",
    label: "Allow file deletion",
    help: "Delete operations. Separate from writes so it can be revoked alone.",
    kind: "toggle",
  },
  {
    key: "allow_package_install",
    label: "Allow package install",
    help: "System package managers on the device (apt, winget, brew). Requires tier 3 to also be on.",
    kind: "toggle",
  },
  {
    key: "desktop_enabled",
    label: "Enable live desktop",
    help: "Screen streaming and input injection on the desktop client.",
    kind: "toggle",
  },
  {
    key: "max_tier_unattended",
    label: "Max tier unattended",
    help: "Highest tool tier that runs without a human approval. Tier 3 and 4 always queue for review regardless of this.",
    kind: "tier",
  },
  {
    key: "allowed_apps",
    label: "Allowed apps",
    help: "If set, only these executables may be launched. Empty means any.",
    kind: "tags",
  },
  {
    key: "allowed_services",
    label: "Allowed services",
    help: "Service names the agent may start or stop. Empty blocks every service — add a name to allow one.",
    kind: "tags",
  },
  {
    key: "note",
    label: "Change note",
    help: "Recorded with the policy version so the history is readable.",
    kind: "text",
  },
];

/**
 * Edit policy as named controls instead of a JSON blob. Every field states
 * what it does and what breaks if it is wrong, so an operator at 3am is not
 * guessing at schema.
 */
export function PolicyForm({
  value,
  onChange,
  onSave,
  saving = false,
  dirty = false,
  onReset,
  submitLabel = "Save policy",
  extra,
  actions,
}: {
  value: PolicyState;
  onChange: (next: PolicyState) => void;
  onSave: () => void;
  saving?: boolean;
  dirty?: boolean;
  onReset?: () => void;
  submitLabel?: string;
  extra?: React.ReactNode;
  /** Replaces the default action row. Use when the caller has its own
   *  workflow — e.g. a review-before-publish gate. */
  actions?: React.ReactNode;
}) {
  const [tagDraft, setTagDraft] = useState<Record<string, string>>({});

  const setField = (key: keyof PolicyState, v: unknown) =>
    onChange({ ...value, [key]: v } as PolicyState);

  const tagsOf = (key: keyof PolicyState): string[] =>
    Array.isArray(value[key]) ? (value[key] as string[]) : [];

  return (
    <div className="policy-form">
      <div className="policy-fields">
        {POLICY_FIELDS.map((f) => {
          const raw = value[f.key];
          return (
            <div className="policy-row" key={String(f.key)}>
              <div className="policy-row-label">
                {f.kind === "toggle" ? (
                  <label className="policy-toggle-label">
                    <input
                      type="checkbox"
                      className="policy-check"
                      checked={raw === true}
                      onChange={(e) => setField(f.key, e.target.checked)}
                    />
                    <span>{f.label}</span>
                  </label>
                ) : (
                  <label className="policy-text-label" htmlFor={`policy-${String(f.key)}`}>
                    {f.label}
                  </label>
                )}
                <p className="policy-help">{f.help}</p>
              </div>
              <div className="policy-row-control">
                {f.kind === "tier" ? (
                  <select
                    id={`policy-${String(f.key)}`}
                    className="field mono"
                    style={{ width: 150 }}
                    value={typeof raw === "number" ? raw : 2}
                    onChange={(e) => setField(f.key, Number(e.target.value))}
                  >
                    <option value={1}>Tier 1 (read)</option>
                    <option value={2}>Tier 2 (write)</option>
                    <option value={3}>Tier 3 (system)</option>
                    <option value={4}>Tier 4 (admin)</option>
                  </select>
                ) : f.kind === "number" ? (
                  <input
                    id={`policy-${String(f.key)}`}
                    type="number"
                    className="field mono"
                    min={0}
                    max={99}
                    step={1}
                    style={{ width: 96 }}
                    value={typeof raw === "number" ? raw : 0}
                    onChange={(e) => setField(f.key, Number(e.target.value))}
                  />
                ) : f.kind === "text" ? (
                  <input
                    id={`policy-${String(f.key)}`}
                    type="text"
                    className="field"
                    value={typeof raw === "string" ? raw : ""}
                    placeholder="Why this change"
                    onChange={(e) => setField(f.key, e.target.value)}
                  />
                ) : f.kind === "tags" ? (
                  <div className="policy-tags">
                    {tagsOf(f.key).map((tag) => (
                      <span className="tag-pill mono" key={tag}>
                        {tag}
                        <button
                          type="button"
                          aria-label={`Remove ${tag}`}
                          className="tag-remove"
                          onClick={() =>
                            setField(f.key, tagsOf(f.key).filter((x) => x !== tag))
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    <input
                      className="field mono"
                      style={{ width: 160, height: 28, padding: "0 8px", fontSize: 12 }}
                      placeholder="Add"
                      aria-label={`Add ${f.label} entry`}
                      value={tagDraft[String(f.key)] ?? ""}
                      onChange={(e) =>
                        setTagDraft((d) => ({ ...d, [String(f.key)]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        e.preventDefault();
                        const val = (tagDraft[String(f.key)] ?? "").trim();
                        if (!val) return;
                        const cur = tagsOf(f.key);
                        if (!cur.includes(val)) setField(f.key, [...cur, val]);
                        setTagDraft((d) => ({ ...d, [String(f.key)]: "" }));
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
        {extra}
      </div>

      <div className="policy-actions">
        {actions ?? (
          <>
            <Button variant="primary" onClick={onSave} disabled={saving || !dirty}>
              {saving ? "Saving" : submitLabel}
            </Button>
            {onReset && (
              <Button variant="ghost" onClick={onReset} disabled={!dirty}>
                Discard
              </Button>
            )}
          </>
        )}
        <span className="policy-dirty mono" aria-live="polite">
          {dirty ? "Unsaved changes" : "No changes"}
        </span>
      </div>
    </div>
  );
}

/** Read-only policy summary for places that must not edit. */
export function PolicySummary({ policy }: { policy: PolicyState }) {
  const rows = POLICY_FIELDS.filter((f) => f.kind === "toggle").map((f) => ({
    label: f.label,
    on: policy[f.key] === true,
  }));
  return (
    <dl className="policy-summary">
      {rows.map((r) => (
        <div key={r.label} className="policy-summary-row">
          <dt>{r.label}</dt>
          <dd>
            <span className={`lamp ${r.on ? "lamp-ok" : ""}`} aria-hidden="true" />
            {r.on ? "Allowed" : "Blocked"}
          </dd>
        </div>
      ))}
    </dl>
  );
}
