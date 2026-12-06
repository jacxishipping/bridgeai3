import type { StalenessState } from "../lib/useStaleness";
import { fmtAgo } from "../lib/format";

/**
 * The signature detail made explicit: a lamp plus how old the reading is.
 * A green lamp on a number that stopped moving is the bug this prevents.
 */
export function FreshnessReadout({
  state,
  label = "Updated",
  showPaused = true,
}: {
  state: StalenessState;
  label?: string;
  showPaused?: boolean;
}) {
  const lamp =
    state.freshness === "live"
      ? "lamp-ok"
      : state.freshness === "stale"
        ? "lamp-warn"
        : "lamp-err";

  const word =
    state.freshness === "live" ? "live" : state.freshness === "stale" ? "stale" : "lost";

  return (
    <span
      className="freshness mono"
      title={state.lastOk ? `Last update ${new Date(state.lastOk).toLocaleTimeString()}` : "Never updated"}
    >
      <span className={`lamp ${lamp}`} aria-hidden="true" />
      <span className="sr-only">Data is </span>
      {label} {fmtAgo(state.lastOk, state.now)}
      <span className={`freshness-word freshness-${state.freshness}`}> · {word}</span>
      {state.paused && showPaused && (
        <span className="freshness-paused"> · paused</span>
      )}
    </span>
  );
}

/** Inline freshness lamp for a single figure (latency, node count). */
export function LiveLamp({
  freshness,
  ariaLabel,
}: {
  freshness: StalenessState["freshness"];
  ariaLabel?: string;
}) {
  const lamp =
    freshness === "live" ? "lamp-ok" : freshness === "stale" ? "lamp-warn" : "lamp-err";
  return (
    <span
      className={`lamp ${lamp}`}
      title={ariaLabel ?? `Data freshness: ${freshness}`}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
    />
  );
}
