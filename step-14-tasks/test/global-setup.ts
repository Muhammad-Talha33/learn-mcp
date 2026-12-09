import { dropTestDatabase } from "../scripts/test-database";

// Runs in Node around the whole test run. vitest.config.ts creates the run's
// databases (shared and dedicated); this drops them when the run ends, pass or fail.
export default function setup() {
  return async () => {
    const names = (process.env.STEP14_TEST_DATABASE_NAMES ?? "").split(",").filter(Boolean);
    for (const name of names) await dropTestDatabase(name);
  };
}
