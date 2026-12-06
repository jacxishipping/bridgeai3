import { useEffect, useRef } from "react";

/**
 * `g`-then-key chords, the standard console navigation pattern.
 * A chord is armed on `g` and completes on the next key within `timeoutMs`.
 * Any other key (or a modifier on `g`) disarms it.
 *
 * The topbar advertises these shortcuts, so they have to be real.
 */
export function useGoChords(
  chords: Record<string, () => void>,
  options: { timeoutMs?: number; enabled?: boolean } = {},
): void {
  const { timeoutMs = 1200, enabled = true } = options;
  const armedRef = useRef(false);
  const chordsRef = useRef(chords);
  chordsRef.current = chords;

  useEffect(() => {
    if (!enabled) return;
    let timer: number | null = null;

    const disarm = () => {
      armedRef.current = false;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      // Never steal a chord from a field or a dialog.
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey
      ) {
        disarm();
        return;
      }

      if (e.key === "g") {
        armedRef.current = true;
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(disarm, timeoutMs);
        e.preventDefault();
        return;
      }

      if (!armedRef.current) return;
      disarm();
      const run = chordsRef.current[e.key.toLowerCase()];
      if (run) {
        e.preventDefault();
        run();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      disarm();
    };
  }, [enabled, timeoutMs]);
}

/** Escape handler that ignores presses while a field has the compose focus. */
export function useEscape(handler: () => void, enabled = true): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") ref.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
