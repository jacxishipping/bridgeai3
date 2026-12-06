import React, { useCallback, useMemo, useRef, useState } from "react";
import { fmtDate, fmtPct, fmtDateTime } from "../lib/format";

export interface SeriesDef {
  key: string;
  label: string;
  /** CSS color. Lead series uses --chart-1; others are neutral ramp steps. */
  color: string;
  /** Unit suffix for the tooltip readout. */
  unit?: string;
  format?: (v: number | null) => string;
}

export interface Sample {
  /** Epoch ms. The x-axis is real time — never an index. */
  t: number;
  values: Record<string, number | null>;
}

export interface TimeSeriesChartProps {
  samples: Sample[];
  series: SeriesDef[];
  height?: number;
  yMin?: number;
  yMax?: number;
  /** Shown above the plot and in the aria description. */
  title: string;
  /** Explains what the window is, so nobody mistakes it for history it isn't. */
  caption?: string;
  emptyLabel?: string;
  /** Formats an x tick. Day for daily trends, time for live buffers. */
  formatX?: (t: number) => string;
}

const PAD = { top: 12, right: 16, bottom: 26, left: 40 };

/**
 * An inspectable time series. A chart nobody can point at is decoration:
 * this has a crosshair, a tooltip, and a table view so every value is
 * reachable without vision or a hover device.
 */
export function TimeSeriesChart({
  samples,
  series,
  height = 260,
  yMin,
  yMax,
  title,
  caption,
  emptyLabel = "No samples in this window",
  formatX = fmtDate,
}: TimeSeriesChartProps) {
  const [mode, setMode] = useState<"plot" | "table">("plot");
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const valid = samples.filter((s) =>
    series.some((d) => typeof s.values[d.key] === "number" && Number.isFinite(s.values[d.key] as number)),
  );

  const [w, setW] = useState(520);
  const measure = useCallback((node: HTMLDivElement | null) => {
    wrapRef.current = node;
    if (!node) return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect;
      if (cr && cr.width > 0) setW(Math.max(240, cr.width));
    });
    ro.observe(node);
  }, []);

  const innerW = Math.max(80, w - PAD.left - PAD.right);
  const innerH = Math.max(60, height - PAD.top - PAD.bottom);

  const bounds = useMemo(() => {
    let lo = yMin ?? Number.POSITIVE_INFINITY;
    let hi = yMax ?? Number.NEGATIVE_INFINITY;
    for (const s of valid) {
      for (const d of series) {
        const v = s.values[d.key];
        if (typeof v === "number" && Number.isFinite(v)) {
          if (yMin === undefined) lo = Math.min(lo, v);
          if (yMax === undefined) hi = Math.max(hi, v);
        }
      }
    }
    if (!Number.isFinite(lo)) lo = 0;
    if (!Number.isFinite(hi)) hi = 100;
    if (hi - lo < 1e-6) {
      lo = Math.min(0, lo - 1);
      hi = hi + 1;
    }
    return { lo, hi };
  }, [valid, series, yMin, yMax]);

  const tMin = valid.length ? valid[0].t : 0;
  const tMax = valid.length ? valid[valid.length - 1].t : 1;
  const tSpan = Math.max(1, tMax - tMin);

  const xOf = (t: number) => PAD.left + ((t - tMin) / tSpan) * innerW;
  const yOf = (v: number) =>
    PAD.top + innerH - ((v - bounds.lo) / Math.max(1e-6, bounds.hi - bounds.lo)) * innerH;

  const paths = useMemo(() => {
    return series.map((d) => {
      const pts: string[] = [];
      for (const s of valid) {
        const v = s.values[d.key];
        if (typeof v === "number" && Number.isFinite(v)) {
          pts.push(`${xOf(s.t).toFixed(2)},${yOf(v).toFixed(2)}`);
        }
      }
      return { def: d, d: pts.length ? `M ${pts.join(" L ")}` : "" };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [valid, series, bounds, tMin, tSpan, innerW, innerH]);

  const yTicks = useMemo(() => {
    const n = 4;
    const out: number[] = [];
    for (let i = 0; i <= n; i += 1) {
      out.push(bounds.lo + ((bounds.hi - bounds.lo) * i) / n);
    }
    return out;
  }, [bounds]);

  const xTicks = useMemo(() => {
    if (valid.length === 0) return [] as number[];
    const n = Math.min(5, valid.length);
    const out: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const idx = Math.round((i * (valid.length - 1)) / Math.max(1, n - 1));
      out.push(valid[idx].t);
    }
    return Array.from(new Set(out));
  }, [valid]);

  const onMove = useCallback(
    (e: React.MouseEvent<SVGRectElement>) => {
      const svg = svgRef.current;
      if (!svg || valid.length === 0) return;
      const rect = svg.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * w;
      const t = tMin + ((x - PAD.left) / Math.max(1, innerW)) * tSpan;
      let best = 0;
      let bestD = Number.POSITIVE_INFINITY;
      valid.forEach((s, i) => {
        const d = Math.abs(s.t - t);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      setActiveIdx(best);
    },
    [valid, tMin, tSpan, innerW, w],
  );

  const fmtVal = (def: SeriesDef, v: number | null) => {
    if (def.format) return def.format(v);
    if (v == null || !Number.isFinite(v)) return "—";
    return def.unit === "%" ? fmtPct(v) : `${v.toFixed(1)}${def.unit ?? ""}`;
  };

  const active = activeIdx !== null ? valid[activeIdx] : null;

  const summary = useMemo(() => {
    const parts = series.map((d) => {
      const vals = valid.map((s) => s.values[d.key]).filter((v): v is number => typeof v === "number");
      if (vals.length === 0) return `${d.label}: no data`;
      const last = vals[vals.length - 1];
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      return `${d.label}: latest ${fmtVal(d, last)}, range ${fmtVal(d, min)} to ${fmtVal(d, max)}`;
    });
    return `${title}. ${parts.join(". ")}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, valid, title]);

  return (
    <div className="chart-frame" ref={measure}>
      <div className="chart-legend">
        {series.map((d) => (
          <span className="chart-legend-item" key={d.key}>
            <span className="chart-swatch" style={{ background: d.color }} />
            {d.label}
          </span>
        ))}
        <div style={{ marginInlineStart: "auto", display: "flex", gap: 8 }}>
          <button
            type="button"
            className={`chip ${mode === "plot" ? "active" : ""}`}
            aria-pressed={mode === "plot"}
            onClick={() => setMode("plot")}
          >
            Chart
          </button>
          <button
            type="button"
            className={`chip ${mode === "table" ? "active" : ""}`}
            aria-pressed={mode === "table"}
            onClick={() => setMode("table")}
          >
            Table
          </button>
        </div>
      </div>

      {caption && (
        <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
          {caption}
        </div>
      )}

      {valid.length === 0 ? (
        <div
          role="status"
          className="chart-empty"
          style={{ height: Math.min(height, 88) }}
        >
          {emptyLabel}
        </div>
      ) : mode === "table" ? (
        <div className="table-wrap" style={{ maxHeight: height + 40, overflowY: "auto" }}>
          <table className="saas-table">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                {series.map((d) => (
                  <th scope="col" key={d.key} style={{ textAlign: "right" }}>
                    {d.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {valid
                .slice()
                .reverse()
                .map((s) => (
                  <tr key={s.t}>
                    <td className="mono">{fmtDateTime(s.t)}</td>
                    {series.map((d) => (
                      <td className="mono tnum" key={d.key} style={{ textAlign: "right" }}>
                        {fmtVal(d, s.values[d.key])}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart-plot">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${w} ${height}`}
            width="100%"
            height={height}
            role="img"
            aria-label={summary}
            onMouseLeave={() => setActiveIdx(null)}
          >
            {yTicks.map((v) => (
              <g key={v}>
                <line
                  x1={PAD.left}
                  x2={PAD.left + innerW}
                  y1={yOf(v)}
                  y2={yOf(v)}
                  stroke="var(--chart-grid)"
                  strokeWidth={1}
                />
                <text
                  x={PAD.left - 8}
                  y={yOf(v) + 4}
                  textAnchor="end"
                  className="chart-axis-label"
                >
                  {yMin === 0 && yMax === 100 ? `${Math.round(v)}` : v.toFixed(0)}
                </text>
              </g>
            ))}

            {xTicks.map((t) => (
              <text
                key={t}
                x={xOf(t)}
                y={height - 8}
                textAnchor="middle"
                className="chart-axis-label"
              >
                {formatX(t)}
              </text>
            ))}

            {paths.map((p) =>
              p.d ? (
                <path
                  key={p.def.key}
                  d={p.d}
                  fill="none"
                  stroke={p.def.color}
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ) : null,
            )}

            {active && (
              <g>
                <line
                  x1={xOf(active.t)}
                  x2={xOf(active.t)}
                  y1={PAD.top}
                  y2={PAD.top + innerH}
                  stroke="var(--border-hover)"
                  strokeWidth={1}
                />
                {series.map((d) => {
                  const v = active.values[d.key];
                  if (typeof v !== "number" || !Number.isFinite(v)) return null;
                  return (
                    <circle
                      key={d.key}
                      cx={xOf(active.t)}
                      cy={yOf(v)}
                      r={3.5}
                      fill="var(--bg-card)"
                      stroke={d.color}
                      strokeWidth={2}
                    />
                  );
                })}
              </g>
            )}

            {/* Full-bleed hit target so the crosshair is easy to find. */}
            <rect
              x={PAD.left}
              y={PAD.top}
              width={innerW}
              height={innerH}
              fill="transparent"
              onMouseMove={onMove}
            />
          </svg>

          {active && (
            <div
              className="chart-tooltip"
              style={{
                left: `${Math.min(Math.max(xOf(active.t), 80), w - 80) / w * 100}%`,
              }}
            >
              <div className="mono chart-tooltip-time">{fmtDateTime(active.t)}</div>
              {series.map((d) => (
                <div className="chart-tooltip-row" key={d.key}>
                  <span className="chart-swatch" style={{ background: d.color }} />
                  <span className="chart-tooltip-label">{d.label}</span>
                  <span className="mono tnum chart-tooltip-value">
                    {fmtVal(d, active.values[d.key])}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
