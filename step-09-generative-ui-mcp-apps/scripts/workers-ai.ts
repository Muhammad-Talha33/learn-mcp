// The real embeddings model (@cf/baai/bge-m3) for the Node scripts, through
// Workers AI's REST API. The Worker itself uses its AI binding instead
// (src/embeddings.ts); both call the same model, so vectors from npm run embed
// and from the add_policy_document tool can be compared.
//
// It needs two values in the git-ignored .env file:
//   WORKERS_AI_ACCOUNT_ID  your Cloudflare account id (not a secret)
//   WORKERS_AI_API_TOKEN   an API token with Workers AI Read and Edit only.
// Not CLOUDFLARE_API_TOKEN: Wrangler reads that name and would use this
// narrow token for deploys too.

import { type Embedder, EMBEDDING_MODEL, WORKERS_AI_THRESHOLDS, embedInBatches } from "../src/embeddings.ts";
import { connectionStringFrom } from "./migrations.ts";

export function restEmbedder(): Embedder {
  // Read from .env the same way as the connection strings.
  const account = connectionStringFrom("WORKERS_AI_ACCOUNT_ID", "your Cloudflare account id");
  const token = connectionStringFrom("WORKERS_AI_API_TOKEN", "a Workers AI API token");
  if (!/^[0-9a-f]{32}$/.test(account)) throw new Error("WORKERS_AI_ACCOUNT_ID should be your 32-character Cloudflare account id.");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`;
  return {
    name: "workers-ai",
    thresholds: WORKERS_AI_THRESHOLDS,
    embed: (texts) =>
      embedInBatches(texts, async (batch) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => ({}))) as {
          success?: boolean;
          result?: { data?: unknown };
          errors?: { message?: string }[];
        };
        if (!response.ok || !body.success) {
          // The error message from Cloudflare, never the token.
          throw new Error(`Workers AI answered ${response.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no details"}`);
        }
        return body.result?.data;
      }),
  };
}
