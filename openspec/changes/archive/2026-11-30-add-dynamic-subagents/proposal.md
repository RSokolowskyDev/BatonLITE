# Change: Add Resource-Dynamic Subagent Deployment

> **Supersession Note:** Fixed-tier-only allocation (e.g. `4k` tiers) and minimal 4-part subagent prefill in this change are **superseded** by `openspec/changes/evolve-dynamic-context-management/` (arbitrary per-agent token ceilings) and `openspec/changes/define-baton-state-and-handoffs/` (six-part baton bundle). Preserved as a historical record.

## Why
Passing a parent agent's full history into subagents wastes RAM locally and inflates cost/latency in the cloud. Hardcoding a static concurrency cap (like 2 or 4) also leaves capacity idle when subtasks only need 4k windows—if 8×4k instances fit available memory/budget, the harness should pack all 8 dynamically.

## What Changes
- Add subagent spawning ("passing the baton") with minimal tailored prefill (`[Worker Prompt] + [Filtered Tools] + [Subtask Brief] + [Referenced Slices]`).
- Replace hardcoded concurrency limits with a **resource-budget scheduler** that dynamically chooses both concurrency and per-worker context tier (`4k` / `8k` / `16k`+) based on subtask size and available pool budget.
- Isolate worker turns from parent history and handle timeouts/failures cleanly via structured partial outcomes.
- Enforce a cycle/recursion depth guard so child workers cannot fork-bomb the pool.

## Impact
- Affected specs: `subagent-orchestration`
