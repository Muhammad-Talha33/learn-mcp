import { McpServer } from "@modelcontextprotocol/server";
import { registerAccountTools } from "./account-tools";
import { registerCompanyTools } from "./company-tools";
import { registerOrderTools } from "./order-tools";
import { registerPlaybookTools } from "./playbook-tools";
import { embedderFor } from "./embeddings";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { registerSkills } from "./skills";
import type { Tenant } from "./tenant";
import { tenantData } from "./tenant-router";
import { registerWidgetResources } from "./widgets";

// The factory passed to createMcpHandler. It runs once per request, so each
// request gets its own McpServer and nothing leaks from one caller to another.
// Keep it free of module-level state: anything that must outlive a request
// belongs in a store (D1 for auth, Neon for business data, KV for caches),
// never in memory.
//
// `tenant` is the verified caller (company, user, current role and tier),
// resolved once in index.ts from the access token and the database before this
// runs. Every tool reads the caller from it, never from a tool argument. The
// tenant router turns it into `data`, the only way tools reach the business
// database, already pointed at the shared database or the company's own.
export function createServer(env: Env, tenant: Tenant): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-10",
    version: "1.0.0",
  });

  const data = tenantData(env, tenant);
  registerAccountTools(server, env.AUTH_DB, tenant);
  registerCompanyTools(server, env, data, tenant);
  registerSalesTools(server, data, tenant);
  registerOrderTools(server, data, tenant);
  // Search by meaning (step 8). The embedder is the real bge-m3 model, or the
  // test embedder when EMBEDDER is "test" (src/embeddings.ts).
  registerSearchTools(server, data, tenant, embedderFor(env));
  // MCP Apps (step 9): the ui:// screens that list_orders, get_sales_summary
  // and open_order_form point at (src/widgets.ts).
  registerWidgetResources(server);
  // Skills over MCP (step 10): the shared monthly-sales-review skill for
  // everyone and the company-playbook skill for the caller's company only
  // (src/skills.ts), plus the playbook tools that also work without skills.
  registerPlaybookTools(server, data, tenant);
  registerSkills(server, data, tenant);
  return server;
}
