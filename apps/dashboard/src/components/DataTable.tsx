import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { CopyableText } from "./CopyButton";

export interface Column<T> {
  key: string;
  label: string;
  align?: "start" | "end";
  mono?: boolean;
  width?: number | string;
  /** Rendered cell content. */
  cell: (row: T) => React.ReactNode;
  /** Sort value; omit to make the column unsortable. */
  sortValue?: (row: T) => string | number | null | undefined;
  /** Adds copy-to-clipboard on the rendered text. */
  copyable?: (row: T) => string | null | undefined;
  /** Hide below this viewport width (px). */
  hideBelow?: number;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /** Controlled sort; omit for internal state. */
  defaultSort?: { key: string; dir: "asc" | "desc" };
  onRowClick?: (row: T) => void;
  selectedKey?: string | null;
  emptyState?: React.ReactNode;
  /** Rendered above the table: filters, export, actions. */
  toolbar?: React.ReactNode;
  /** compact | normal — density is a real operator preference. */
  density?: "compact" | "normal";
  caption?: string;
  /** Row highlight predicate (e.g. failed tasks). */
  rowTone?: (row: T) => "default" | "warn" | "err" | null;
}

type SortState = { key: string; dir: "asc" | "desc" } | null;

/**
 * A table with the verbs operators actually reach for: sort any column,
 * copy ids and hashes without a modal, and a density switch. Header cells
 * expose aria-sort so the state is not colour-only.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  defaultSort,
  onRowClick,
  selectedKey,
  emptyState,
  toolbar,
  density = "normal",
  caption,
  rowTone,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<SortState>(defaultSort ?? null);

  const sorted = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const val = col.sortValue;
    const dir = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va).localeCompare(String(vb), undefined, { numeric: true }) * dir;
    });
  }, [rows, sort, columns]);

  const toggleSort = (key: string) => {
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, dir: "asc" };
      return prev.dir === "asc" ? { key, dir: "desc" } : null;
    });
  };

  return (
    <div className={`data-table density-${density}`}>
      {toolbar && <div className="data-table-toolbar">{toolbar}</div>}
      {sorted.length === 0 && emptyState ? (
        <div className="data-table-empty">{emptyState}</div>
      ) : (
        <div className="table-wrap">
          <table className="saas-table">
            {caption && <caption className="sr-only">{caption}</caption>}
            <thead>
              <tr>
                {columns.map((c) => {
                  const sortable = Boolean(c.sortValue);
                  const isSorted = sort?.key === c.key;
                  const ariaSort = isSorted ? (sort!.dir === "asc" ? "ascending" : "descending") : "none";
                  return (
                    <th
                      key={c.key}
                      scope="col"
                      style={{
                        textAlign: c.align === "end" ? "right" : "left",
                        width: c.width,
                      }}
                      aria-sort={sortable ? ariaSort : undefined}
                      data-hide-below={c.hideBelow}
                    >
                      {sortable ? (
                        <button
                          type="button"
                          className="th-sort"
                          onClick={() => toggleSort(c.key)}
                        >
                          <span>{c.label}</span>
                          {isSorted ? (
                            sort!.dir === "asc" ? (
                              <ArrowUp size={12} aria-hidden="true" />
                            ) : (
                              <ArrowDown size={12} aria-hidden="true" />
                            )
                          ) : (
                            <ArrowUpDown size={12} aria-hidden="true" opacity={0.5} />
                          )}
                        </button>
                      ) : (
                        c.label
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sorted.map((row) => {
                const key = rowKey(row);
                const tone = rowTone?.(row) ?? "default";
                const cls = [
                  onRowClick ? "is-clickable" : "",
                  selectedKey === key ? "selected" : "",
                  tone !== "default" ? `tone-${tone}` : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <tr
                    key={key}
                    className={cls || undefined}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    tabIndex={onRowClick ? 0 : undefined}
                    onKeyDown={
                      onRowClick
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onRowClick(row);
                            }
                          }
                        : undefined
                    }
                  >
                    {columns.map((c) => (
                      <td
                        key={c.key}
                        style={{
                          textAlign: c.align === "end" ? "right" : "left",
                          width: c.width,
                        }}
                        data-hide-below={c.hideBelow}
                      >
                        <span
                          className={[
                            c.mono ? "mono tnum" : "",
                            c.align === "end" ? "td-end" : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                        >
                          {c.copyable ? (
                            <CopyableText value={String(c.copyable(row) ?? "")} className="td-copy">
                              {c.cell(row)}
                            </CopyableText>
                          ) : (
                            c.cell(row)
                          )}
                        </span>
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
