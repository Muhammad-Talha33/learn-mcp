// Embeddings: turning text into the 1,024 numbers pgvector compares.
//
// A question and the passages it is compared with MUST be embedded by the same
// model. Each model places meanings at its own positions, so a bge-m3 question
// vector next to vectors from any other model (or another version) gives
// similarities that mean nothing: the search would quietly return the wrong
// rules. That's why the model name sits in one place here, and why replacing
// the model means re-embedding every passage (npm run embed).
//
// Two embedders, chosen by the EMBEDDER variable (cloudflare.config.ts):
//   workers-ai  the real model, @cf/baai/bge-m3, through the Worker's AI binding;
//   test        a deterministic stand-in for unit tests and CI. Same input, same
//               vector, no network and no Cloudflare login. It only matches
//               shared words (and parts of words), so it is far weaker than the
//               real model: its own threshold below, and its own baseline in
//               evals/baseline.json.
//
// This file has no runtime imports, so the Node scripts (npm run embed, the
// retrieval eval) use the same checks and the same test embedder.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;

export type EmbedderName = "workers-ai" | "test";

export interface Embedder {
  name: EmbedderName;
  /** One vector per text, in the same order, each with DIMENSIONS numbers. */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * The lowest similarity (1 minus cosine distance) a search accepts. Below it
   * the search abstains rather than offer the closest wrong passage. Tuned
   * with the retrieval question set (npm run eval:retrieval); see NOTES.md.
   */
  thresholds: { policy: number; product: number };
}

/** The model answered, but not with one 1,024-number vector per text. */
export class EmbeddingError extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "EmbeddingError";
}

/** Fails loudly unless there is one vector per text, each of the right length, all finite numbers. */
export function checkVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new EmbeddingError(`expected ${count} embeddings, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}`);
  }
  vectors.forEach((vector, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new EmbeddingError(
        `embedding ${i} has ${Array.isArray(vector) ? vector.length : "no"} dimensions; ${EMBEDDING_MODEL} gives ${DIMENSIONS}`,
      );
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`embedding ${i} holds something other than finite numbers`);
    }
  });
  return vectors as number[][];
}

/** pgvector's text form, '[0.1,0.2,...]', sent as a parameter and cast with ::vector. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

/** How many texts go to Workers AI in one call. Small, to stay well inside its request limits. */
const BATCH = 25;

/** Runs `embedBatch` over the texts in batches, and checks every vector. */
export async function embedInBatches(texts: string[], embedBatch: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    out.push(...checkVectors(await embedBatch(batch), batch.length));
  }
  return out;
}

/**
 * The real thresholds for bge-m3, from the question set (NOTES.md). Policy: the
 * off-topic questions peaked at 0.448 and the weakest found rule scored 0.567,
 * so 0.50 sits between them with room on both sides. Products: the unrelated
 * requests peaked at 0.496 ("car engine oil" against mustard oil) and the weakest
 * right product scored 0.595, so 0.55.
 */
export const WORKERS_AI_THRESHOLDS = { policy: 0.5, product: 0.55 };

/** The real model, through the Worker's AI binding. */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    name: "workers-ai",
    thresholds: WORKERS_AI_THRESHOLDS,
    embed: (texts) =>
      embedInBatches(texts, async (batch) => {
        const result = (await ai.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
        return result.data;
      }),
  };
}

// ---------------------------------------------------------------------------
// The test embedder. Feature hashing: each word (lower-cased, with a crude
// plural and -ing/-ed ending removed) and each three-letter piece of a word is
// hashed to one of the 1,024 positions, with a sign, and the vector is scaled
// to length 1. Texts that share words point the same way. It knows nothing
// about meaning ("fridge" and "refrigerated" only share letters), which is
// exactly the gap the real model fills.

const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may of on or our the to we what when which who will with you your".split(" "),
);

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s")) return word.slice(0, -1);
  return word;
}

/** FNV-1a, 32 bits: a small, stable hash. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function add(vector: number[], feature: string, weight: number) {
  const h = hash(feature);
  vector[h % DIMENSIONS] += h & 0x80000000 ? -weight : weight;
}

export function testEmbedding(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = (text.toLowerCase().match(/[a-z0-9%]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map(stem);
  for (const word of words) {
    add(vector, `w:${word}`, 1);
    const padded = `^${word}$`;
    for (let i = 0; i + 3 <= padded.length; i++) add(vector, `t:${padded.slice(i, i + 3)}`, 0.25);
  }
  const length = Math.hypot(...vector);
  // An empty text still gets a valid vector (all zeros would make cosine undefined).
  if (length === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((n) => n / length);
}

export const TEST_THRESHOLDS = { policy: 0.3, product: 0.25 };

export const testEmbedder: Embedder = {
  name: "test",
  thresholds: TEST_THRESHOLDS,
  embed: async (texts) => checkVectors(texts.map(testEmbedding), texts.length),
};

/** The embedder this Worker uses, from the EMBEDDER variable. Unknown values fail closed. */
export function embedderFor(env: { EMBEDDER?: string; AI: Ai }): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder;
  if (env.EMBEDDER === "workers-ai") return workersAiEmbedder(env.AI);
  throw new EmbeddingError(`EMBEDDER is "${env.EMBEDDER}"; use workers-ai or test`);
}
