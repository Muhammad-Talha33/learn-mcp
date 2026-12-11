// Webhook delivery for the Events extension (step 15): the checks a callback
// URL must pass, the webhook secret, Standard Webhooks signing, and the POST
// itself.
//
// A webhook URL is chosen by whoever subscribes, so it is untrusted input
// that makes OUR Worker send requests. Without checks it could point the
// Worker at a private address (server-side request forgery). So a URL must:
//   - be https, on the default port, with no user name or password in it;
//   - name a public host: no IP literal in a private, loopback, link-local
//     or other reserved range, no localhost, .local, .internal or one-word
//     host, and no DNS answer in those ranges either (checked with DNS over
//     HTTPS, at subscribe time AND before every delivery, because DNS can change);
//   - answer without redirects: we send redirect: "manual" and treat a 3xx
//     as a failure, so a public URL can't bounce us to a private one.
// Cloudflare's own network also refuses requests from a Worker to private
// addresses, but the checks here make the rule visible, testable and
// explainable to the subscriber.

const TIMEOUT_MS = 5_000;

/** Why a URL was refused, in words a subscriber can act on. */
export class WebhookUrlError extends Error {
  override name = "WebhookUrlError";
}

/** The categories the spec lists for deliveryStatus.lastError. */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

// ---------------------------------------------------------------------------
// Address checks.

function ipv4Parts(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.every((n) => n <= 255) ? nums : null;
}

/** True for any IPv4 address that isn't on the public internet. */
export function isPrivateIpv4(address: string): boolean {
  const p = ipv4Parts(address);
  if (!p) return false;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, including cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0) || // IETF protocol assignments and TEST-NET-1 (192.0.0.0/24, 192.0.2.0/24)
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51) || // TEST-NET-2
    (a === 203 && b === 0) || // TEST-NET-3
    a >= 224 // multicast, reserved and broadcast
  );
}

/** Expands an IPv6 address to its eight 16-bit groups, or null if it isn't one. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  if (text.includes("%")) return null; // zone ids only make sense on a local link
  // An embedded IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4) {
    const p = ipv4Parts(v4[1]!);
    if (!p) return null;
    text = text.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string) => (s === "" ? [] : s.split(":"));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 2 && missing < 1) || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** True for any IPv6 address that isn't public, including IPv4 addresses wrapped in IPv6. */
export function isPrivateIpv6(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return false;
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (g.slice(0, 7).every((x) => x === 0)) return true; // :: and ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPrivateIpv4(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return true; // old IPv4-compatible ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64 (64:ff9b::/96 and /48): can reach anything behind the gateway
  if (g[0] === 0x2002) return isPrivateIpv4(v4(g[1]!, g[2]!)); // 6to4 wraps an IPv4 address
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2001 && g[1]! < 0x0200) return true; // 2001::/23 special purpose (Teredo, benchmarking, ORCHID)
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xffc0) === 0xfec0 || // old site-local
    (first & 0xff00) === 0xff00 || // multicast
    (first & 0xe000) !== 0x2000 // anything outside global unicast 2000::/3
  );
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".corp", ".test", ".invalid", ".example"];

/**
 * Checks the shape of a webhook URL (no network). Returns the parsed URL or
 * throws WebhookUrlError with a reason the subscriber can fix.
 */
export function checkWebhookUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("The webhook URL isn't a valid URL.");
  }
  if (raw.length > 2048) throw new WebhookUrlError("The webhook URL is longer than 2,048 characters.");
  if (url.protocol !== "https:") throw new WebhookUrlError("The webhook URL must use https.");
  if (url.username || url.password) throw new WebhookUrlError("The webhook URL must not contain a user name or password.");
  if (url.port !== "" && url.port !== "443") throw new WebhookUrlError("The webhook URL must use the default https port (443).");
  if (url.hash) throw new WebhookUrlError("The webhook URL must not have a #fragment.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  if (ipv4Parts(bare) || ipv6Groups(bare)) {
    if (isPrivateIpv4(bare) || isPrivateIpv6(bare)) throw new WebhookUrlError("The webhook URL points to a private or reserved address.");
    throw new WebhookUrlError("The webhook URL must use a host name, not an IP address.");
  }
  if (!host.includes(".") || host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new WebhookUrlError("The webhook URL must name a public host on the internet.");
  }
  return url;
}

interface DnsAnswer {
  Status: number;
  Answer?: { type: number; data: string }[];
}

/** The host's A and AAAA addresses, through Cloudflare's DNS over HTTPS. */
async function resolve(host: string): Promise<string[]> {
  const ask = async (type: "A" | "AAAA") => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new WebhookUrlError("The webhook host's address couldn't be looked up. Try again later.");
    const body = (await response.json()) as DnsAnswer;
    // 1 = A, 28 = AAAA; CNAME steps (type 5) in between are skipped.
    return (body.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
  };
  const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
  return [...a, ...aaaa];
}

/**
 * The full check: shape, then every address the host resolves to must be
 * public. Run when subscribing and again before every delivery.
 */
export async function checkWebhookUrl(raw: string): Promise<URL> {
  const url = checkWebhookUrlShape(raw);
  const addresses = await resolve(url.hostname);
  if (addresses.length === 0) throw new WebhookUrlError("The webhook host has no address in DNS.");
  if (addresses.some((a) => isPrivateIpv4(a) || isPrivateIpv6(a))) {
    throw new WebhookUrlError("The webhook host resolves to a private or reserved address.");
  }
  return url;
}

// ---------------------------------------------------------------------------
// Secrets and signatures (Standard Webhooks, as the Events extension requires).

/**
 * The secret's key bytes: whsec_ followed by base64 of 24 to 64 random bytes.
 * Returns null when the secret isn't in that form.
 */
export function secretBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** A new secret, for subscribers that don't supply one. */
export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${btoa(String.fromCharCode(...bytes))}`;
}

/** v1,<base64 HMAC-SHA256 of "id.timestamp.body"> with the secret's key bytes. */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const keyBytes = secretBytes(secret);
  if (!keyBytes) throw new Error("Invalid webhook secret");
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

// ---------------------------------------------------------------------------
// Sending.

export type PostResult =
  | { ok: true; status: number; body: string }
  | { ok: false; error: DeliveryError; status: number | null; retryable: boolean };

function classify(error: unknown): DeliveryError {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (/timeout|abort/i.test(text)) return "timeout";
  if (/tls|ssl|certificate|handshake/i.test(text)) return "tls_error";
  return "connection_refused";
}

/**
 * One signed POST to a checked URL: no redirects followed, a 5 second limit,
 * and at most 4 KB of the answer read. 410 Gone and 413 Payload Too Large are
 * final (the spec says not to retry them); other 4xx and 5xx can be retried.
 */
export async function signedPost(
  url: URL,
  secret: string,
  messageId: string,
  body: string,
  subscriptionId: string,
): Promise<PostResult> {
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": messageId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(secret, messageId, timestamp, body),
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    });
  } catch (error) {
    return { ok: false, error: classify(error), status: null, retryable: true };
  }
  const text = (await response.text().catch(() => "")).slice(0, 4096);
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body: text };
  if (response.status >= 500) return { ok: false, error: "http_5xx", status: response.status, retryable: true };
  // A redirect counts as a 4xx: we never follow it, and the subscriber must fix the URL.
  const final = response.status === 410 || response.status === 413 || (response.status >= 300 && response.status < 400);
  return { ok: false, error: "http_4xx", status: response.status, retryable: !final };
}

/**
 * Proves the receiver wants our events before a subscription starts: it must
 * echo a random challenge (the spec's verification handshake), or publish
 * /.well-known/mcp-webhook-receiver.json listing a path prefix that covers
 * the URL. Without this anyone could point our webhooks at someone else.
 */
export async function verifyReceiver(url: URL, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const result = await signedPost(url, secret, `ver_${crypto.randomUUID()}`, JSON.stringify({ type: "verification", challenge }), subscriptionId);
  if (result.ok) {
    try {
      const answer = JSON.parse(result.body) as { challenge?: unknown };
      if (answer.challenge === challenge) return { ok: true };
    } catch {
      // Not JSON: fall through to the well-known file.
    }
  }
  if (await wellKnownCovers(url)) return { ok: true };
  return { ok: false, error: result.ok ? "challenge_failed" : result.error };
}

async function wellKnownCovers(url: URL): Promise<boolean> {
  try {
    const response = await fetch(`${url.origin}/.well-known/mcp-webhook-receiver.json`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { receivers?: unknown };
    if (!Array.isArray(body.receivers)) return false;
    return body.receivers.some((prefix) => typeof prefix === "string" && prefix.startsWith("/") && url.pathname.startsWith(prefix));
  } catch {
    return false;
  }
}
