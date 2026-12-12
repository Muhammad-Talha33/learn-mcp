import {
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Tenant } from "./tenant";
import { refusal } from "./tool-helpers";

// Step 16: confirmations for destructive or irreversible tools.
//
// A tool that can't be undone or commits the company (removing a person,
// cancelling a purchase order, archiving a product, throwing a draft away, or
// a purchase order at or over the approval threshold) doesn't act on its
// first call. It asks the user to type a word (the email, the PO reference,
// the SKU, or CLEAR) and acts only on a retry that carries that word and the
// state this server sealed on the first call.
//
// Two ways to ask, one check:
//   - Form elicitation (MCP 2026-07-28 multi round-trip). When the client
//     declares elicitation on this request, the first call returns
//     input_required with a form and a sealed requestState. The client shows
//     the form to the user, then retries the same call with the answer and the
//     state. The SDK verifies the state (signature, expiry, binding) before our
//     handler runs, and answers -32602 if it fails.
//   - The two-call fallback, for clients without elicitation. The first call
//     returns needs_confirmation with the same sealed state as a
//     confirmation_token; the second call must send the token and the word the
//     user typed. We verify the token here with the same codec.
//
// The state is sealed by the SDK's createRequestStateCodec: HMAC-SHA256 with
// CONFIRMATION_SECRET (a Worker secret), an expiry, and a binding. It is
// signed, not encrypted, so the client can read the payload: it holds no
// secret, only a hash of the arguments and a one-time nonce.

/** How long a confirmation stays valid. Short: the user is answering now. */
export const CONFIRMATION_TTL_SECONDS = 300;

/** The tool inputs every confirming tool adds for the two-call fallback. */
export const confirmationInputs = {
  confirmation_token: z
    .string()
    .max(2000)
    .regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    .optional()
    .describe("Only on the second call, for clients without elicitation: the confirmation.token from the first call's answer, unchanged."),
  confirm_text: z
    .string()
    .max(254)
    .optional()
    .describe("Only with confirmation_token: exactly what the user typed to confirm. Ask the user for it; never fill it in yourself."),
};

/** What the first call returns in structuredContent when a confirmation is needed. */
export const ConfirmationOut = z.object({
  status: z.enum(["needs_confirmation", "cancelled"]),
  summary: z.string().max(1000),
  confirm_text_required: z.string().max(254).optional(),
  token: z.string().max(2000).optional(),
  expires_at: z.string().optional(),
});

/** A confirming tool's output schema: its normal fields, or a pending confirmation. */
export function withConfirmation<S extends z.ZodObject>(schema: S) {
  return schema.partial().extend({ confirmation: ConfirmationOut.optional() });
}

/** The sealed payload. The binding (company, user, client) is in the seal, not here. */
interface Sealed {
  v: 1;
  tool: string;
  /** sha256 of the canonical arguments, so a retry with any change is refused. */
  args: string;
  /** One-time id, spent in the caller's UserState when the action runs. */
  nonce: string;
}

const Typed = z.object({
  confirm_text: z.string().max(254),
});

/** What a tool tells the gate about the action it is about to take. */
export interface ConfirmRequest {
  tool: string;
  /** The tool's arguments without confirmation_token and confirm_text. */
  args: Record<string, unknown>;
  /** What the user must type. Compared case-insensitively. */
  word: string;
  /** Exactly what will happen, in one or two sentences, for the user. */
  summary: string;
  /**
   * What follows the summary in the prompt. Default "This can't be undone.";
   * an action that can be undone but matters (a purchase order at or over
   * the approval threshold) says what it commits the company to instead.
   */
  consequence?: string;
}

/** Spends a nonce once; false if it was already spent. Kept in the user's UserState. */
export type SpendNonce = (nonce: string, expiresAtMs: number) => Promise<boolean>;

export type Gate =
  | { proceed: true }
  | { proceed: false; result: CallToolResult | InputRequiredResult };

/**
 * The binding the seal is checked against: what the codec mixes into its HMAC
 * on mint and recomputes on verify. A state minted for one company, user or
 * client fails for any other. The tool and arguments are bound through the
 * payload (checked below), and the expiry by the codec's ttl.
 */
export function bindingFor(tenant: Pick<Tenant, "orgId" | "userId" | "clientId">): string {
  return ["stockroom.confirm.v1", tenant.orgId, tenant.userId, tenant.clientId].join("\0");
}

export function confirmationCodec(secret: string, tenant: Pick<Tenant, "orgId" | "userId" | "clientId">) {
  return createRequestStateCodec<Sealed>({
    key: secret,
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: () => bindingFor(tenant),
  });
}

export type ConfirmationCodec = ReturnType<typeof confirmationCodec>;

/** JSON with sorted keys, so the same arguments always hash the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function argsHash(args: Record<string, unknown>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(args)));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Whether the client declared form elicitation on this request (2026-07-28 sends capabilities every time). */
export function clientSupportsFormElicitation(ctx: Pick<ServerContext, "mcpReq">): boolean {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const capabilities = envelope["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const elicitation = capabilities?.elicitation;
  if (!elicitation || typeof elicitation !== "object") return false;
  // An empty elicitation object means form mode (the spec's default).
  return elicitation.form !== undefined || elicitation.url === undefined;
}

const KEY = "confirm";

function refused(text: string): Gate {
  return { proceed: false, result: refusal(`${text} Nothing was changed.`) };
}

function matches(typed: string, word: string): boolean {
  return typed.trim().toLowerCase() === word.trim().toLowerCase();
}

/**
 * Builds the confirmation gate for one request. A confirming tool calls
 * `confirm(ctx, request, input)` after its own checks (role, does the thing
 * exist) and before it changes anything; it acts only when the answer is
 * { proceed: true }.
 */
export function confirmations(codec: ConfirmationCodec, spend: SpendNonce) {
  async function check(sealed: Sealed, request: ConfirmRequest, typed: string | undefined): Promise<Gate> {
    // The seal proved who it was made for and that it hasn't expired. Now check
    // it was made for this exact call.
    if (sealed.v !== 1 || sealed.tool !== request.tool) return refused(`That confirmation was made for another tool, so it can't confirm ${request.tool}.`);
    if (sealed.args !== (await argsHash(request.args))) {
      return refused(`That confirmation was made for different arguments. Call ${request.tool} again without a confirmation to get a new one.`);
    }
    if (typed === undefined || !matches(typed, request.word)) {
      return refused(`What the user typed doesn't match "${request.word}", so ${request.tool} was not run.`);
    }
    // Spend the nonce last, so a typo doesn't burn a good confirmation.
    if (!(await spend(sealed.nonce, Date.now() + CONFIRMATION_TTL_SECONDS * 1000))) {
      return refused("That confirmation was already used. Each confirmation works once.");
    }
    return { proceed: true };
  }

  return async function confirm(
    ctx: ServerContext,
    request: ConfirmRequest,
    input: { confirmation_token?: string | undefined; confirm_text?: string | undefined },
  ): Promise<Gate> {
    // 1. A retry after a form: the SDK has already verified requestState
    //    (signature, expiry, binding), or refused the request with -32602.
    const echoed = ctx.mcpReq.requestState<Sealed>();
    if (echoed !== undefined && typeof echoed === "object") {
      const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
      if (answer.kind === "elicit" && answer.action !== "accept") {
        return {
          proceed: false,
          result: {
            content: [{ type: "text", text: `The user declined, so ${request.tool} was not run and nothing was changed. Don't ask again unless the user brings it up.` }],
            structuredContent: { confirmation: { status: "cancelled", summary: request.summary } },
          },
        };
      }
      const typed = answer.kind === "elicit" ? Typed.safeParse(answer.content ?? {}) : undefined;
      return check(echoed, request, typed?.success ? typed.data.confirm_text : undefined);
    }

    // 2. The second call of the two-call fallback: verify the token ourselves,
    //    with the same codec, so it gets exactly the same checks.
    if (input.confirmation_token !== undefined) {
      let sealed: Sealed;
      try {
        sealed = await codec.verify(input.confirmation_token, ctx);
      } catch {
        // The codec's reason (mac, expired, bind, malformed) stays in the server.
        return refused(
          `That confirmation_token is invalid, expired or was issued to someone else. Call ${request.tool} again without a confirmation to get a new one, and ask the user again.`,
        );
      }
      return check(sealed, request, input.confirm_text);
    }
    if (input.confirm_text !== undefined) return refused("confirm_text only counts together with the confirmation_token from the first call.");

    // 3. A first call: seal the request and ask.
    const sealed: Sealed = { v: 1, tool: request.tool, args: await argsHash(request.args), nonce: crypto.randomUUID() };
    const state = await codec.mint(sealed, ctx);
    const consequence = request.consequence ?? "This can't be undone.";
    const prompt = `${request.summary} ${consequence} To confirm, type ${request.word}`;

    if (clientSupportsFormElicitation(ctx)) {
      return {
        proceed: false,
        result: inputRequired({
          inputRequests: {
            [KEY]: inputRequired.elicit({
              message: prompt,
              // One text field. Never ask for a password, token or card in a form.
              requestedSchema: z.object({
                confirm_text: z.string().max(254).describe(`Type ${request.word} to confirm, or decline to cancel.`),
              }),
            }),
          },
          requestState: state,
        }),
      };
    }

    const expires = new Date(Date.now() + CONFIRMATION_TTL_SECONDS * 1000).toISOString();
    return {
      proceed: false,
      result: {
        content: [
          {
            type: "text",
            text:
              `Not done yet: ${request.tool} needs the user's confirmation. ${request.summary} ` +
              `Ask the user to type ${request.word} to confirm. Then call ${request.tool} again with the same arguments, confirmation_token set to confirmation.token from this answer, and confirm_text set to exactly what the user typed. ` +
              `Never type it for them, and don't call again if they say no. The token works once, for these arguments, until ${expires}.`,
          },
        ],
        structuredContent: {
          confirmation: { status: "needs_confirmation", summary: request.summary, confirm_text_required: request.word, token: state, expires_at: expires },
        },
      },
    };
  };
}

export type Confirm = ReturnType<typeof confirmations>;
