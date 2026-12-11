import { describe, expect, it } from "vitest";
import { newestWithTag, versionIdFrom } from "../../scripts/version-id";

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

  it("finds the id when only the stderr part of the combined output has it (CI run #4)", () => {
    const stdout = `env.AUTH_DB (${D1})  D1 Database\n`;
    const stderr = `Uploaded learn-mcp-step-18\nWorker Version ID: ${ID}\nresult_info: {"page":1}\n`;
    expect(versionIdFrom(`${stdout}\n${stderr}`)).toBe(ID);
  });

  it("returns undefined when there is no version id", () => {
    expect(versionIdFrom(`env.AUTH_DB (${D1})\nUpload failed\n`)).toBeUndefined();
  });
});

describe("newestWithTag", () => {
  it("picks the newest version with the release's tag, ignoring other tags", () => {
    const versions = [
      { id: "old-same-tag", created_on: "2026-12-11T01:00:00Z", annotations: { "workers/tag": "a360b018" } },
      { id: "newest-other-tag", created_on: "2026-12-11T03:00:00Z", annotations: { "workers/tag": "ffff0000" } },
      { id: ID, created_on: "2026-12-11T02:07:32Z", annotations: { "workers/tag": "a360b018" } },
      { id: "untagged", created_on: "2026-12-11T04:00:00Z" },
    ];
    expect(newestWithTag(versions, "a360b018")).toBe(ID);
    expect(newestWithTag(versions, "nothing")).toBeUndefined();
  });
});
