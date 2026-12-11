import type { ReactNode } from "react";
import type { BaseProps } from "./types";

// Report: written findings in sections of short points, such as a monthly
// review's highlights and next steps. Its text may be the assistant's own
// words; the figures belong in the KPI cards, charts and tables beside it,
// which come from the database.

export interface ReportSection {
  heading: string;
  points: string[];
}

export function Report({ title, caption, sections, children }: BaseProps & { sections: ReportSection[]; children?: ReactNode }) {
  return (
    <div className="report">
      {title && <h2>{title}</h2>}
      {caption && <p className="sub">{caption}</p>}
      {children}
      {sections.map((s) => (
        <div key={s.heading} className="report-section">
          <h3>{s.heading}</h3>
          <ul>
            {s.points.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
