# Change: Evolve Dynamic Context Management

## Why
The existing estimator, context limits, and compaction machinery provide a starting point, but the new design requires task-specific adjustable budgets, provider-aware resource management, and coordination with durable baton state. Existing logging provides a foundation for retaining loop evidence; the new recovery workflow must integrate with it.

## What Changes
- Define dynamic **main** max context policy: initial 16K–32K range, coding model default 32K when feasible, estimates initial and adjustable, with exact actual vs maximum accounting when `usage` is available and estimator/tokenizer fallback otherwise.
- Proposed local working budget: start the tested oQ3e profile at a 12,288-token soft working budget and grow on demand up to a 32,768-token main ceiling, subject to actual engine limits. No padding or model reload. This leaves the general main-ceiling policy intact.
- Proposed local assignment-aware compaction: use 24K and 28K as assignment-aware checks, not automatic resets. Finish if the remaining work fits; otherwise rebuild around the smallest sufficient input for the next action, ideally below 8K when safe, with no fixed floor or cap beyond the effective window. Keep the raw history and evidence retrievable.
- Replace fixed-tier-only subagent limits with task-specific arbitrary token ceilings (e.g., 7370), estimable initially and adjustable at runtime, per subagent.
- Track **output reserve** and **compaction reserve** explicitly so generation and compaction calls themselves never overflow; enforce total workload and concurrency resource limits across all active workers.
- Prefer local telemetry when available; fall back to cloud `usage` counts or a tokenizer estimate when local data is absent.
- Compact proactively: bound a rolling recent raw tail (experimental), support loop recovery with durable history, and make no claims that SSD evidence diagnoses loops.
- Declare provider/model limit conflicts explicitly; support oMLX prefix sharing / SSD cache and memory actuals only as benchmark-required, cloud primary with local support.
- Deferred experiments preserve verbatim-vs-compaction comparison; no LLMLingua mandate; no app code changes.
- Leave runtime verification and deferred experiments unchecked; acknowledge that this modifies the earlier `add-context-estimator` spec without claiming its baseline archived.

## Impact
- Affected specs: `context-budget`
