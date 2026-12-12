// Badge: a small pill for a status, such as a purchase order's state or a
// product that is low. The kind picks the colour (styles.css, .badge.<kind>);
// the text is always written out too, so colour is never the only signal.

export type BadgeKind = "draft" | "pending_approval" | "approved" | "sent" | "received" | "overdue" | "rejected" | "cancelled" | "low";

export function Badge({ kind, children }: { kind: BadgeKind; children: string }) {
  return <span className={`badge ${kind}`}>{children}</span>;
}
