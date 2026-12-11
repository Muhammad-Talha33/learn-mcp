import { describe, expect, it } from "vitest";
import { versionIdFrom } from "../../scripts/version-id";

// Step 18: CI run #3 failed because cf coloured "Worker Version ID:" on GitHub
// Actions, and the plain regex no longer matched.

const ID = "0bde27be-9ee6-4c32-b85a-639566f2fb9f";
const D1 = "2f3facc0-868b-489e-98ab-c85d7b15e63b";

describe("versionIdFrom", () => {
  it("finds the id in plain output, not the D1 id printed above it", () => {
    expect(versionIdFrom(`env.AUTH_DB (${D1})  D1 Database\nWorker Version ID: ${ID}\n`)).toBe(ID);
  });

  it("finds the id when cf colours the line", () => {
    expect(versionIdFrom(`env.AUTH_DB (${D1})\n\u001b[1mWorker Version ID:\u001b[0m \u001b[36m${ID}\u001b[39m\n`)).toBe(ID);
  });

  it("returns undefined when there is no version id", () => {
    expect(versionIdFrom(`env.AUTH_DB (${D1})\nUpload failed\n`)).toBeUndefined();
  });
});
