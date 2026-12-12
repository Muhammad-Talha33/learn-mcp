import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import { registerCompanyTools } from "./company-tools";
import { confirmationCodec, confirmations } from "./confirm";
import { guardTools } from "./guard";
import { registerInventoryTools } from "./inventory-tools";
import { registerPoDraftTools } from "./po-draft-tools";
import { registerPoTools } from "./po-tools";
import { registerScreenTools } from "./screen-tools";
import { registerSupplierTools } from "./supplier-tools";
import type { Tenant } from "./tenant";
import { tenantData } from "./tenant-router";
import { userStateFor } from "./user-state";
import { registerWidgetResources } from "./widgets";
import { writeLimit } from "./write-limit";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (D1 for auth, Neon for inventory, KV for the settings
// cache, the user's UserState Durable Object for their purchase order draft,
// write count and spent confirmations), never in memory. A purchase order's
// timers (the 7-day approval expiry, the delivery reminders) are a run of the
// PurchaseOrderApproval Workflow.
//
// `tenant` is the verified caller (company, user and current role), resolved
// once in index.ts from the access token and the database before this runs.
// Every tool reads the caller from it, never from a tool argument. `data` is
// the only way tools reach Neon: each call is one transaction with the
// company set for row-level security (src/db.ts).
export function createServer(env: Env, tenant: Tenant): McpServer {
  // Confirmations (step 16): the codec seals requestState with
  // CONFIRMATION_SECRET and binds it to this caller's company, user and
  // client (src/confirm.ts). Its verify runs in the SDK on every retry that
  // echoes a requestState, before any handler: a changed, expired or someone
  // else's state is refused there with -32602.
  const codec = confirmationCodec(env.CONFIRMATION_SECRET, tenant);
  const server = new McpServer(
    {
      name: "learn-mcp-step-21",
      version: "1.0.0",
    },
    { requestState: { verify: codec.verify } },
  );

  const data = tenantData(env, tenant);
  // The caller's own UserState object, named org:<orgId>:user:<userId> from
  // the verified tenant (src/user-state.ts). Every write tool is wrapped in
  // `limited`, which asks it to count the call first (src/write-limit.ts).
  const userState = userStateFor(env, tenant);
  const limited = writeLimit(() => userState.checkWriteLimit(), tenant);
  // The one-time nonce of each confirmation is spent in the same object.
  const confirm = confirmations(codec, (nonce, expiresAt) => userState.spendConfirmation(nonce, expiresAt));
  // Every tool registered below goes through the guard: the write scope for
  // tools that change something, the data-only note on tools that return
  // text people wrote, the audit log and a trace span (src/guard.ts).
  // Installed before any tool, so none can skip it.
  guardTools(server, tenant, data);

  registerAccountTools(server, env.AUTH_DB, tenant);
  registerCompanyTools(server, env, data, tenant, limited, confirm);
  // Stockroom Inventory: products and stock, suppliers, purchase orders.
  registerInventoryTools(server, data, tenant, limited, confirm);
  registerSupplierTools(server, data, tenant, limited);
  const poDeps = { data, tenant, confirm, env };
  registerPoTools(server, poDeps, limited);
  // Extra 1, per-user state: the purchase order draft in UserState.
  registerPoDraftTools(server, poDeps, userState, limited);
  // The four screens (MCP Apps) and the ui:// resources they use.
  registerScreenTools(server, data, tenant);
  registerWidgetResources(server);
  return server;
}
