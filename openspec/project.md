# BatonLITE

## Overview

BatonLITE is a desktop-hosted assistant for software engineering, research, visual explanations, mockups, and general knowledge work. It aims to complete tasks correctly and promptly with appropriate resource use. Cloud providers and connected accounts are the primary expected use, with local Apple Silicon inference through oMLX also supported. Existing behavior and proposed changes must be distinguished: the proposals in `openspec/changes/` are not evidence of implementation.

## Target architecture

- **Six model-facing tools:** four Pi tools, a TypeScript executor, and a dedicated embedded-artifact renderer. The renderer operates under an isolation boundary distinct from executor permissions.
- **A complete baton bundle:** stable instructions and original request, canonical goal, current state, task checklist, agent assignment, bounded recent context, and evidence/history references. The harness manages checkpoint updates; full history remains inspectable outside active context.
- **Dynamic context:** main-agent maximum of 16–32K (32K for coding models when feasible), dynamically chosen per-agent budgets, measured usage where available and estimates otherwise, proactive compaction, and no fixed per-reply cap: a reply may use all remaining room, and a subagent that needs more grows from the shared pool, then compacts, then escalates. These are policies to validate rather than claims about memory allocation.
- **Harness-first coordination:** the harness handles bookkeeping, scheduling, routing, logging and safe lifecycle mechanics where practical. Agents handle interpretation and judgment. Main and subagents use the same selected model initially.
- **Observable and steerable agents:** compact progress, a current checklist, durable separate history, and user controls to stop or redirect agents. Material or ambiguous goal changes pause the pool pending resolution.
- **Embedded visuals:** sandboxed artifacts can support mockups, explanations and decision aids without requiring personal-service integrations.

## Deferred and validation work

Deferred: mixed-model agents, a separate small decision model, user tuning sliders for quality/speed/resources, and a rich detailed trajectory viewer. Full history must remain inspectable before that viewer exists.

Validate before relying on: oMLX allocation, prefix reuse and SSD behavior for actual models; cloud provider limits, usage reporting and caching; optimal verbatim-tail and compaction policies; loop detection and resource budgets. Five versus six tools is resolved in favor of six.

## Authoritative changes

The active, authoritative changes are `establish-core-harness-baseline`, `define-baton-state-and-handoffs`, `evolve-dynamic-context-management`, `evolve-agent-coordination`, and `add-embedded-visual-artifacts`.

The six earlier changes were archived under `openspec/changes/archive/2026-11-30-*` with `--skip-specs`, so their superseded requirements were not merged into `openspec/specs/`. Their still-valid behavior is restated in `establish-core-harness-baseline`. Superseded and removed: fenced-code-only execution, fixed context tiers, a fixed per-reply token cap (`stepMaxTokens`), minimal subagent prefill, automatic model-switch stall recovery and the diagnostic advisor, and LLMLingua compression.

## Research reference: bounded working context

Peter Belcak et al., *You don't need long context*, arXiv:2611.05306v1: https://arxiv.org/pdf/2611.05306 . Sections 2.4.1 and 2.4.2 describe compaction and selective input reading. The tested 32K limit / 24K compaction threshold is one operating point, not a universal optimum or a recommendation for four parallel workers.
