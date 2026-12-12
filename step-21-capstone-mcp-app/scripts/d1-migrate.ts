import { ENVIRONMENTS, NOT_CREATED_YET, type Target } from "../environments.ts";
import { cf } from "./cf.ts";

// Applies the sign-in database's migrations (./migrations):
//   npm run db:migrate:local      the dev Worker's local D1 (cf dev, tests)
//   npm run db:migrate:remote     learn-mcp-step-21-auth, which staging and production share
// `cf d1 migrations apply` takes the database id and writes to the REMOTE
// database unless --local is given (Wrangler did the opposite), so the target
// is always named and dev always gets --local. Apply locally first.

const target = process.argv[2] as Target | undefined;
if (target !== "dev" && target !== "staging" && target !== "production") {
  console.error("Usage: node scripts/d1-migrate.ts <dev|staging|production>");
  process.exit(1);
}
const { d1 } = ENVIRONMENTS[target];
if (target === "dev") {
  // The local simulation is keyed by the binding's id (a local-only one for dev).
  cf(["d1", "migrations", "apply", d1.id, "--dir", "migrations", "--local"]);
} else {
  if (d1.id === NOT_CREATED_YET || !/^[0-9a-f-]{36}$/.test(d1.id)) {
    throw new Error(`${d1.name} has no database id yet: create it and put its id in environments.ts.`);
  }
  cf(["d1", "migrations", "apply", d1.id, "--dir", "migrations"]);
}
