# Design: Raw-Text Progress Ledger & Two-Stage Stall Guidance (`add-progress-and-stall-guard`)

## Zero-Markdown Progress Format
```text
GOAL: org-scoped RBAC + stripe billing
DONE_PHASE_A(1-5): db schema + migrations|packages/db(9 files)
11|done|stripe checkout backfill|packages/billing/checkout.ts|subagent-1
12|now|idempotent webhook handler|packages/billing/webhook.ts|err: tx deadlock
13|todo|wire billing routes|apps/api/routes/billing.ts
```
- Starts as `1|now|<user goal>` on Turn 1; model may optionally split via `baton.plan([...])`.
- Harness automatically records modified files, exit codes, error signatures, and subagent outcomes after every step.

## Two-Stage Stall Recovery Ladder
- **Stream Guard (immediate):** Aborts streaming early if repeating n-gram loops are detected.
- **Stage 1 (at 2 failed/stalled steps on the same blocker):**
  1. Evict failed retry chatter via a fresh de-poisoned window reset (full trace stays in `events.jsonl`).
  2. Run a 4k diagnostic advisor subagent (or deterministic hint) using only the goal + exact error/diff, and inject `GUIDE:` into the clean window.
- **Stage 2 (after 2 more failed steps following Stage 1):**
  1. Switch to the configured secondary local model or cloud fallback model for recovery, carrying only the clean ledger + `GUIDE:`.
  2. If Stage 2 also fails, pause cleanly and request user input via the UI.

## Runtime reconciliation

The earlier model-switch ladder above is retained as history. For current BatonLITE runtime, [evolve-agent-coordination](../evolve-agent-coordination/specs/subagent-orchestration/spec.md) supersedes automatic escalation: reset and retry on the same selected model, then pause and ask the user. An explicitly selected provider may be used on a later turn.
