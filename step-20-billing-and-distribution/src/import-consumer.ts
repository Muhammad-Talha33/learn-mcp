import { auditBackground } from "./audit";
import { readPlan } from "./billing";
import { DatabaseUnavailableError } from "./db";
import { announce, recordThresholdIfReached } from "./events";
import {
  type ImportMessage,
  ImportMessageSchema,
  finishIfComplete,
  lockImport,
  recordOutcomes,
  stopImport,
  writeBatch,
} from "./imports";
import { PLANS } from "./plans";
import { type TenantEnvelope, checkEnvelope, logFields } from "./tenant";
import { TenantDatabaseMissing, tenantData } from "./tenant-router";

// The queue consumers (step 12). The same Worker that serves /mcp exports a
// queue() handler (src/index.ts), and Cloudflare calls it with batches from
// the import queues below (the step 15 events queues go to
// src/event-consumer.ts instead):
//
//   learn-mcp-step-20-order-imports       the import batches that
//                                         bulk_import_orders sent;
//   learn-mcp-step-20-order-imports-dlq   messages that failed every retry.
//
// Delivery is at least once, so everything here is safe to repeat: rows
// already recorded are skipped (src/imports.ts writeBatch), and outcomes are
// recorded with ON CONFLICT DO NOTHING.
//
// Each message is acknowledged or retried on its own, so one failing message
// never makes the good ones in its batch run again.

/** Who may import orders: only company admins (the same rule bulk_import_orders checks). */
const MAY_IMPORT = new Set(["admin"]);

/** How long to wait before the queue retries a message: 10 s, 20 s, 40 s ... at most 2 minutes. */
export function retryDelay(attempts: number): number {
  return Math.min(120, 10 * 2 ** Math.max(0, attempts - 1));
}

/** What happened to a message that is done with (acknowledged). Errors are thrown instead, and retried. */
type Outcome = string;

const today = () => new Date().toISOString().slice(0, 10);

function log(envelope: TenantEnvelope | null, fields: Record<string, unknown>) {
  const who = envelope ? { ...logFields(envelope), user: envelope.userId } : {};
  console.log(JSON.stringify({ ...who, ...fields }));
}

/**
 * One import batch from the main queue:
 *   1. read the message; one that doesn't fit is acknowledged and logged (a
 *      retry can't fix it);
 *   2. re-check, in D1, that the person who started the import is still a
 *      member of the company with a role that may import, right before
 *      writing. If not, the import is stopped as refused, with the reason,
 *      and nothing more of it is written;
 *   3. step 20: read the company's plan as it is now. A plan cancelled or
 *      changed since the import started counts from its next batch;
 *   4. in one write transaction, through the tenant router (the envelope's
 *      company, its own database, row-level security on): lock the import,
 *      check it belongs to this company and this person and is still running,
 *      and that the plan still allows an import this size (if not, it is
 *      stopped as refused, with the reason), then write the batch.
 * A database that doesn't answer makes the message retry later; after the
 * last retry the queue moves it to the dead-letter queue.
 */
export async function handleImportMessage(body: unknown, env: Env): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    log(null, { event: "import_message_invalid", issue: parsed.error.issues[0]?.path.join(".") ?? "body" });
    return "invalid";
  }
  const message: ImportMessage = parsed.data;
  const { envelope, importId } = message;

  const check = await checkEnvelope(envelope, env.AUTH_DB);
  const data = tenantData(env, check.route);

  if (!check.role || !MAY_IMPORT.has(check.role)) {
    const reason = check.role
      ? `Stopped: the person who started this import is no longer a company admin (their role is now "${check.role}"), so the remaining rows were not imported.`
      : "Stopped: the person who started this import is no longer a member of this company, so the remaining rows were not imported.";
    await data.run(
      async (query) => {
        await stopImport(query, envelope.orgId, importId, envelope.userId, "refused", reason);
        // Step 16: the refusal is audited, as the person whose right is gone.
        await auditBackground(query, envelope.orgId, `user:${envelope.userId}`, { action: "import.batch", outcome: "refused" }, envelope.requestId);
      },
      { write: true },
    );
    log(envelope, { event: "import_refused", importId, batch: message.batch, role: check.role ?? "none" });
    return "refused";
  }

  // Step 20: the plan, read now, not the one the import started under.
  const plan = await readPlan(env, envelope.orgId);
  const maxRows = PLANS[plan.plan].maxImportRows;

  const result = await data.run(
    async (query) => {
      const found = await lockImport(query, envelope.orgId, importId);
      // Not this company's import (or none at all), or someone else's: write nothing.
      if (!found || found.started_by !== envelope.userId) return "not_found" as const;
      if (found.status !== "in_progress") return found.status;
      if (found.total_rows > maxRows) {
        const reason =
          `Stopped: the company is now on the ${PLANS[plan.plan].name} plan${plan.status === "canceled" ? " (the paid subscription was cancelled)" : ""}, ` +
          `which allows imports of up to ${maxRows} rows, and this one has ${found.total_rows}. The remaining rows were not imported.`;
        await stopImport(query, envelope.orgId, importId, envelope.userId, "refused", reason);
        await auditBackground(query, envelope.orgId, `user:${envelope.userId}`, { action: "import.batch", outcome: "refused" }, envelope.requestId);
        return "plan_refused" as const;
      }
      const written = await writeBatch(query, envelope.orgId, importId, message.rows, today());
      // Step 16: audited in the same transaction, as the person (re-checked above).
      await auditBackground(query, envelope.orgId, `user:${envelope.userId}`, { action: "import.batch", outcome: "ok" }, envelope.requestId);
      // Step 15: imported orders count towards the monthly target too. Each
      // imported order doesn't get its own order.created event (an import of
      // 5,000 rows would flood subscribers; get_import_status reports it), but
      // if this batch pushed the month over the target, the event is recorded
      // in this same transaction.
      const threshold = await recordThresholdIfReached(query, envelope.orgId, today());
      return { ...written, threshold };
    },
    { write: true },
  );
  if (typeof result === "string") {
    log(envelope, { event: "import_batch_skipped", importId, batch: message.batch, why: result });
    return result;
  }
  if (result.threshold) await announce(env, envelope);
  log(envelope, { event: "import_batch_written", importId, batch: message.batch, ...result });
  return result.finished ? "finished" : "written";
}

/**
 * One message from the dead-letter queue: its batch failed every retry. Its
 * rows that have no outcome yet are recorded as failed, with a reason the
 * user can act on, so the import still finishes instead of waiting forever.
 * (A dead-letter queue with no consumer keeps its messages for a while, 24
 * hours on the Free plan, then deletes them.) Rows a partial attempt already
 * imported keep their outcome. This only writes the import's own records,
 * never an order, so it doesn't need the person's rights.
 */
export async function handleDeadLetter(body: unknown, env: Env): Promise<Outcome> {
  const parsed = ImportMessageSchema.safeParse(body);
  if (!parsed.success) {
    log(null, { event: "import_dead_letter_invalid" });
    return "invalid";
  }
  const { envelope, importId, rows, batch } = parsed.data;
  const { route } = await checkEnvelope(envelope, env.AUTH_DB);
  const result = await tenantData(env, route).run(
    async (query) => {
      const found = await lockImport(query, envelope.orgId, importId);
      if (!found || found.started_by !== envelope.userId) return "not_found";
      if (found.status !== "in_progress") return found.status;
      await recordOutcomes(
        query,
        envelope.orgId,
        importId,
        rows.map((row) => ({
          row: row.row,
          order_ref: row.order_ref,
          status: "failed" as const,
          reason_code: "server_retries_exhausted",
          reason: "the server couldn't save this row after several tries (a server problem, not a problem with the row); import it again later",
        })),
      );
      return (await finishIfComplete(query, envelope.orgId, importId)) ? "finished" : "recorded";
    },
    { write: true },
  );
  log(envelope, { event: "import_dead_letter", importId, batch, result });
  return result;
}

/** The queue() handler: sends each message to the right consumer and acks or retries it. */
export async function consumeQueue(batch: MessageBatch, env: Env): Promise<void> {
  const deadLetters = batch.queue.endsWith("-dlq");
  // One message at a time: each is one transaction, and batches of the same
  // import wait for each other's lock anyway.
  for (const message of batch.messages) {
    try {
      await (deadLetters ? handleDeadLetter(message.body, env) : handleImportMessage(message.body, env));
      message.ack();
    } catch (error) {
      // The database or D1 didn't answer, or the company's database binding
      // is missing. Nothing of this message was saved (its transaction
      // rolled back), so trying again later is safe.
      const org = ImportMessageSchema.safeParse(message.body).data?.envelope.orgId ?? null;
      console.error(
        JSON.stringify({
          org,
          event: deadLetters ? "import_dead_letter_retry" : "import_batch_retry",
          queue: batch.queue,
          attempts: message.attempts,
          error: error instanceof Error ? error.name : "unknown",
          unavailable: error instanceof DatabaseUnavailableError,
          missingDatabase: error instanceof TenantDatabaseMissing,
        }),
      );
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}
