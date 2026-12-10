import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { vi } from "vitest";
import worker from "../../src/index";
import { sign } from "../../src/webhooks";
import { type DatabaseBinding, callTool, sql } from "../mcp";

// Helpers for the events tests: who's who, a stand-in for the internet (DNS
// over HTTPS and webhook receivers), the events queue handed messages the way
// Cloudflare hands them, and a raw /mcp call that reads an SSE stream.

export const EVENTS_QUEUE = "learn-mcp-step-18-dev-events";
export const EVENTS_DLQ = "learn-mcp-step-18-dev-events-dlq";

export interface Person {
  token: string;
  orgId: string;
  userId: string;
  db?: DatabaseBinding;
}

export async function person(token: string, db?: DatabaseBinding): Promise<Person> {
  const me = (await callTool(token, "whoami")).structuredContent as { orgId: string; userId: string };
  return { token, orgId: me.orgId, userId: me.userId, db };
}

/** A customer and a product of the company, for creating orders. */
export async function orderInputs(who: Person): Promise<{ customer: string; product: string; price: number }> {
  const opts = { org: who.orgId, db: who.db };
  const [c] = await sql<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 1", [who.orgId], opts);
  const [p] = await sql<{ name: string; list_price: number }>("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [who.orgId], opts);
  if (!c || !p) throw new Error("company has no customers or products");
  return { customer: c.email, product: p.name, price: p.list_price };
}

/** The company's events, straight from its outbox, oldest first. */
export async function outbox(who: Pick<Person, "orgId" | "db">) {
  return sql<{ seq: number; event_id: string; name: string; data: Record<string, unknown>; published: boolean; dedupe_key: string | null }>(
    `SELECT seq::float8 AS seq, event_id, name, data, published_at IS NOT NULL AS published, dedupe_key
     FROM event_outbox WHERE org_id = $1 ORDER BY seq`,
    [who.orgId],
    { org: who.orgId, db: who.db },
  );
}

// ---------------------------------------------------------------------------
// The internet, stubbed.

export interface Posted {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface Receiver {
  /** Every POST it got, verification included. */
  posts: Posted[];
  /** The status to answer event deliveries with. */
  status: number;
  /** Whether it echoes the verification challenge. */
  echo: boolean;
}

/** A webhook secret: whsec_ and base64 of 32 bytes. */
export const SECRET = `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)))}`;

/**
 * Replaces fetch. DNS over HTTPS answers from `dns` (a public address for any
 * other name); each receiver host answers as its Receiver says. Anything else
 * goes to the real fetch.
 */
export function stubInternet(receivers: Record<string, Receiver>, dns: Record<string, string[]> = {}) {
  const real = globalThis.fetch.bind(globalThis);
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type");
      const addresses = dns[name] ?? ["93.184.215.14"];
      const wanted = addresses.filter((a) => (type === "AAAA" ? a.includes(":") : !a.includes(":")));
      return Response.json({ Status: 0, Answer: wanted.map((data) => ({ type: type === "AAAA" ? 28 : 1, data })) });
    }
    const receiver = receivers[url.hostname];
    if (receiver) {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      const body = await request.text();
      receiver.posts.push({ url: request.url, headers: Object.fromEntries(request.headers), body });
      const parsed = JSON.parse(body) as { type?: string; challenge?: string };
      if (parsed.type === "verification") return receiver.echo ? Response.json({ challenge: parsed.challenge }) : new Response("ok");
      return new Response(receiver.status < 300 ? "ok" : "no", { status: receiver.status });
    }
    return real(input, init);
  });
}

export function receiver(status = 200, echo = true): Receiver {
  return { posts: [], status, echo };
}

/** The event deliveries a receiver got (not the verification). */
export function deliveries(r: Receiver): { eventId: string; name: string; data: Record<string, unknown>; headers: Record<string, string>; body: string }[] {
  return r.posts
    .filter((p) => !p.body.includes('"type":"verification"'))
    .map((p) => ({ ...(JSON.parse(p.body) as { eventId: string; name: string; data: Record<string, unknown> }), headers: p.headers, body: p.body }));
}

/** True when a POST's webhook-signature is ours for this body, id and timestamp. */
export async function signedCorrectly(posted: { headers: Record<string, string>; body: string }, secret = SECRET): Promise<boolean> {
  const id = posted.headers["webhook-id"] ?? "";
  const ts = Number(posted.headers["webhook-timestamp"]);
  return posted.headers["webhook-signature"] === (await sign(secret, id, ts, posted.body));
}

// ---------------------------------------------------------------------------
// The events queue.

let nextId = 0;

/** Hands messages to the Worker's queue() handler, as Cloudflare would. */
export async function runQueue(bodies: unknown[], queue = EVENTS_QUEUE, attempts = 1) {
  const ids = bodies.map(() => `evmsg-${++nextId}`);
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: ids[i] as string, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch as MessageBatch<unknown>, env);
  return { ids, ...(await getQueueResult(batch, ctx)) };
}

const held: unknown[] = [];

/**
 * Holds every message the Worker sends to the events queue (in place of the
 * local queue, whose consumer would otherwise run on its own in the
 * background), so each test decides when publishing and delivery happen.
 * Call in beforeEach; vi.restoreAllMocks() in afterEach undoes it.
 */
export function holdEventsQueue(): void {
  held.length = 0;
  vi.spyOn(env.EVENTS, "send").mockImplementation(async (body: unknown) => {
    held.push(body);
    return {} as QueueSendResponse;
  });
  vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (messages: Iterable<MessageSendRequest<unknown>>) => {
    for (const m of messages) held.push(m.body);
    return {} as QueueSendBatchResponse;
  });
}

/** The messages held since the last call, and forgets them. */
export function takeHeld(): { kind: string; [key: string]: unknown }[] {
  return held.splice(0, held.length) as { kind: string; [key: string]: unknown }[];
}

/** Publishes a company's events, then runs every delivery that produced. */
export async function publishAndDeliver(orgId: string) {
  takeHeld();
  await runQueue([{ v: 1, kind: "publish", orgId, requestId: "test-publish", by: "test" }]);
  const deliver = takeHeld().filter((m) => m.kind === "deliver");
  const results = deliver.length ? await runQueue(deliver) : null;
  return { deliver, results };
}

// ---------------------------------------------------------------------------
// Raw /mcp calls.

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
};

/**
 * Any request, returning every JSON-RPC message the server sent back: one for
 * a plain JSON answer, or each `data:` line of an SSE stream (notifications,
 * then the result).
 */
export async function rpcMessages(token: string, method: string, params: Record<string, unknown>, id = 7) {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
    }),
  );
  const text = await response.text();
  const type = response.headers.get("content-type") ?? "";
  const messages = type.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5).trim()) as Record<string, unknown>)
    : text
      ? [JSON.parse(text) as Record<string, unknown>]
      : [];
  return { status: response.status, messages };
}

/** One request's final answer: its result, or its error. */
export async function request(token: string, method: string, params: Record<string, unknown>) {
  const { status, messages } = await rpcMessages(token, method, params);
  const last = messages.find((m) => "result" in m || "error" in m) as
    | { result?: Record<string, unknown>; error?: { code: number; message: string; data?: Record<string, unknown> } }
    | undefined;
  return { status, result: last?.result, error: last?.error };
}
