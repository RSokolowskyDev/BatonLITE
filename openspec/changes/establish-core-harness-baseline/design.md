# Design: Core Harness Baseline

## Context
Reconciliation of the earlier six changes against the four newer authoritative changes. Each earlier requirement was classified as (a) still valid and only specified in the old change -> restated here, (b) superseded -> dropped, or (c) already covered by a newer change -> dropped.

## Superseded (not restated)
- Fenced-code-block execution without JSON tool schemas -> six explicit tools (add-embedded-visual-artifacts).
- `[Static System Prompt] + [Compact State] + [Active Step]` layout -> six-part baton (define-baton-state-and-handoffs).
- Fixed `stepMaxTokens` per-step cap and `4k` tiers -> reply uses remaining room; arbitrary adjustable ceilings (evolve-dynamic-context-management).
- Minimal 4-part subagent prefill -> six-part baton.
- Stage 2 automatic model switch and 4k diagnostic advisor -> same-model recovery; pause and ask the user (evolve-agent-coordination).
- Optional LLMLingua compression -> no mandate; removed from code.

## Decisions
- Logs live under the BatonLITE home (`.baton-data` or `~/.baton`, or `BATON_HOME`) at `logs/<workspace-slug>/<YYYY-MM-DD>/<session-id>/`.
- Tests must never write the user's real config or logs (they run with an isolated `BATON_HOME`).
