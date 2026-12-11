import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import { registerBillingTools } from "./billing-tools";
import { registerCompanyTools } from "./company-tools";
import { registerDashboardTools } from "./dashboard-tools";
import { confirmationCodec, confirmations } from "./confirm";
import { guardTools } from "./guard";
import { registerDraftTools } from "./draft-tools";
import { registerOrderTools } from "./order-tools";
import { registerPlaybookTools } from "./playbook-tools";
import { embedderFor } from "./embeddings";
import { announce } from "./events";
import { registerEvents, streamSettings } from "./events-extension";
import { registerEventTools } from "./event-tools";
import { registerImportTools } from "./import-tools";
import { createMeter } from "./metering";
import { registerReportTools } from "./report-tools";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { registerSkills } from "./skills";
import { registerTasks, taskWorkflow } from "./tasks";
import type { Tenant } from "./tenant";
import { tenantData } from "./tenant-router";
import { userStateFor } from "./user-state";
import { registerWidgetResources } from "./widgets";
import { writeLimit } from "./write-limit";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (D1 for auth, Neon for business data, KV for caches, and
// from step 11 the user's UserState Durable Object for their draft order and
// write count), never in memory. Work too big for one call goes on a queue
// (step 12) and is done by the same Worker's queue consumer, or, when it is one
// job of ordered steps with a wait, is a Workflow run (step 13).
//
// `tenant` is the verified caller (company, user, current role and tier),
// resolved once in index.ts from the access token and the database before this
// runs. Every tool reads the caller from it, never from a tool argument. The
// tenant router turns it into `data`, the only way tools reach the business
// database, already pointed at the shared database or the company's own.
export function createServer(env: Env, tenant: Tenant): McpServer {
  // Step 16: confirmations for destructive tools. The codec seals
  // requestState with CONFIRMATION_SECRET and binds it to this caller's
  // company, user and client (src/confirm.ts). Its verify runs in the SDK on
  // every retry that echoes a requestState, before any handler: a changed,
  // expired or someone else's state is refused there with -32602.
  const codec = confirmationCodec(env.CONFIRMATION_SECRET, tenant);
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "1.0.0",
    },
    { requestState: { verify: codec.verify } },
  );

  const data = tenantData(env, tenant);
  // Per-user state (step 11): a stub for the caller's own UserState object,
  // named org:<orgId>:user:<userId> from the verified tenant (src/user-state.ts).
  // Making the stub sends nothing; the object is reached on the first call.
  // Every write tool is wrapped in `limited`, which asks it to count the call
  // first (src/write-limit.ts).
  const userState = userStateFor(env, tenant);
  const limited = writeLimit(() => userState.checkWriteLimit(), tenant);
  // The one-time nonce of each confirmation is spent in the same object.
  const confirm = confirmations(codec, (nonce, expiresAt) => userState.spendConfirmation(nonce, expiresAt));
  // Step 16: every tool registered below goes through the guard: the write
  // scope for tools that change something, and the audit log (src/guard.ts).
  // Step 20: and the plan check, which counts each call's units in the
  // company's CompanyUsage object (org:<orgId>) before the tool runs
  // (src/metering.ts). Installed before any tool, so none can skip it.
  guardTools(server, tenant, data, createMeter(env, tenant, confirm));
  // Step 20: the plan and the upgrade (src/billing-tools.ts).
  registerBillingTools(server, env, tenant, limited);
  registerAccountTools(server, env.AUTH_DB, tenant);
  registerCompanyTools(server, env, data, tenant, limited, confirm);
  registerSalesTools(server, data, tenant);
  // Events (step 15): create_order and submit_draft record their events in
  // the order's own transaction, then call this to nudge the publisher.
  const announceEvents = () => announce(env, tenant);
  registerOrderTools(server, data, tenant, limited, announceEvents);
  // The draft order, built over several calls and kept in UserState (step 11).
  registerDraftTools(server, data, tenant, userState, limited, announceEvents, confirm);
  // Bulk order imports (step 12): bulk_import_orders puts the rows on the
  // ORDER_IMPORTS queue and answers at once; get_import_status reports back.
  registerImportTools(server, env.ORDER_IMPORTS, data, tenant, limited);
  // Sales reports (step 13): a run of the SALES_REPORTS Workflow, approved by
  // an admin before it is published. From step 14 generate_sales_report
  // starts it as an MCP task, and tasks/get, tasks/update and tasks/cancel
  // (src/tasks.ts) follow, confirm and cancel it; start_sales_report,
  // get_report_status and cancel_sales_report stay for clients without Tasks.
  const reportJobs = taskWorkflow(env.SALES_REPORTS);
  registerReportTools(server, env.SALES_REPORTS, reportJobs, data, tenant, limited, confirm);
  registerTasks(server, data, tenant, reportJobs);
  // Search by meaning (step 8). The embedder is the real bge-m3 model, or the
  // test embedder when EMBEDDER is "test" (src/embeddings.ts).
  registerSearchTools(server, data, tenant, embedderFor(env), limited, confirm);
  // MCP Apps (step 9): the ui:// screens that list_orders, get_sales_summary
  // and open_order_form point at (src/widgets.ts).
  registerWidgetResources(server);
  // Step 19: generative UI, the dashboard (approved parts) and the forecast (a fixed screen).
  registerDashboardTools(server, data, tenant);
  // Skills over MCP (step 10): the shared monthly-sales-review skill for
  // everyone and the company-playbook skill for the caller's company only
  // (src/skills.ts), plus the playbook tools that also work without skills.
  registerPlaybookTools(server, data, tenant, limited);
  registerSkills(server, data, tenant);
  // Events (step 15): the io.modelcontextprotocol/events extension
  // (events/list, poll, stream, subscribe, unsubscribe in
  // src/events-extension.ts), and list_recent_events for clients without it.
  registerEvents(server, { data, tenant, state: userState, authDb: env.AUTH_DB, stream: streamSettings(env) });
  registerEventTools(server, data, tenant);
  return server;
}
