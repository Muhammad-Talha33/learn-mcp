## Before and after

Changes made after a run, and the prompts rerun to check them. This section is copied from
`evals/changes.md` into `results.md` on every run.

| Date | Change | Prompt | Before | After |
| --- | --- | --- | --- | --- |
| 2026-12-10 | Eval system prompt now gives today's date (Claude and ChatGPT always do). Harness only. | E19 "Which five customers spent the most this year?" | Part 1: FAIL, `list_orders` (page_size 1) first, to find the date. Part 2: pass, `get_sales_summary`. | Part 1: pass, `get_sales_summary`. Part 2: pass, `get_sales_summary`. |
| 2026-12-10 | Descriptions: `describe_schema` is for what the database holds (tables, columns, keys); `compare_designs` is for why it is designed that way (normal forms, anomalies, trade-offs). Each points to the other. Expected answer unchanged. | E20 "Why is the sales data split into customers, orders and order lines…?" | Part 1: FAIL, `describe_schema`, then all four `compare_designs`. Part 2: FAIL, `describe_schema`. | Part 1: pass, `compare_designs`. Part 2: pass, `compare_designs`. |
| 2026-12-10 | Check after the description change above: E18 expects `describe_schema`, whose description changed. | E18 "What tables are in the sales database and how are they related?" | Pass in both parts (`describe_schema`), recorded before the change. | Pass in both parts (`describe_schema`). Cost $0.134 (part 1 $0.081, part 2 $0.053): a single prompt pays the full cache write. |

Rerun cost: $0.158 (part 1 $0.087, part 2 $0.071), mostly the cache write for the new
tool definitions. Server redeployed as version 1322ee07 before the rerun.
