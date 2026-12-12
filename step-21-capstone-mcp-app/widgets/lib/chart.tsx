import { formatValue } from "./format";
import type { BaseProps, ChartSeries, ValueFormat } from "./types";

// Chart: bars (one series, ranked or by month) or lines (one or more series
// over months, a dashed one for an estimate), drawn as plain SVG with no chart
// library, so every widget stays small. The same figures follow as a table
// for screen readers and for anyone who wants the exact numbers.

export interface ChartProps extends BaseProps {
  kind: "bar" | "line";
  series: ChartSeries[];
  format: ValueFormat;
}

const WIDTH = 560;

function Bars({ series, format, label }: { series: ChartSeries; format: ValueFormat; label: string }) {
  const rows = series.points.map((p) => ({ label: p.label, value: p.value ?? 0, attention: Boolean(p.attention) }));
  const max = Math.max(1, ...rows.map((r) => r.value));
  const rowHeight = 26;
  const labelWidth = 150;
  const barSpace = WIDTH - labelWidth - 110;
  return (
    <svg viewBox={`0 0 ${WIDTH} ${rows.length * rowHeight + 4}`} width="100%" role="img" aria-label={label}>
      {rows.map((r, i) => {
        const y = i * rowHeight + 2;
        const w = Math.max(2, (r.value / max) * barSpace);
        const text = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
        return (
          <g key={`${r.label}-${i}`}>
            <text x={labelWidth - 8} y={y + 16} textAnchor="end" fontSize="12" fill="currentColor">
              {text}
            </text>
            <rect x={labelWidth} y={y + 4} width={w} height={rowHeight - 8} rx="3" fill={r.attention ? "var(--sr-orange)" : "var(--sr-navy)"} />
            <text x={labelWidth + w + 6} y={y + 16} fontSize="12" fill="currentColor" opacity="0.75">
              {formatValue(r.value, format)}
            </text>
          </g>
        );
      })}
      <line x1={labelWidth} x2={labelWidth} y1={0} y2={rows.length * rowHeight + 4} stroke="var(--sr-border)" />
    </svg>
  );
}

const COLOURS = ["var(--sr-accent)", "var(--sr-second)", "var(--sr-success)"];

function Lines({ series, format, label }: { series: ChartSeries[]; format: ValueFormat; label: string }) {
  // Every series shares the x axis: the labels in order of first appearance.
  const labels = [...new Set(series.flatMap((s) => s.points.map((p) => p.label)))];
  const values = series.flatMap((s) => s.points.map((p) => p.value ?? 0));
  const max = Math.max(1, ...values);
  const height = 200;
  const left = 8;
  const bottom = 22;
  const plotW = WIDTH - left * 2;
  const plotH = height - bottom - 16;
  const x = (i: number) => left + (labels.length <= 1 ? plotW / 2 : (i / (labels.length - 1)) * plotW);
  const y = (v: number) => 16 + plotH - (v / max) * plotH;
  const step = Math.max(1, Math.ceil(labels.length / 8));
  return (
    <svg viewBox={`0 0 ${WIDTH} ${height}`} width="100%" role="img" aria-label={label}>
      <line x1={left} x2={WIDTH - left} y1={16 + plotH} y2={16 + plotH} stroke="var(--sr-border)" />
      <text x={left} y={12} fontSize="11" fill="currentColor" opacity="0.7">
        {formatValue(max, format)}
      </text>
      {labels.map((l, i) =>
        i % step === 0 || i === labels.length - 1 ? (
          <text key={l} x={x(i)} y={height - 6} fontSize="11" textAnchor="middle" fill="currentColor" opacity="0.75">
            {l}
          </text>
        ) : null,
      )}
      {series.map((s, si) => {
        const pts = s.points
          .map((p) => ({ i: labels.indexOf(p.label), v: p.value }))
          .filter((p): p is { i: number; v: number } => p.v !== null);
        const colour = COLOURS[si % COLOURS.length];
        return (
          <g key={s.name}>
            <polyline
              points={pts.map((p) => `${x(p.i)},${y(p.v)}`).join(" ")}
              fill="none"
              stroke={colour}
              strokeWidth="2"
              strokeDasharray={s.dashed ? "6 4" : undefined}
            />
            {pts.map((p) => (
              <circle key={p.i} cx={x(p.i)} cy={y(p.v)} r="3" fill={colour} />
            ))}
          </g>
        );
      })}
    </svg>
  );
}

export function Chart({ title, caption, kind, series, format }: ChartProps) {
  const label = title ?? series.map((s) => s.name).join(" and ");
  const labels = [...new Set(series.flatMap((s) => s.points.map((p) => p.label)))];
  const empty = series.every((s) => s.points.every((p) => p.value === null));
  return (
    <div className="chart-wrap">
      {title && <h2>{title}</h2>}
      {caption && <p className="sub">{caption}</p>}
      {empty ? (
        <p className="muted">No figures for this period.</p>
      ) : (
        <>
          {kind === "bar" && series[0] ? <Bars series={series[0]} format={format} label={label} /> : <Lines series={series} format={format} label={label} />}
          {series.length > 1 && (
            <p className="legend">
              {series.map((s, i) => (
                <span key={s.name}>
                  <span className="swatch" style={{ background: COLOURS[i % COLOURS.length] }} aria-hidden="true" /> {s.name}
                  {s.dashed && " (estimate)"}
                </span>
              ))}
            </p>
          )}
          <details>
            <summary className="muted">Figures as a table</summary>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col"> </th>
                    {series.map((s) => (
                      <th key={s.name} scope="col" className="num">
                        {s.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {labels.map((l) => (
                    <tr key={l}>
                      <td>{l}</td>
                      {series.map((s) => (
                        <td key={s.name} className="num">
                          {formatValue(s.points.find((p) => p.label === l)?.value ?? null, format)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
