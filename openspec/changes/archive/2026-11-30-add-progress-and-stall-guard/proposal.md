# Change: Add Raw-Text Task Progress Ledger and Two-Stage Stall Guidance

> **Supersession Note:** Stage 2 automatic model-switch escalation in this change is **superseded** by `openspec/changes/evolve-agent-coordination/`, which mandates using the same selected model for main and subagents initially and pausing to ask the human when same-model Stage 1 recovery cannot proceed safely. Preserved as a historical record.

## Why
When context resets or tasks span many steps, progress cannot live only in chat history, and markdown checklists waste tokens. Smaller local models also spin on repeated errors inside a poisoned window unless the harness detects the stall and intervenes automatically.

## What Changes
- Maintain a harness-owned, zero-markdown pipe-delimited task progress ledger (`id|status|step|files|note`) seeded from the user task (`1|now|<goal>`, splittable via `baton.plan()`) and auto-updated from execution results.
- Collapse completed earlier phases into summary lines so long projects stay compact in context.
- Detect stalls automatically (repeated error signatures, zero file/task progress, or streaming n-gram repetition).
- Execute a **two-stage recovery ladder**:
  - **After 2 stalled steps:** De-poisoned window reset + targeted guidance injection (or 4k diagnostic advisor hint).
  - **After 2 more failed steps (4 total):** Switch models (swap to an alternate/stronger local model or escalate to a configured cloud fallback), then pause for human input if still blocked.

## Impact
- Affected specs: `progress-and-stall-guard`
