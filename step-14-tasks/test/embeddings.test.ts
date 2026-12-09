import { describe, expect, it } from "vitest";
import { DIMENSIONS, EmbeddingError, checkVectors, embedderFor, testEmbedder, testEmbedding, toVectorLiteral } from "../src/embeddings";
import { DocumentProblem, LIMITS, passageText, splitDocument } from "../src/policies";

// Unit tests for the parts of search by meaning that need no database.

describe("checkVectors", () => {
  const good = () => new Array<number>(DIMENSIONS).fill(0.01);

  it("accepts one 1,024-number vector per text", () => {
    expect(checkVectors([good(), good()], 2)).toHaveLength(2);
  });

  it("fails loudly on a vector of the wrong length (another model's)", () => {
    expect(() => checkVectors([new Array(768).fill(0)], 1)).toThrow(EmbeddingError);
    expect(() => checkVectors([new Array(768).fill(0)], 1)).toThrow(/768 dimensions/);
  });

  it("fails on a missing vector, a wrong count, or numbers that aren't finite", () => {
    expect(() => checkVectors(undefined, 1)).toThrow(EmbeddingError);
    expect(() => checkVectors([good()], 2)).toThrow(/expected 2 embeddings/);
    const nan = good();
    nan[5] = Number.NaN;
    expect(() => checkVectors([nan], 1)).toThrow(/finite/);
  });
});

describe("the test embedder", () => {
  it("is deterministic, 1,024 numbers long and of length 1", async () => {
    const [a, b] = await testEmbedder.embed(["Returns within 14 days", "Returns within 14 days"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...(a as number[]))).toBeCloseTo(1, 6);
  });

  it("puts texts that share words closer than texts that don't", () => {
    const dot = (x: number[], y: number[]) => x.reduce((s, n, i) => s + n * (y[i] as number), 0);
    const q = testEmbedding("Can I return opened items?");
    expect(dot(q, testEmbedding("Opened items are accepted back only if faulty"))).toBeGreaterThan(
      dot(q, testEmbedding("Approved customers pay within 30 days")),
    );
  });

  it("gives an empty text a valid vector", () => {
    expect(Math.hypot(...testEmbedding(""))).toBeCloseTo(1, 6);
  });
});

describe("embedderFor", () => {
  const ai = {} as Ai;
  it("picks the test or the real embedder by EMBEDDER, and fails closed on anything else", () => {
    expect(embedderFor({ EMBEDDER: "test", AI: ai }).name).toBe("test");
    expect(embedderFor({ EMBEDDER: "workers-ai", AI: ai }).name).toBe("workers-ai");
    expect(() => embedderFor({ EMBEDDER: "openai", AI: ai })).toThrow(EmbeddingError);
    expect(() => embedderFor({ AI: ai })).toThrow(EmbeddingError);
  });
});

describe("toVectorLiteral", () => {
  it("writes pgvector's text form", () => {
    expect(toVectorLiteral([1, -0.5, 0.25])).toBe("[1,-0.5,0.25]");
  });
});

describe("splitDocument", () => {
  it("makes one passage per rule, keeps each rule's line, and skips headings and blank lines", () => {
    const text = "# Returns policy\n1. Unopened goods within 14 days.\n\n2. Opened items only if faulty.\r\n   \n3. No chilled goods.";
    expect(splitDocument(text)).toEqual([
      { line: 2, content: "1. Unopened goods within 14 days." },
      { line: 4, content: "2. Opened items only if faulty." },
      { line: 6, content: "3. No chilled goods." },
    ]);
  });

  it("refuses a document with no rules, too many rules, a rule that is too long, or too many characters", () => {
    expect(() => splitDocument("# Only a heading\n\n")).toThrow(DocumentProblem);
    expect(() => splitDocument(Array.from({ length: LIMITS.passages + 1 }, (_, i) => `${i + 1}. Rule.`).join("\n"))).toThrow(/rules; the most/);
    expect(() => splitDocument(`1. ${"x".repeat(LIMITS.passageCharacters)}`)).toThrow(/Line 1 has/);
    expect(() => splitDocument("x\n".repeat(LIMITS.characters))).toThrow(/characters; the most/);
  });

  it("embeds the title with each rule, but stores the rule alone", () => {
    expect(passageText("Returns policy", "2. Opened items only if faulty.")).toBe("Returns policy: 2. Opened items only if faulty.");
  });
});
