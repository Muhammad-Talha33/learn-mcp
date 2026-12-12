import type { ReactNode } from "react";
import { formatValue, isNumeric } from "./format";
import type { BaseProps, Column, Row } from "./types";

// DataTable: rows under column headings, numbers right-aligned in the
// library's formats. Optionally a row opens to show more (renderDetail), by
// click or by Enter or Space, for keyboard users too.

export interface DataTableProps extends BaseProps {
  columns: Column[];
  rows: Row[];
  /** What to say when there are no rows. */
  empty?: string;
  /** Which key names a row uniquely; defaults to the row's position. */
  rowKey?: string;
  /** The open row's key, and how to show it; makes rows clickable. */
  openKey?: string | null;
  onToggle?: (key: string) => void;
  renderDetail?: (row: Row) => ReactNode;
  /** A class for a row, such as "low" for a tinted low-stock row. */
  rowClass?: (row: Row) => string | undefined;
}

export function DataTable({ title, caption, columns, rows, empty = "Nothing to show.", rowKey, openKey, onToggle, renderDetail, rowClass }: DataTableProps) {
  const keyOf = (row: Row, i: number) => (rowKey ? String(row[rowKey]) : String(i));
  return (
    <div className="table-wrap">
      {title && <h2>{title}</h2>}
      {caption && <p className="sub">{caption}</p>}
      {rows.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} scope="col" className={isNumeric(c.format) ? "num" : undefined}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.flatMap((row, i) => {
                const key = keyOf(row, i);
                const clickable = Boolean(onToggle);
                const out = [
                  <tr
                    key={key}
                    className={[clickable ? "clickable" : "", rowClass?.(row) ?? ""].filter(Boolean).join(" ") || undefined}
                    tabIndex={clickable ? 0 : undefined}
                    aria-expanded={clickable ? openKey === key : undefined}
                    onClick={clickable ? () => onToggle?.(key) : undefined}
                    onKeyDown={
                      clickable
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onToggle?.(key);
                            }
                          }
                        : undefined
                    }
                  >
                    {columns.map((c) => (
                      <td key={c.key} className={isNumeric(c.format) ? "num" : undefined}>
                        {c.render ? c.render(row) : formatValue(row[c.key], c.format)}
                      </td>
                    ))}
                  </tr>,
                ];
                if (renderDetail && openKey === key) {
                  out.push(
                    <tr key={`${key}-detail`} className="detail">
                      <td colSpan={columns.length}>{renderDetail(row)}</td>
                    </tr>,
                  );
                }
                return out;
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Columns for whatever keys a row set has: for tables whose columns the server chose. */
export function columnsFor(rows: Row[], formats: Record<string, Column["format"]> = {}): Column[] {
  const keys = rows[0] ? Object.keys(rows[0]) : [];
  return keys.map((key) => ({ key, label: key.replace(/_/g, " "), format: formats[key] ?? (typeof rows[0]?.[key] === "number" ? "count" : "text") }));
}
