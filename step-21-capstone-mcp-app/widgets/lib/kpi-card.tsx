import { formatValue } from "./format";
import { Icon, type IconName } from "./icons";
import type { BaseProps, ValueFormat } from "./types";

// KpiCard: one headline figure, with an optional change against a comparison
// (the previous period, or the forecast). KpiRow lays several out side by side
// and wraps on narrow screens.

export interface KpiCardProps extends BaseProps {
  /** What the figure is, such as "Revenue". */
  label: string;
  value: number | null;
  format: ValueFormat;
  /** The change against the comparison, in percent. Null when there is none. */
  change?: number | null;
  /** What the change compares with, such as "vs previous period". */
  changeLabel?: string;
  /** A small icon beside the label. */
  icon?: IconName;
  /** "attention" draws the card in orange: something here needs action. */
  tone?: "attention";
}

export function KpiCard({ label, value, format, change, changeLabel, caption, icon, tone }: KpiCardProps) {
  const direction = change === null || change === undefined ? null : change > 0 ? "up" : change < 0 ? "down" : "flat";
  return (
    <div className={tone === "attention" ? "kpi attention" : "kpi"}>
      <div className="kpi-head">
        {icon && (
          <span className="kpi-icon">
            <Icon name={icon} />
          </span>
        )}
        <span className="kpi-label">{label}</span>
      </div>
      <div className="kpi-value">{formatValue(value, format)}</div>
      {direction && (
        <div className={`delta ${direction}`}>
          {direction === "up" ? "▲" : direction === "down" ? "▼" : "■"} {formatValue(change, "percent")}
          {changeLabel && <span className="muted"> {changeLabel}</span>}
        </div>
      )}
      {caption && <div className="sub">{caption}</div>}
    </div>
  );
}

export function KpiRow({ title, caption, cards }: BaseProps & { cards: KpiCardProps[] }) {
  return (
    <div className="kpi-row-wrap">
      {title && <h2>{title}</h2>}
      {caption && <p className="sub">{caption}</p>}
      <div className="kpis">
        {cards.map((card) => (
          <KpiCard key={card.label} {...card} />
        ))}
      </div>
    </div>
  );
}
