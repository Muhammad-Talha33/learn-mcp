import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { readAudit } from "./audit";
import { createAuth } from "./auth";
import { type Confirm, confirmationInputs, withConfirmation } from "./confirm";
import { Settings, readSettings, updateSettings } from "./settings";
import { ROLES, type Role, type Tenant, logFields } from "./tenant";
import type { TenantData } from "./tenant-router";
import { READ_ONLY, forbidden, recoverable, toolError } from "./tool-helpers";
import type { WriteLimit } from "./write-limit";

// The company tools added in step 7:
//   - list_my_companies: the companies the user belongs to. It never switches
//     company: a token speaks for one company for its whole life, so the user
//     reconnects and picks another on the company page.
//   - get_company_settings, and update_company_settings for admins: stored in
//     Neon under row-level security, cached in KV under org:<orgId>:settings.
//   - invite_member, change_member_role and remove_member, for admins.
//
// Better Auth's organization endpoints expect a signed-in browser session, not
// the connector's OAuth token, so these tools write through Better Auth's own
// database adapter instead, always for tenant.orgId, and check the caller's
// admin role themselves (it was read from the database on this request). The
// invitee accepts on a signed-in page of this server (/invitation).

/** Invitations last two days, Better Auth's default. */
const INVITATION_SECONDS = 48 * 60 * 60;

type Member = { id: string; userId: string; organizationId: string; role: string };
type User = { id: string; email: string; name: string };
type Invitation = { id: string; email: string; role: string; status: string; expiresAt: Date | string };

export function registerCompanyTools(server: McpServer, env: Env, data: TenantData, tenant: Tenant, limited: WriteLimit, confirm: Confirm): void {
  const auth = () => createAuth(env);

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every Stockroom company the signed-in user belongs to, with their role in each, and which one this connection is working in. " +
        "Use it for the user's other companies; for this connection's own user and role, use whoami. " +
        "This connection works in exactly one company, chosen when it was connected; no tool can switch it. To work in another company, the user disconnects and reconnects this connector (in Claude or ChatGPT's connector settings) and picks that company on the company page. Changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            role: z.enum(ROLES),
            current: z.boolean().describe("True for the company this connection works in."),
          }),
        ),
      }),
      annotations: { title: "List my companies", ...READ_ONLY },
    },
    async (): Promise<CallToolResult> => {
      try {
        // Only the caller's own memberships: the user comes from the token.
        const { results } = await env.AUTH_DB.prepare(
          `SELECT o."id" AS orgId, o."name" AS name, m."role" AS role
           FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
           WHERE m."userId" = ?1
           ORDER BY m."createdAt", o."id"`,
        )
          .bind(tenant.userId)
          .all<{ orgId: string; name: string; role: string }>();
        const companies = results.map((c) => ({
          orgId: c.orgId,
          name: c.name,
          role: asRole(c.role),
          current: c.orgId === tenant.orgId,
        }));
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ": this connection" : ""}`);
        const text = [
          `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:`,
          ...lines,
          companies.length > 1
            ? "To work in another one, disconnect and reconnect this connector and pick it on the company page."
            : "This is your only company.",
        ].join("\n");
        return { content: [{ type: "text", text }], structuredContent: { companies } };
      } catch (error) {
        console.error(JSON.stringify({ ...logFields(tenant), tool: "list_my_companies", error: error instanceof Error ? error.name : "unknown" }));
        return toolError("Your companies couldn't be read just now. This is a server problem; try once more.");
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description:
        "Show the signed-in company's settings: the currency (always PKR) and the approval threshold, the purchase order value at or above which an order waits for a manager's approval (below it, orders are approved at once). " +
        "Use it when the user asks why an order needs approval, what the limit is, or what their settings are. Anyone in the company can read them; only the admin can change them (update_company_settings). Changes nothing.",
      inputSchema: z.object({}),
      outputSchema: Settings.extend({ cached: z.boolean().describe("True if this came from the cache, not the database.") }),
      annotations: { title: "Show company settings", ...READ_ONLY },
    },
    recoverable(tenant, "get_company_settings", async () => {
      const { settings, cached } = await readSettings(env.CACHE, data, tenant);
      return {
        content: [{ type: "text", text: describeSettings(settings) }],
        structuredContent: { ...settings, cached },
      };
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Change the signed-in company's approval threshold: the purchase order value in PKR at or above which an order waits for a manager's approval. Orders already created keep the decision made when they were created. " +
        "Only the company admin can use this; for anyone else it returns a 'Forbidden (403)' error and changes nothing. Confirm the new value with the user before calling. It affects everyone in the company.",
      inputSchema: z.object({
        approval_threshold: z
          .number()
          .int()
          .min(0)
          .max(1_000_000_000)
          .describe("The new approval threshold in whole PKR, such as 50000. 0 makes every order wait for approval."),
      }),
      outputSchema: Settings,
      annotations: {
        title: "Change company settings",
        readOnlyHint: false,
        // It replaces values, but nothing is lost that an admin can't set back.
        destructiveHint: false,
        // The same call twice leaves the same settings.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited("update_company_settings", recoverable(tenant, "update_company_settings", async (change) => {
      if (tenant.role !== "admin") return forbidden("update_company_settings", tenant.role, "change the settings");
      const settings = await updateSettings(env.CACHE, data, tenant, change);
      return {
        content: [{ type: "text", text: `Saved. ${describeSettings(settings)}` }],
        structuredContent: settings,
      };
    })),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Invite a person, by email, to join the signed-in company as staff (views stock, records movements, drafts and submits purchase orders), a manager (also approves orders and edits suppliers, products and reorder rules) or an admin (also manages members and settings). Returns an invitation link that lasts 48 hours. This server sends no email: give the link to the user to pass on. " +
        "The invitee opens the link, signs in (or creates an account) with that same email, and accepts. Inviting the same email again returns the same pending invitation. " +
        "Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The invitee's email address."),
        role: z.enum(ROLES).default("staff").describe("Their role once they join: staff, manager or admin. Defaults to staff."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(ROLES),
        invitation_url: z.string().describe("The link the invitee opens to accept."),
        expires_at: z.string().describe("ISO 8601, UTC."),
        reused: z.boolean().describe("True if a pending invitation already existed and is returned again."),
      }),
      annotations: {
        title: "Invite someone to the company",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited("invite_member", recoverable(tenant, "invite_member", async ({ email, role }) => {
      if (tenant.role !== "admin") return forbidden("invite_member", tenant.role, "invite people");
      const address = email.toLowerCase();
      const { adapter, internalAdapter } = await auth().$context;

      const existing = await internalAdapter.findUserByEmail(address);
      if (existing) {
        const member = await adapter.findOne<Member>({
          model: "member",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "userId", value: existing.user.id },
          ],
        });
        if (member) return toolError(`${address} is already in this company, as ${member.role}. Nothing to do.`);
      }

      const now = new Date();
      const pending = (
        await adapter.findMany<Invitation>({
          model: "invitation",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "email", value: address },
            { field: "status", value: "pending" },
          ],
        })
      ).find((i) => new Date(i.expiresAt) > now);

      const invitation =
        pending ??
        (await adapter.create<Invitation & { organizationId: string; inviterId: string; createdAt: Date }, Invitation>({
          model: "invitation",
          data: {
            organizationId: tenant.orgId,
            email: address,
            role,
            status: "pending",
            expiresAt: new Date(now.getTime() + INVITATION_SECONDS * 1000),
            createdAt: now,
            inviterId: tenant.userId,
          },
        }));

      const url = `${env.BETTER_AUTH_URL}/invitation?id=${encodeURIComponent(invitation.id)}`;
      const expires = new Date(invitation.expiresAt).toISOString();
      const invitedAs = asRole(invitation.role);
      return {
        content: [
          {
            type: "text",
            text: `${pending ? "A pending invitation already existed" : "Invitation created"} for ${address} as ${invitedAs}, valid until ${expires}. Give them this link; they sign in with ${address} and accept: ${url}`,
          },
        ],
        structuredContent: { email: address, role: invitedAs, invitation_url: url, expires_at: expires, reused: Boolean(pending) },
      };
    })),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Remove a person, by email, from the signed-in company. They lose access to the company's data on their very next request, even with a connection that is still open. Their account and their other companies are not touched. " +
        "You can't remove yourself or the company's last admin. Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error. " +
        "It can't be undone except by inviting them again, so the server asks the user to confirm by typing the person's email (a form, or for clients without forms a confirmation token to send back with what the user typed).",
      inputSchema: z.strictObject({
        email: z.email().max(254).describe("The email of the person to remove, as list_company_members shows it."),
        ...confirmationInputs,
      }),
      outputSchema: withConfirmation(z.object({ email: z.string(), removed: z.literal(true) })),
      annotations: {
        title: "Remove someone from the company",
        readOnlyHint: false,
        destructiveHint: true,
        // Removing someone who is already gone changes nothing more.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited("remove_member", recoverable(tenant, "remove_member", async ({ email, confirmation_token, confirm_text }, ctx) => {
      if (tenant.role !== "admin") return forbidden("remove_member", tenant.role, "remove people");
      const address = email.toLowerCase();
      const { adapter, internalAdapter } = await auth().$context;

      // The same answer for "no such account" and "not in this company", so
      // the tool can't be used to find out who has an account elsewhere.
      const notHere = toolError(`${address} isn't a member of this company. Check the address with list_company_members.`);
      const found = await internalAdapter.findUserByEmail(address);
      if (!found) return notHere;
      const user: User = found.user;
      const memberships = await adapter.findMany<Member>({
        model: "member",
        where: [
          { field: "organizationId", value: tenant.orgId },
          { field: "userId", value: user.id },
        ],
      });
      if (!memberships.length) return notHere;

      if (user.id === tenant.userId) {
        return toolError("You can't remove yourself. Ask another admin of this company to do it.");
      }
      if (memberships.some((m) => m.role === "admin")) {
        const admins = await adapter.count({
          model: "member",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "role", value: "admin" },
          ],
        });
        if (admins <= 1) return toolError(`${address} is this company's last admin, so they can't be removed. Make someone else an admin first.`);
      }

      // Step 16: everything checks out, so ask before acting. The arguments
      // are sealed as the model sent them, so a retry must send the same ones.
      const gate = await confirm(
        ctx,
        {
          tool: "remove_member",
          args: { email },
          word: address,
          summary: `${address} will be removed from this company and lose access to its data on their next request.`,
        },
        { confirmation_token, confirm_text },
      );
      if (!gate.proceed) return gate.result;

      await adapter.deleteMany({
        model: "member",
        where: [
          { field: "organizationId", value: tenant.orgId },
          { field: "userId", value: user.id },
        ],
      });
      console.log(JSON.stringify({ ...logFields(tenant), event: "member_removed", by: tenant.userId, removed: user.id }));
      return {
        content: [{ type: "text", text: `Removed ${address} from this company. Their next request is refused.` }],
        structuredContent: { email: address, removed: true as const },
      };
    })),
  );

  server.registerTool(
    "change_member_role",
    {
      title: "Change someone's role",
      description:
        "Change the role of a person in the signed-in company, by email: staff, manager or admin. Use it when the user says someone should become a manager, or should no longer approve orders. " +
        "The change takes effect on that person's next request, including approvals and sends their background orders wait for. You can't change your own role, or demote the company's last admin. " +
        "Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error and changes nothing.",
      inputSchema: z.object({
        email: z.email().max(254).describe("The email of the person, as list_company_members shows it."),
        role: z.enum(ROLES).describe("Their new role: staff, manager or admin."),
      }),
      outputSchema: z.object({ email: z.string(), role: z.enum(ROLES), previous_role: z.enum(ROLES) }),
      annotations: {
        title: "Change someone's role",
        readOnlyHint: false,
        // It can be set back at once, so it isn't destructive.
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    limited("change_member_role", recoverable(tenant, "change_member_role", async ({ email, role }) => {
      if (tenant.role !== "admin") return forbidden("change_member_role", tenant.role, "change roles");
      const address = email.toLowerCase();
      const { adapter, internalAdapter } = await auth().$context;
      const notHere = toolError(`${address} isn't a member of this company. Check the address with list_company_members.`);
      const found = await internalAdapter.findUserByEmail(address);
      if (!found) return notHere;
      const member = await adapter.findOne<Member>({
        model: "member",
        where: [
          { field: "organizationId", value: tenant.orgId },
          { field: "userId", value: found.user.id },
        ],
      });
      if (!member) return notHere;
      if (found.user.id === tenant.userId) return toolError("You can't change your own role. Ask another admin of this company to do it.");
      const previous = asRole(member.role);
      if (previous === "admin" && role !== "admin") {
        const admins = await adapter.count({
          model: "member",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "role", value: "admin" },
          ],
        });
        if (admins <= 1) return toolError(`${address} is this company's last admin. Make someone else an admin first.`);
      }
      if (previous !== role) {
        await adapter.update({ model: "member", where: [{ field: "id", value: member.id }], update: { role } });
        console.log(JSON.stringify({ ...logFields(tenant), event: "member_role_changed", by: tenant.userId, member: found.user.id, from: previous, to: role }));
      }
      return {
        content: [{ type: "text", text: previous === role ? `${address} is already ${role}. Nothing changed.` : `${address} is now ${role} (was ${previous}). It applies from their next request.` }],
        structuredContent: { email: address, role, previous_role: previous },
      };
    })),
  );

  // Step 16: the company's audit log, for admins. Read-only, newest first.
  server.registerTool(
    "list_audit_log",
    {
      title: "Show the company's audit log",
      description:
        "Show who changed what in the signed-in company, newest first: each call of a tool that changes something, with the time (UTC), the user id or service that made it, the client it came through, the tool, and the result (ok, error, refused or needs_confirmation). " +
        "Use it for 'who changed what', not for business news (new orders, targets reached), which list_recent_events shows. " +
        "It never shows arguments, emails or other personal data. Only company admins can use this; for anyone else it returns a 'Forbidden (403)' error. Changes nothing.",
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(100).default(20).describe("How many entries to return, from 1 to 100. Defaults to 20."),
        offset: z.number().int().min(0).max(100_000).default(0).describe("How many entries to skip, for the next page: pass nextOffset from the previous result."),
      }),
      outputSchema: z.object({
        entries: z.array(
          z.object({
            at: z.string(),
            actor: z.string().describe("user:<id> or service:<name>."),
            client: z.string().nullable(),
            action: z.string(),
            outcome: z.enum(["ok", "error", "refused", "needs_confirmation"]),
          }),
        ),
        nextOffset: z.number().int().nullable(),
      }),
      annotations: { title: "Show the company's audit log", ...READ_ONLY },
    },
    recoverable(tenant, "list_audit_log", async ({ limit, offset }) => {
      if (tenant.role !== "admin") return forbidden("list_audit_log", tenant.role, "read the audit log");
      const rows = await data.run((query) => readAudit(query, tenant.orgId, limit + 1, offset));
      const entries = rows.slice(0, limit);
      const nextOffset = rows.length > limit ? offset + limit : null;
      const lines = entries.map((e) => `- ${e.at} ${e.actor} ${e.action}: ${e.outcome}`);
      const text = entries.length ? `${entries.length} entr${entries.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}` : "No audit entries on this page.";
      return {
        content: [{ type: "text", text }],
        structuredContent: { entries, nextOffset },
      };
    }),
  );
}

/** A role read from D1. Only three exist; anything else is treated as staff, the least. */
function asRole(role: string): Role {
  return (ROLES as readonly string[]).includes(role) ? (role as Role) : "staff";
}

function describeSettings(s: Settings): string {
  return [
    `Amounts are in ${s.currency}. Purchase orders of PKR ${s.approval_threshold.toLocaleString("en-US")} or more wait for a manager's approval; smaller ones are approved at once.`,
    s.updated_at ? `Last changed ${s.updated_at}.` : "This is the default: no admin has changed it yet.",
  ].join(" ");
}
