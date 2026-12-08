# Design: Resource-Dynamic Subagent Deployment (`add-dynamic-subagents`)

## Tailored Prefill Assembly
- Invoked via `baton.spawn({ task, files, facts })` or batch map-reduce.
- Packages only:
  1. Minimal worker instruction (~170 tokens).
  2. Filtered subset of `.baton/tools/` relevant to the subtask.
  3. Subtask goal + 1-line dependency facts + exact requested file line slices.

## Dynamic Resource-Budget Scheduler (No Fixed Max)
- Configured with a resource pool (e.g., `totalContextBudget` / available RAM headroom locally, or rate-limit pool in cloud) rather than a fixed instance count.
- For each queued subtask, `TokenBudgeter` computes `prefillEstimate + stepMaxTokens + safetyMargin` and selects the smallest sufficient tier (`4k`, `8k`, `16k`, ...).
- Scheduler runs as many workers concurrently as fit the remaining pool—for example **8 × 4k** workers, **2 × 16k** workers, or **1 × 16k + 4 × 4k** mixed.
- Depth guard (`maxDepth`, default `2`) prevents runaway nested spawning; worker timeout/crash returns `{ status: 'failed' | 'partial', error, filesChanged, spillPaths }`.
