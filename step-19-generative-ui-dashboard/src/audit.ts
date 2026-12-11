import type { Query } from "./db";
import { type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";

// The audit log (step 16): who called which tool, when, through which client,
// and with what result. Never the arguments, the answer, an email or a token.
//
//   - Every tool call gets one structured log line (event "audit"), reads too,
//     so Workers Logs can answer "what did this user do this morning?".
//   - Every call of a tool that can change something also gets a row in the
//     company's own audit_log table (migration 0016), which stockroom_app may
//     insert into but never update or delete, under the same row-level
//     security as every business table. Admins read it with list_audit_log.
//
// Writing the row must never break the tool: the change has already happened
// by then, so a failed audit write is logged (as audit_write_failed) and the
// tool's answer still goes back. That is a deliberate trade-off, recorded in
// SECURITY.md: the log line is the second record.

export type Outcome = "ok" | "error" | "refused" | "needs_confirmation";

export interface AuditEntry {
  action: string;
  outcome: Outcome;
}

/** The _meta key a tool result uses to say it was a refusal (forbidden, rate limited, not confirmed). */
export const OUTCOME_META = "stockroom/outcome";

export async function insertAudit(
  query: Query,
  tenant: Pick<Tenant, "orgId" | "userId" | "clientId" | "requestId">,
  entry: AuditEntry,
): Promise<void> {
  await query(
    `INSERT INTO audit_log (org_id, actor_type, actor_id, client_id, action, outcome, request_id)
     VALUES ($1, 'user', $2, $3, $4, $5, $6)`,
    [tenant.orgId, tenant.userId, tenant.clientId, entry.action, entry.outcome, tenant.requestId],
  );
}

/**
 * Records a consequential action background work took (a queue consumer's
 * import batch, a Workflow's publish, the events publisher), inside the same
 * transaction as the action, so the row exists exactly when the action does.
 * actor is "user:<id>" when the work acts for a person whose membership and
 * role were just re-checked, or "service:<name>" when no person is behind it
 * (the cron sweeper and the events publisher run under their own service
 * identity, which may only publish events, never change business data).
 */
export async function auditBackground(
  query: Query,
  org: string,
  actor: `user:${string}` | `service:${string}`,
  entry: AuditEntry,
  requestId: string | null,
): Promise<void> {
  const [type, ...rest] = actor.split(":");
  await query(
    `INSERT INTO audit_log (org_id, actor_type, actor_id, client_id, action, outcome, request_id)
     VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
    [org, type, rest.join(":"), entry.action, entry.outcome, requestId],
  );
}

/**
 * What the guard knows about one call (step 17 adds the timing and the kind
 * of error, so this one line is also the tool-call log: no second logger).
 */
export interface CallEntry extends AuditEntry {
  write: boolean;
  /** Wall time of the handler, in milliseconds. */
  durationMs?: number;
  /** A label such as "rejected" or "DatabaseUnavailableError"; never a message. */
  errorType?: string;
}

/** The fields of the one structured log line for a tool call. Ids and labels only. */
export function auditFields(tenant: Pick<Tenant, "orgId" | "userId" | "clientId" | "requestId" | "role">, entry: CallEntry): Record<string, unknown> {
  return {
    ...logFields(tenant),
    event: "audit",
    user: tenant.userId,
    role: tenant.role,
    client: tenant.clientId,
    tool: entry.action,
    outcome: entry.outcome,
    write: entry.write,
    duration_ms: entry.durationMs ?? null,
    error_type: entry.errorType ?? null,
  };
}

/** The same line as text, as Workers Logs receives it. */
export function auditLogLine(tenant: Pick<Tenant, "orgId" | "userId" | "clientId" | "requestId" | "role">, entry: CallEntry): string {
  return JSON.stringify(auditFields(tenant, entry));
}

/** Records one tool call. Never throws. */
export async function audit(
  data: TenantData | null,
  tenant: Pick<Tenant, "orgId" | "userId" | "clientId" | "requestId" | "role">,
  entry: CallEntry,
): Promise<void> {
  // The log line: ids only. The user id, not their email.
  console.log(JSON.stringify(auditFields(tenant, entry)));
  if (!entry.write || !data) return;
  try {
    await data.run((query) => insertAudit(query, tenant, { action: entry.action, outcome: entry.outcome }), { write: true });
  } catch (error) {
    console.error(JSON.stringify({ ...logFields(tenant), event: "audit_write_failed", tool: entry.action, error: error instanceof Error ? error.name : "unknown" }));
  }
}

export interface AuditRow {
  at: string;
  actor: string;
  client: string | null;
  action: string;
  outcome: Outcome;
}

export async function readAudit(query: Query, org: string, limit: number, offset: number): Promise<AuditRow[]> {
  return query<{ at: string; actor: string; client: string | null; action: string; outcome: Outcome }>(
    `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at,
            actor_type || ':' || actor_id AS actor, client_id AS client, action, outcome
     FROM audit_log WHERE org_id = $1 ORDER BY at DESC, id DESC LIMIT $2 OFFSET $3`,
    [org, limit, offset],
  );
}
