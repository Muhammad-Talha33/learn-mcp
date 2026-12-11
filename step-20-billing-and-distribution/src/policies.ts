import type { Query } from "./db";
import { type Embedder, toVectorLiteral } from "./embeddings.ts";

// Search by meaning: splitting documents into passages, storing them, and
// finding the nearest ones for a question. The SQL lives here, used by the
// tools (src/search-tools.ts), by npm run embed and by the retrieval eval, so
// all three measure and load exactly what the server searches.
//
// Every function takes a Query that already runs inside the caller's company
// (forTenant() in the Worker, the same set_config in the scripts), and every
// query ALSO filters on org_id: row-level security is the guarantee, the
// filter is the habit (the query-check test catches a missing one).
//
// Only type imports, so Node can import this file straight from the scripts.

/** Limits for one document, so a single call stays small and cheap to embed. */
export const LIMITS = { characters: 12_000, passages: 60, passageCharacters: 600 } as const;

export interface Passage {
  /** The line the rule is on, counted from 1: the citation. */
  line: number;
  content: string;
}

/** The document can't be stored as sent; the message says what to change. */
export class DocumentProblem extends Error {
  // Logs and traces record the class name (step 17), so it must be set.
  override name = "DocumentProblem";
}

/**
 * One passage per rule. A rule is one non-empty line; a line starting with #
 * is a heading and is skipped. Each passage keeps the line it came from, so
 * a search can cite "discounts, line 4" and a person can check it.
 */
export function splitDocument(text: string): Passage[] {
  if (text.length > LIMITS.characters) {
    throw new DocumentProblem(
      `The document has ${text.length} characters; the most is ${LIMITS.characters}. Split it into smaller documents (for example one per topic) and add each one.`,
    );
  }
  const passages: Passage[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const content = raw.trim();
    if (!content || content.startsWith("#")) return;
    if (content.length > LIMITS.passageCharacters) {
      throw new DocumentProblem(
        `Line ${i + 1} has ${content.length} characters; one rule may have at most ${LIMITS.passageCharacters}. Split that rule over several lines, one rule per line.`,
      );
    }
    passages.push({ line: i + 1, content });
  });
  if (!passages.length) throw new DocumentProblem("The document has no rules. Put one rule on each line.");
  if (passages.length > LIMITS.passages) {
    throw new DocumentProblem(`The document has ${passages.length} rules; the most is ${LIMITS.passages}. Split it into smaller documents.`);
  }
  return passages;
}

/**
 * What gets embedded for a passage: the document's title, then the rule. The
 * title adds context a short rule lacks ("2. Opened items: 10 percent fee"
 * means little without "Returns policy"). The stored content stays the rule alone.
 */
export function passageText(title: string, content: string): string {
  return `${title}: ${content}`;
}

/** A document ready to store: its rules and one embedding per rule. */
export interface EmbeddedDocument {
  documentId: string;
  title: string;
  passages: (Passage & { embedding: number[] })[];
}

export async function embedDocument(embedder: Embedder, documentId: string, title: string, text: string): Promise<EmbeddedDocument> {
  const passages = splitDocument(text);
  // Embedded before any transaction opens, so a slow model never holds a
  // database connection.
  const vectors = await embedder.embed(passages.map((p) => passageText(title, p.content)));
  return { documentId, title, passages: passages.map((p, i) => ({ ...p, embedding: vectors[i] as number[] })) };
}

/**
 * Stores a document for the company, replacing any previous version: the
 * document row is upserted (its version goes up by one) and its old rules are
 * deleted before the new ones go in. Run it inside one write transaction, so a
 * failure leaves the old version whole. Returns the new version number.
 */
export async function replaceDocument(query: Query, org: string, updatedBy: string, doc: EmbeddedDocument): Promise<number> {
  const [row] = await query<{ version: number }>(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = excluded.title, version = policy_documents.version + 1,
           updated_at = now(), updated_by = excluded.updated_by
     RETURNING version`,
    [org, doc.documentId, doc.title, updatedBy],
  );
  await query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [org, doc.documentId]);
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, t.line, t.content, t.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
    [
      org,
      doc.documentId,
      doc.passages.map((p) => p.line),
      doc.passages.map((p) => p.content),
      doc.passages.map((p) => toVectorLiteral(p.embedding)),
    ],
  );
  return Number(row?.version ?? 1);
}

export type FoundPassage = {
  document_id: string;
  title: string;
  line: number;
  content: string;
  /** 1 minus the cosine distance: 1 is the same direction, 0 unrelated. */
  similarity: number;
};

/** The three passages nearest the question, closest first, before any threshold. */
export async function nearestPassages(query: Query, org: string, vector: number[], limit = 3): Promise<FoundPassage[]> {
  // <=> is pgvector's cosine distance. ORDER BY the distance itself (not the
  // similarity) is the form an HNSW index can serve. Ties break on document
  // and line, so the same question always gives the same order.
  const rows = await query<FoundPassage>(
    `SELECT p.document_id, d.title, p.line, p.content,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM policy_passages AS p
     JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
     LIMIT $3`,
    [org, toVectorLiteral(vector), limit],
  );
  return rows.map((r) => ({ ...r, line: Number(r.line), similarity: Number(r.similarity) }));
};

export interface PolicySearch {
  abstained: boolean;
  threshold: number;
  /** Passages at or above the threshold, closest first. Empty when abstained. */
  passages: FoundPassage[];
  /** The closest passage's similarity, even when it was below the threshold (for tuning). */
  best: number | null;
}

/** Embeds the question, finds the nearest passages, and keeps only those close enough. */
export async function searchPolicies(
  run: <T>(work: (query: Query) => Promise<T>) => Promise<T>,
  org: string,
  embedder: Embedder,
  question: string,
): Promise<PolicySearch> {
  const [vector] = await embedder.embed([question]);
  const nearest = await run((query) => nearestPassages(query, org, vector as number[]));
  const threshold = embedder.thresholds.policy;
  const passages = nearest.filter((p) => p.similarity >= threshold);
  return { abstained: passages.length === 0, threshold, passages, best: nearest[0]?.similarity ?? null };
}

export type FoundProduct = {
  product_id: number;
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
};

/** Products whose descriptions are nearest the request, closest first, before any threshold. */
export async function nearestProducts(query: Query, org: string, vector: number[], limit: number): Promise<FoundProduct[]> {
  const rows = await query<FoundProduct>(
    `SELECT p.product_id, p.name, c.name AS category, p.list_price::float8 AS list_price, p.description,
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector, p.name
     LIMIT $3`,
    [org, toVectorLiteral(vector), limit],
  );
  return rows.map((r) => ({ ...r, product_id: Number(r.product_id), list_price: Number(r.list_price), similarity: Number(r.similarity) }));
};

/** How many of the company's products have a description embedding (0 means npm run embed hasn't run for it). */
export async function embeddedProductCount(query: Query, org: string): Promise<number> {
  const [row] = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL",
    [org],
  );
  return Number(row?.n ?? 0);
}

/** Embeds every product description of the company that has one. Returns how many. */
export async function embedProducts(query: Query, org: string, embedder: Embedder): Promise<number> {
  const products = await query<{ product_id: number; name: string; description: string }>(
    "SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [org],
  );
  if (!products.length) return 0;
  const vectors = await embedder.embed(products.map((p) => `${p.name}: ${p.description}`));
  await query(
    `UPDATE products AS p SET description_embedding = t.embedding::vector
     FROM unnest($2::bigint[], $3::text[]) AS t(product_id, embedding)
     WHERE p.org_id = $1 AND p.product_id = t.product_id`,
    [org, products.map((p) => p.product_id), vectors.map(toVectorLiteral)],
  );
  return products.length;
}
