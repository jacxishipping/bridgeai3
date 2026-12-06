import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/** Copy a value to the clipboard with inline feedback. IDs, SHAs and token
 *  prefixes are unusable in an operator workflow without this. */
export function CopyButton({
  value,
  label = "Copy",
  size = "sm",
  className = "",
}: {
  value: string;
  label?: string;
  size?: "sm" | "icon";
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );

  const onCopy = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        // Clipboard can be blocked; fall back to a selection so the user can Ctrl+C.
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
        } catch {
          /* nothing else to try */
        }
        document.body.removeChild(ta);
      }
      setCopied(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1400);
    },
    [value],
  );

  if (size === "icon") {
    return (
      <button
        type="button"
        className={`btn btn-icon btn-ghost ${className}`.trim()}
        onClick={onCopy}
        aria-label={`${label} ${value}`}
        title={copied ? "Copied" : label}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`btn btn-sm ${className}`.trim()}
      onClick={onCopy}
      title={copied ? "Copied" : `${label} ${value}`}
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

/** Text that is copyable on click/keyboard without looking like a control. */
export function CopyableText({
  value,
  children,
  className = "",
}: {
  value: string;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`copyable ${className}`.trim()}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(value).catch(() => {});
      }}
      title={`Copy ${value}`}
    >
      {children ?? value}
    </button>
  );
}
