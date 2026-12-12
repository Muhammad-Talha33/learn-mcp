# Tenancy decision record: Stockroom Inventory (step 21)

Stockroom Inventory's customers are companies (tenants): small distributors and retailers such as Chenab Traders and Potohar Electric. This record says how the server keeps one company's stock, suppliers and purchase orders away from every other company, why, and how the tests prove it. It carries over the decisions of steps 6, 7 and 11, cut down to what this product uses.

## 1. The decision

- **One shared database, with forced row-level security, for every company.** Every business table (`suppliers`, `products`, `stock_levels`, `stock_movements`, `purchase_orders`, `purchase_order_lines`, `purchase_order_history`, `company_settings`, `audit_log`) has `org_id` in its primary key or as a required column, row-level security is enabled **and forced**, and each policy has `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)` (`db/migrations/0002_inventory.sql`).
- The company is set **per transaction** with `set_config('app.tenant_id', $1, true)` in one helper, `forTenant()` in `src/db.ts`, through the `stockroom_app` connector role, which has no `BYPASSRLS` and no right to update or delete the audit log.
- Every foreign key includes `org_id` (for example `(org_id, supplier_id)`), so a row can't point at another company's supplier or product even if a bug passed the wrong id.
- **No enterprise tier in this product.** The sales assistant (steps 7 to 20) routed large companies to a dedicated database. Stockroom Inventory's first clients are small, so it has one tier; `src/tenant-router.ts` keeps the single entry point (`tenantData()`), so a dedicated database can be added there later without changing a tool. It is listed under Known limits in `NOTES.md`.
- **Staging and production are separate Neon projects** (`learn-mcp-step-21` and `learn-mcp-step-21-production`), each with its own Hyperdrive config and its own `stockroom_app` password. They share one D1 sign-in database (`learn-mcp-step-21-auth`, the free plan's D1 limit), so a person has one account, but a company's inventory exists only in the environment where it was created.

## 2. Where the tenant comes from

1. The user picks the company **once, when they connect** (the step 7 picker). The company goes into the signed access token as `org_id`.
2. On **every** `/mcp` request, `resolveTenant()` (`src/tenant.ts`) reads `sub` and `org_id` from the verified token and reads the membership and role (`admin`, `manager` or `staff`) from D1. No membership: `403`. The role is never cached between requests, so a removal or demotion takes effect on the next call.
3. The resulting `Tenant { orgId, userId, role, clientId, requestId }` is passed to the server factory. **No tool takes a company or user id as input** (rule 7 in `ARCHITECTURE.md`, checked by the script and by `test/security/` on every real schema), and every schema that confirms is strict, so an extra `org_id` argument is refused.

## 3. Every place the server touches company data

| Place | How it gets the tenant |
| --- | --- |
| Product, stock and supplier tools (`list_products`, `get_product`, `create_product`, `update_product`, `archive_product`, `record_stock_movement`, `list_stock_movements`, `list_suppliers`, `get_supplier`, `create_supplier`, `update_supplier`) | `TenantData.run()`: `app.tenant_id` set per transaction, plus their own `org_id = $1` filter. An id or SKU from another company finds nothing and answers with the same words as one that doesn't exist (`NotFound` in `src/db.ts`). |
| Purchase order tools (`create_purchase_order`, `list_purchase_orders`, `get_purchase_order`, `get_purchase_order_status`, `approve_purchase_order`, `reject_purchase_order`, `mark_purchase_order_sent`, `confirm_delivery`, `cancel_purchase_order`) | The same. Pricing reads the company's own products and supplier; the approval threshold is the company's own row in `company_settings`. A `po_ref` is unique per company, and a retry with a reference another person in the company used is refused. |
| The four screens (`show_stock_table`, `open_reorder_form`, `show_purchase_order`, `show_inventory_dashboard`) | The same data functions as the text tools. A screen gets the viewer's role (to show or hide manager buttons) and never an id; every button calls a tool, which checks the role again. The widget HTML holds no data, so it is the same page for every caller. |
| PO draft (`add_to_po_draft`, `view_po_draft`, `clear_po_draft`, `submit_po_draft`) and the write limit | The caller's own `UserState` Durable Object, reached only through `userStateFor()`, named `org:<orgId>:user:<userId>` from the verified token. One person in two companies has two drafts; two people never share one. Lines are checked against Neon (in the caller's company) before they go into the draft. |
| The approval Workflow (`PurchaseOrderApproval`) | Started by the tool with `envelopeFor(tenant)` = `{ orgId, userId, requestId }` and the `po_ref`; the params schema is strict. The run has no token: it reads and writes only through `tenantData(env, { orgId: envelope.orgId })`, re-reads the order before each step, and does only service work (expire, remind, mark overdue) as `service:po-workflow`. Every action for a person is a tool call, where the role is read on that request. |
| `get_company_settings`, `update_company_settings` | Neon `company_settings` under RLS; cached in KV under `org:<orgId>:settings` (built only by `tenantKey()`), deleted on update. Admin only for the update. |
| `whoami`, `list_company_members`, `list_my_companies`, `invite_member`, `remove_member`, `change_member_role` | D1 through Better Auth, always for `tenant.orgId`; the member tools are admin only. |
| `list_audit_log` | Neon `audit_log` under RLS; admin only. Rows hold ids, tool, outcome and duration, never arguments or emails. |
| Logs | `logFields(tenant)` puts `org` and `requestId` first in every line; no rows, SQL or arguments are logged. |

## 4. Known limits

- **One connector password per Neon project.** Staging and production each have their own `stockroom_app` password, set by `scripts/connector-role.ts`.
- **The company is fixed per connection.** To work in another company, the user removes and re-adds the connector.
- **KV is eventually consistent.** After `update_company_settings`, another location may serve the cached settings for up to a minute. The approval threshold used to place an order is read from Neon inside the order's transaction, never from the cache.
- **Emails aren't verified** (no email sender), as in step 7: an invitation is accepted by an email match plus the unguessable link.

## 5. How the tests prove it

`test/tenancy/cross-tenant.test.ts` plants a small inventory in two companies, Zebra and Yak (`plantCompany()` in `test/mcp.ts`), each named with its marker in every table, then:

- tries each of Yak's ids (supplier id, SKU, PO reference) through **every tool that takes one**, as Zebra's admin: each is refused with "not found", nothing of Yak appears in the answer, and a fingerprint of all of Yak's rows is unchanged afterwards;
- checks that another company's id gets **word for word** the same answer as an id that doesn't exist;
- does the same the other way round and as a manager;
- calls every read tool and screen for both companies and searches the whole answer for the other company's marker and id;
- shows that a connector-role transaction set to Zebra counts zero of Yak's rows in every table, even with a direct `WHERE org_id = <Yak>`, and that inserting a row for Yak while set to Zebra fails with `42501`.

`test/user-state/` proves the Durable Object naming (one object per person per company), `test/inventory/purchase-orders.test.ts` proves one person's draft is invisible to a colleague, and `test/security/` proves confirmations can't be replayed by another user or in another company.
