#!/usr/bin/env bash
# Architecture check for Stockroom Inventory (step 21, from step 17's check). The rules are in
# ARCHITECTURE.md; each check below names its rule number there.
#
# Run it from the step folder:  bash scripts/check-architecture.sh
# It runs the same way in Git Bash on Windows and in CI on Ubuntu (plain bash,
# grep -E and awk only: no grep -P, no GNU-only flags).
#
# It fails (exit 1) when:
#   - a rule is broken: the offending file and line are printed;
#   - a folder it checks is missing, or a file a rule names is gone;
#   - a search itself fails (grep exits 2, for example a bad pattern), or a
#     "canary" search no longer finds the code the rule protects, which means
#     the pattern has drifted from the code and would pass for the wrong reason.
#
# What it cannot catch (tests and review cover these):
#   - Anything decided at run time: a key or object name built from tool input
#     and passed through a variable, an import made with a computed path, an
#     env binding read through a variable (env[name]).
#   - SQL written in a way the patterns don't spot (a keyword split across a
#     string concatenation, or built at run time).
#   - Input schemas defined in a constant elsewhere and passed by name: only
#     inline inputSchema blocks are read. test/security/ checks every tool's
#     real schema at run time.
#   - Whether the Workflow re-reads the order and keeps to its company (rule 11):
#     that is behaviour, tested by test/inventory/purchase-orders.test.ts.
#   - Comments: lines that start with //, /* or * are skipped, so a rule can be
#     explained in a comment, and broken code hidden inside a block comment
#     that does not start each line with * would still be read as code.
set -u

cd "$(dirname "$0")/.." || { echo "check-architecture: can't find the step folder"; exit 1; }

# Failures are counted in a file, because report runs at the end of a pipe
# (a subshell), where a shell variable would be lost.
failfile=$(mktemp) || { echo "FAIL [setup] mktemp failed"; exit 1; }
trap 'rm -f "$failfile"' EXIT
fail() { echo "FAIL [$1] $2"; echo x >> "$failfile"; }

for dir in src widgets scripts test; do
  [ -d "$dir" ] || { echo "FAIL [setup] folder $dir/ is missing"; exit 1; }
done
for file in src/db.ts src/tenant.ts src/tenant-router.ts src/user-state.ts src/audit.ts src/auth.ts src/index.ts src/server.ts src/inventory.ts src/purchase-orders.ts src/po-workflow.ts; do
  [ -f "$file" ] || { echo "FAIL [setup] $file is missing (a rule names it)"; exit 1; }
done

# search PATTERN PATH...: grep -rnE over .ts/.tsx files, comment lines removed.
# Prints "file:line:text". Exits the script if grep itself fails.
search() {
  local pattern="$1"; shift
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' -- "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "FAIL [setup] the search for /$pattern/ failed: $out"
    exit 1
  fi
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/\*|\*)' | grep -v '^$' || true
}

# outside ALLOWED_REGEX: keeps only lines whose file doesn't match.
outside() { grep -vE "^($1):" || true; }

# report RULE MESSAGE: fails once per offending line read from stdin.
report() {
  local rule="$1" message="$2" line
  while IFS= read -r line; do
    [ -n "$line" ] && fail "$rule" "$message: $line"
  done
}

# canary RULE PATTERN FILE: the allowed file must still match, or the rule's
# pattern no longer describes the code.
canary() {
  if [ -z "$(search "$2" "$3")" ]; then
    fail "$1" "canary: /$2/ no longer matches $3, so this rule's search is out of date"
  fi
}

# 1. Only src/db.ts imports the database driver.
search "from ['\"]pg['\"]|require\\(['\"]pg['\"]\\)" src widgets | outside 'src/db\.ts' | report 1 "database driver imported outside src/db.ts"
canary 1 "from ['\"]pg['\"]" src/db.ts

# 2. Only src/db.ts opens or ends a transaction or sets the tenant.
#    Savepoints inside the tenant's transaction are allowed anywhere.
search "\\b(BEGIN|COMMIT)\\b|\\bROLLBACK\\b|set_config" src | grep -vE 'ROLLBACK TO SAVEPOINT' | outside 'src/db\.ts' |
  report 2 "transaction or set_config outside src/db.ts"
canary 2 "set_config" src/db.ts

# 3. Only the tenant router calls forTenant() or reads the database binding.
search "forTenant\\(|env\\.HYPERDRIVE" src | outside 'src/(db|tenant-router)\.ts' |
  report 3 "forTenant or a database binding used outside src/tenant-router.ts"
canary 3 "forTenant\\(" src/tenant-router.ts

# 4. Only src/tenant.ts spells the "org:" prefix of KV keys and object names.
search "[\"'\`]org:" src | outside 'src/tenant\.ts' | report 4 "an org: name built outside src/tenant.ts"
canary 4 "[\"'\`]org:" src/tenant.ts

# 5. Only src/user-state.ts reaches the Durable Object by name.
search "getByName\\(|idFromName\\(" src | outside 'src/user-state\.ts' | report 5 "Durable Object addressed outside src/user-state.ts"
canary 5 "getByName\\(tenantObjectName\\(" src/user-state.ts

# 6. Secrets are read only where they are used; the eval key never in the Worker.
search "BETTER_AUTH_SECRET|CONFIRMATION_SECRET" src widgets | outside 'src/(auth|index|server)\.ts' |
  report 6 "a secret read outside src/auth.ts, src/index.ts or src/server.ts"
search "ANTHROPIC_API_KEY|EVAL_MCP_TOKEN" src widgets | report 6 "an eval-only secret named in the Worker or widgets"
canary 6 "CONFIRMATION_SECRET" src/server.ts

# 7. No tool input schema takes a company, user or tenant. Reads each inline
#    inputSchema: z.object({ ... }) block up to its closing bracket.
awk '
  FNR == 1 { inside = 0 }
  /^[[:space:]]*(\/\/|\/\*|\*)/ { next }
  !inside && /inputSchema:/ { inside = 1; depth = 0; opened = 0 }
  inside {
    line = $0
    if (line ~ /(orgId|userId|org_id|user_id|organizationId|organization_id|tenant|tenant_id)[[:space:]]*:/) {
      printf "%s:%d:%s\n", FILENAME, FNR, line
    }
    n = split(line, chars, "")
    for (i = 1; i <= n; i++) {
      if (chars[i] == "(" || chars[i] == "{") { depth++; opened = 1 }
      else if (chars[i] == ")" || chars[i] == "}") depth--
    }
    if (!opened || depth <= 0) inside = 0
  }
' src/*.ts | report 7 "a company, user or tenant field in a tool input schema"
canary_count=$(grep -c "inputSchema:" src/po-tools.ts || true)
[ "${canary_count:-0}" -gt 0 ] || fail 7 "canary: no inputSchema found in src/po-tools.ts, so this rule's search is out of date"

# 8. Only src/audit.ts writes to the audit log.
search "(INSERT[[:space:]]+INTO|UPDATE|DELETE[[:space:]]+FROM)[[:space:]]+audit_log" src | outside 'src/audit\.ts' |
  report 8 "audit_log written outside src/audit.ts"
canary 8 "INSERT INTO audit_log" src/audit.ts

# 9. Folder boundaries.
search "from ['\"](\\.\\./)+(src|scripts|test)/|from ['\"]pg['\"]" widgets | report 9 "widgets/ imports server code, scripts, tests or the driver"
search "from ['\"](\\.\\./)+(test|scripts)/" src | report 9 "src/ imports tests or scripts"
search "from ['\"]\\.\\./" src | grep -vE "from ['\"]\\.\\./dist/" | report 9 "src/ imports from outside src/ (only the built ../dist bundles are allowed)"
canary 9 "from ['\"]\\.\\./dist/" src

# 10. Structured logs only: every console call in src/ logs JSON.stringify(...),
#     on the same line or the next.
awk '
  /^[[:space:]]*(\/\/|\/\*|\*)/ { next }
  waiting { if ($0 !~ /JSON\.stringify\(/) printf "%s:%d:%s\n", file, lineno, text; waiting = 0 }
  /console\.(log|info|warn|error|debug)\(/ {
    rest = $0; sub(/.*console\.(log|info|warn|error|debug)\(/, "", rest)
    if (rest ~ /JSON\.stringify\(/) next
    if (rest ~ /^[[:space:]]*$/) { waiting = 1; file = FILENAME; lineno = FNR; text = $0; next }
    printf "%s:%d:%s\n", FILENAME, FNR, $0
  }
' src/*.ts | report 10 "a console call that doesn't log JSON.stringify(...)"
canary 10 "console\\.log\\(JSON\\.stringify\\(auditFields" src/audit.ts

# 12. Stock moves only through the ledger: only src/inventory.ts writes
#     stock_levels or stock_movements (src/purchase-orders.ts receives a
#     delivery by calling it).
search "(INSERT[[:space:]]+INTO|UPDATE|DELETE[[:space:]]+FROM)[[:space:]]+(stock_levels|stock_movements)\\b" src | outside 'src/inventory\.ts' |
  report 12 "stock written outside src/inventory.ts"
canary 12 "INSERT INTO stock_movements" src/inventory.ts

# 13. A purchase order's status changes only in src/purchase-orders.ts, where
#     every change checks the current status and writes a history row.
search "(INSERT[[:space:]]+INTO|UPDATE|DELETE[[:space:]]+FROM)[[:space:]]+(purchase_orders|purchase_order_lines|purchase_order_history)\\b" src | outside 'src/purchase-orders\.ts' |
  report 13 "a purchase order written outside src/purchase-orders.ts"
canary 13 "UPDATE purchase_orders SET status = 'approved'" src/purchase-orders.ts

# 14. Only src/po-workflow.ts reaches the approval Workflow binding.
search "PO_APPROVALS\\.(create|get|createBatch)" src | outside 'src/po-workflow\.ts' |
  report 14 "the approval Workflow reached outside src/po-workflow.ts"
canary 14 "env\\.PO_APPROVALS\\.create\\(" src/po-workflow.ts

failures=$(wc -l < "$failfile" | tr -d '[:space:]')
if [ "$failures" -gt 0 ]; then
  echo "check-architecture: $failures problem(s). Fix the code, or change the rule in ARCHITECTURE.md in its own reviewed change."
  exit 1
fi
echo "check-architecture: all rules hold (rules 1 to 10 and 12 to 14; rule 11 is covered by tests)."
