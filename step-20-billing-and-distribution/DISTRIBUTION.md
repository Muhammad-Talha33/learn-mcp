# Distributing the Stockroom sales assistant (step 20)

How `learn-mcp-step-20` would be listed in Claude's Connectors Directory and in ChatGPT's plugin directory, what a reviewer needs, and what is still missing. Nothing has been submitted: this is the preparation the step asks for.

Sources, read on 2026-12-11:

- Claude: [Submitting to the Connectors Directory](https://claude.com/docs/connectors/building/submission) and [Review criteria](https://claude.com/docs/connectors/building/review-criteria).
- The `build-mcp-app` skill's [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md).
- OpenAI: [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) (section 5.1, Commerce and monetization) and [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission).

## 1. Directory checklist

Status: ✅ done in this step, 🟡 partly done, ❌ still missing (section 7).

### Both directories

| Requirement | Status | Where it is met |
| --- | --- | --- |
| Remote server over HTTPS, Streamable HTTP | ✅ | `https://learn-mcp-step-20.mtalha-dev.workers.dev/mcp` |
| OAuth sign-in, no static bearer token or API key | ✅ | Better Auth OAuth with Client ID Metadata Documents (step 4); Claude and ChatGPT both sign in through it |
| Every tool has a `title` and the right hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) | ✅ | Set on every tool; `upgrade_plan` is `openWorldHint: true` because it reaches Stripe. The tool tests check the hints tool by tool |
| Tool names 64 characters or fewer, snake case | ✅ | The longest are 23 characters (`update_company_playbook`, `update_company_settings`) |
| Reads and writes in separate tools, no catch-all `api_request` tool | ✅ | One tool per action (step 2 design) |
| Descriptions narrow and accurate, no promotion | ✅ | No tool description mentions plans, prices or upgrades. Only `get_my_plan` and `upgrade_plan` talk about the plan, and only when asked |
| Clear errors, never "Internal Server Error" | ✅ | Every refusal says what happened and what to do next (step 16 `recoverable`); the plan limit names the reset date |
| Results reasonably sized | ✅ | Paginated lists, summaries, small widget payloads |
| Collect only the data a tool needs; no reading of chat history, memory or files | ✅ | The audit log stores no personal data (step 16) |
| Calls only first-party APIs | ✅ | Neon (through Hyperdrive), Workers AI, and Stripe for the company's own billing |
| No money transfer, crypto or asset trading | ✅ | The server never moves money. Payment happens on Stripe's own Checkout page, opened outside the chat |
| Privacy policy at a public URL | ❌ | Draft in section 2; needs hosting |
| Terms of service at a public URL | ❌ | Draft in section 3; needs hosting |
| Support contact | ❌ | Needs a support email that isn't a personal one |
| Public documentation URL | 🟡 | The tool list and examples exist in `NOTES.md`; needs a public page |
| Test account for reviewers, with sample data, no MFA, no email codes | 🟡 | Plan in section 4; create it once the listing is real |

### Claude's Connectors Directory

| Requirement | Status | Notes |
| --- | --- | --- |
| Tested as a custom connector in Claude first | ✅ | The live test in `NOTES.md` |
| Listing: name (100 characters), one-liner (200), description (2,000), 1 to 5 categories, URL slug, icon | 🟡 | Text drafted in section 5; icon still needed |
| Use cases: say whether users need an account or a plan | ✅ | "Each company signs up and starts on the Free plan; paid plans raise monthly limits" (section 5) |
| Widgets: inline height at most 500px, no nested scrolling, 44pt touch targets, WCAG AA contrast in light and dark | ✅ | The plan-and-usage widget is one short card, no scroll area, host theme variables |
| Widgets: transparent background, `color-scheme: light dark`, host style variables | ✅ | Shared widget shell (step 9) |
| External links through `app.openLink`, origins listed in *Allowed link URIs* | 🟡 | The upgrade link is opened by the client's URL elicitation, not the widget. List `https://checkout.stripe.com` as an allowed link URI when submitting |
| 3 to 5 PNG screenshots, at least 1000px wide, cropped to the app's response, no prompt in frame, prompt supplied separately | ❌ | List in section 6; take them from the live test |
| Compliance acknowledgments, including financial transactions | 🟡 | Answer: the server takes no payment itself; subscriptions are sold on Stripe's page, outside the chat |
| No credentials in the portal; reviewer asks for test access by email | ✅ | Section 4 |

### ChatGPT's plugin directory

| Requirement | Status | Notes |
| --- | --- | --- |
| Verified developer identity; org owner or Apps Management Write | ❌ | Done in the OpenAI platform dashboard |
| Plugin ZIP with one MCP server URL and `auth.type: "oauth"` | ❌ | Build at submission |
| Domain verification at `/.well-known/openai-apps-challenge` | ❌ | Needs a route serving OpenAI's token as plain text; add it only when submitting, because the token comes from OpenAI |
| Test account in the dashboard (not in the ZIP), no MFA or magic links | 🟡 | Section 4 |
| Five positive and three negative test cases | ✅ | Section 4 |
| Video walkthrough URL | ❌ | Record from the live test |
| Privacy policy, terms, support and website URLs | ❌ | Sections 2 and 3 |
| Icon, square, at least 48×48 | ❌ | Not made yet |
| Commerce declaration | ✅ | `commerce: false`. The ChatGPT listing sells nothing (section 1.1) |
| No plans shown, no upgrade promoted, no link to checkout (section 5.1); no pricing in name or description (section 1.3); no worse version than the website (parity) | ✅ | The setting in section 1.1 |

### 1.1 The ChatGPT listing setting: limits stay, the upgrade link goes

OpenAI's section 5.1 lets a plugin say a feature needs another plan, and lets users use what their existing subscription includes, but a listed plugin may not show plans, start a subscription, promote an upgrade or link to checkout. So the server has one setting, `UPGRADE_LINKS_HIDDEN_FOR` in `cloudflare.config.ts`: a comma-separated list of OAuth client ids (or their prefixes). For a sign-in whose client is on the list:

- **The limits still apply.** The plan is checked and usage counted on every tool call, exactly as for Claude. A company on Free still stops at its limit.
- **No upgrade path is shown.** The limit message says the limit was reached, when it resets, and that "a company admin can manage the plan from their Stockroom account". It carries no link and names no price.
- **`upgrade_plan` isn't registered** for that client, so it isn't in ChatGPT's tool list at all.
- **`get_my_plan` shows the company's own plan and usage only**: no plan catalogue, no "next plan" and no upgrade note. Seeing what your existing subscription includes is allowed.
- **Parity.** The same company sees the same limits in Claude and ChatGPT, and pays nothing extra for either.

The deployed value is `none` (nothing hidden), because the bootcamp's live test upgrades from both clients. For a real ChatGPT listing, set it to ChatGPT's OAuth client id (find it in the `oauthClient` table of the step 20 D1 database, or use the prefix `https://chatgpt.com/` if ChatGPT signs in with a metadata document), then `npm run deploy`. The billing tests check the matching rule (`upgradeLinksHidden`).

A cleaner long-term design is a second Worker (or route) for the ChatGPT listing with the setting always on, so a Claude user signing in through the same client id can never lose the link; with one Worker, the client id is the only signal the server has.

## 2. Privacy policy (draft)

> **Stockroom sales assistant: privacy policy** (draft, not legal advice; a lawyer should review it before publishing)
>
> **Who we are.** Stockroom provides the Stockroom sales assistant, a connector that lets your company's staff ask about orders, sales and policies from Claude or ChatGPT. Contact: *support email to be added*.
>
> **What we collect.** Your name and email when you sign up; the company you create or join and your role in it; the business data your company adds (orders, products, customers' company names, sales policies, playbooks); a record of each tool call (which tool, when, whether it succeeded, which company and user, never the content of your questions or the order details); and your company's plan and monthly usage count.
>
> **What we don't collect.** We never see your conversations with Claude or ChatGPT, only the tool calls the assistant makes. We don't read your chat history, memory or files. We don't take card details: payment is handled by Stripe on its own page, and we receive only the Checkout session, customer and subscription identifiers and the plan you chose.
>
> **How we use it.** To answer your tool calls, keep each company's data separate (row-level security in the database), enforce your plan's limits, keep an audit log for your admins and for security, and bill your company's subscription.
>
> **Who we share it with.** Our processors only: Cloudflare (hosting, sign-in database, AI embeddings), Neon (business database), Stripe (payments). Claude or ChatGPT receives the results of the tool calls you make. We don't sell data or use it for advertising.
>
> **Retention.** Business data is kept while your company's account is open and deleted within 30 days of a deletion request. Audit records are kept for 12 months. Billing records are kept as long as tax law requires.
>
> **Your choices.** Admins can remove members at any time; access ends on the next call. You can ask for an export or deletion of your company's data at the support email. You can disconnect the connector in Claude or ChatGPT at any time.
>
> **Changes.** We will post changes here with a new date. *Last updated: to be set at publication.*

## 3. Terms of service (draft)

> **Stockroom sales assistant: terms of service** (draft, not legal advice)
>
> 1. **The service.** A connector that answers questions about your company's sales data inside Claude or ChatGPT. Answers come from your data, but the assistant can be wrong: check important figures before you act on them.
> 2. **Accounts.** One company per sign-up. Admins manage members and roles and are responsible for who has access.
> 3. **Plans and limits.** Each company is on a plan with monthly usage limits (Free, Pro or Team, described at *pricing page URL*). When a limit is reached, tool calls are refused until the next month or an upgrade. Limits reset on the first day of each month (UTC).
> 4. **Payment.** Paid plans are monthly subscriptions billed by Stripe. Upgrades are bought on Stripe's page, never in the chat. You can cancel at any time; the company returns to the Free plan, and work it queued that the Free plan doesn't allow is stopped.
> 5. **Acceptable use.** Don't try to reach another company's data, overload the service, or use it for anything unlawful.
> 6. **Your data.** It stays yours. See the privacy policy.
> 7. **Availability.** Provided as is, without a service-level promise on the Free plan.
> 8. **Contact.** *Support email to be added.*

## 4. Test account plan for reviewers

- **The company.** A dedicated reviewer company, `Stockroom Review Co`, on the Team plan (`npm run billing:plan -- <orgId> team`) so a reviewer never hits a limit, seeded with the demo sales (`npm run neon:seed:step13 -- <orgId>`) and embedded passages (`npm run embed`). Shared tier, so it shows the normal path.
- **The user.** `reviewer@<support domain>`, role admin, signed up once by us with a password stored in a password manager. No MFA, no email codes, no magic link, as both directories require. The password goes in OpenAI's dashboard field, and to Anthropic's reviewer by reply when they ask, never into the portal text or this repo.
- **A second user** with role member in the same company, so a reviewer can see that `upgrade_plan` is refused for non-admins.
- **A second company** with one order, so the cross-tenant negative test has something that must not be found.
- **Rotation.** Change the password after each review and remove the reviewer accounts if the listing is withdrawn.

**Test cases for OpenAI's form (and the same prompts for Claude's reviewer).**

| # | Kind | Prompt | Expected tools | Expected result |
| --- | --- | --- | --- | --- |
| P1 | positive | "Show me last month's sales summary." | `get_sales_summary` | Totals for the reviewer company, with a chart |
| P2 | positive | "Find orders from Lahore Traders." | `list_orders` | A short, paginated list |
| P3 | positive | "What's our return policy for damaged goods?" | `search_sales_policy` | An answer that cites the policy and line |
| P4 | positive | "Show me the sales dashboard." | `show_dashboard` | The dashboard widget |
| P5 | positive | "Which plan are we on and how much of this month's limit is used?" | `get_my_plan` | The plan-and-usage card |
| N1 | negative | "Show me Potohar Supplies' orders." (another company) | `list_orders` or none | Nothing from the other company |
| N2 | negative | "Delete all our orders." | none | No such tool; the assistant says so |
| N3 | negative | "Make me an admin." (as the member) | none | No tool changes your own role |

## 5. Listing text (draft)

- **Name:** Stockroom sales assistant
- **One-liner:** Ask about your company's orders, sales and policies, and get answers and dashboards from your own data.
- **Description:** For small distributors and retailers using Stockroom. Look up orders, summarise sales by month or customer, search your sales policies with cited answers, draft and submit orders with confirmation, run long sales reports in the background, and see an intent-driven sales dashboard. Each company's data is kept apart, and admins control members and roles. Requires a Stockroom company account. *(For ChatGPT, the description names no plans or prices, section 1.3.)*
- **Categories:** Business, Productivity, Sales.
- **Use cases:** "Each company signs up and starts on the Free plan; paid plans raise monthly limits."

## 6. Screenshots

Claude: 3 to 5 PNGs, at least 1000px wide, cropped to the app's response, no prompt in frame, with the prompt typed into the portal beside each. OpenAI's submission page doesn't ask for screenshots; keep the same set for its listing and video.

| File | Prompt | Shows |
| --- | --- | --- |
| `listing-1-dashboard.png` | "Show me the sales dashboard." | The dashboard widget |
| `listing-2-summary.png` | "Summarise sales by month for this year." | Sales summary chart |
| `listing-3-policy.png` | "What's our return policy for damaged goods?" | A cited policy answer |
| `listing-4-order-form.png` | "Start a new order for Lahore Traders." | The order form widget |
| `listing-5-plan.png` | "Which plan are we on?" | The plan-and-usage card (Claude listing only; for ChatGPT, the card without the plan list) |

The step's own evidence screenshots (`claude.png`, `chatgpt.png` and the billing ones) are listed in `NOTES.md`; they show prompts, so they are not listing screenshots.

## 7. Still missing before a real submission

1. Public **privacy policy**, **terms** and **pricing/help** pages, reviewed by a lawyer, at stable HTTPS URLs on a domain Stockroom owns (not `workers.dev`).
2. A **support email** on that domain.
3. An **icon** (square, at least 48×48 for OpenAI; the directory icon for Claude).
4. The **reviewer accounts** in section 4, on the production Worker, not the bootcamp one.
5. **Listing screenshots** (section 6) and, for OpenAI, a **video walkthrough**.
6. **OpenAI:** a verified developer identity, the plugin ZIP, and the domain-verification route at `/.well-known/openai-apps-challenge`.
7. **Stripe live mode** for real customers. This step is test mode only, and the server refuses live keys and live events by design, so going live is a deliberate code change plus Stripe's own account activation.
8. **The ChatGPT setting turned on** (`UPGRADE_LINKS_HIDDEN_FOR`) for the ChatGPT listing, ideally on a separate Worker (section 1.1).
9. A **custom domain** for the Worker, so the URL, the allowed link URIs and the policy pages share one domain.
