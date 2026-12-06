import { useEffect, useRef, useState } from "react";

export type Freshness = "live" | "stale" | "dead";

export interface StalenessState {
  /** Last successful poll, epoch ms, or null if never. */
  lastOk: number | null;
  /** Wall clock, updated every second so the readout ticks. */
  now: number;
  /** Seconds since the last successful poll. */
  ageSec: number | null;
  freshness: Freshness;
  /** True when polling is suspended because the tab is hidden. */
  paused: boolean;
}

/**
 * Track how old the last successful poll is so the UI can stop claiming
 * "live" on numbers that stopped moving. A green lamp on stale data is
 * the failure mode this exists to prevent.
 *
 * Thresholds: < 2 poll intervals is live, up to 4 is stale, beyond is dead.
 */
export function useStaleness(
  lastOk: number | null,
  pollIntervalMs = 12000,
): StalenessState {
  const [now, setNow] = useState(() => Date.now());
  const [paused, setPaused] = useState(false);
  const lastOkRef = useRef(lastOk);
  lastOkRef.current = lastOk;

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onVis = () => setPaused(document.visibilityState === "hidden");
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const ageSec = lastOk == null ? null : Math.max(0, Math.round((now - lastOk) / 1000));
  const liveMs = pollIntervalMs * 2;
  const staleMs = pollIntervalMs * 4;
  const ageMs = lastOk == null ? Number.POSITIVE_INFINITY : now - lastOk;
  const freshness: Freshness =
    ageMs < liveMs ? "live" : ageMs < staleMs ? "stale" : "dead";

  return { lastOk, now, ageSec, freshness, paused };
}

/** True while the document is hidden. Polling should skip work when true. */
export function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  useEffect(() => {
    const onVis = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  return hidden;
}
