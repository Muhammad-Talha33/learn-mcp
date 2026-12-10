import { readDevVars } from "./dev-vars.ts";
import { pushSecret } from "./eval-token.ts";

// CI only (.github/workflows/step-18-ci.yml, release gate): after the smoke
// test and the evals have used the refresh token, the server has rotated it,
// so the new one (in this runner's throwaway .dev.vars) is written back to the
// GitHub secret EVAL_MCP_REFRESH_TOKEN for the next release. It runs even when
// the gate fails, because the old token is already retired either way.
// Never prints the token.

const refresh = readDevVars().get("EVAL_MCP_REFRESH_TOKEN");
if (!refresh) throw new Error("No EVAL_MCP_REFRESH_TOKEN in .dev.vars to write back.");
pushSecret("EVAL_MCP_REFRESH_TOKEN", refresh);
console.log("Wrote the rotated refresh token back to the production environment's secret.");
