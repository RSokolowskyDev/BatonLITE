# Proposal: Establish Core Harness Baseline

## Why
Six earlier changes (add-app-server-and-core-loop, add-context-estimator, add-conversation-logging, add-dynamic-subagents, add-progress-and-stall-guard, add-self-tooling) mixed still-valid core behavior with requirements that the four newer changes superseded (fenced-code-only execution, fixed tiers, minimal prefill, model-switch escalation, fixed per-step caps, LLMLingua). Keeping both made the spec contradictory. This change restates ONLY the still-valid core requirements in the authoritative form so the old changes can be deleted.

## What Changes
- Restate, without the superseded parts: desktop app + local server; turn loop termination with the six explicit tools; baton.* script bridge; sandbox approval gate; exact usage tracking with calibrated fallback; lossless file batching; lock-free session logging and resume; subagent failure/recursion containment; zero-markdown progress ledger; same-model Stage 1 stall recovery and stream-loop abort; ephemeral-first tooling with promotion/pruning; output spilling.
- Delete the six earlier change folders after this baseline and the four newer changes are verified to cover every surviving behavior.

## Capabilities
- New: core-harness

## Impact
- Authoritative set after this change: establish-core-harness-baseline, define-baton-state-and-handoffs, evolve-dynamic-context-management, evolve-agent-coordination, add-embedded-visual-artifacts.
