import { dropTestDatabase } from "../scripts/test-database";

// Runs in Node around the whole test run. vitest.config.ts creates the run's
// database; this drops it when the run ends, pass or fail.
export default function setup() {
  return async () => {
    const name = process.env.STEP06_TEST_DATABASE_NAME;
    if (name) await dropTestDatabase(name);
  };
}
