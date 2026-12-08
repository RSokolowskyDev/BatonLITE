# Change: Add Smart Context Estimator, Batching, and Stateless Window Cap

> **Supersession Note:** The `[Static System Prompt] + [Compact State] + [Active Step]` prompt layout and optional LLMLingua framing in this change are **superseded** by `openspec/changes/define-baton-state-and-handoffs/` (six-part baton bundle) and `openspec/changes/evolve-dynamic-context-management/` (dynamic main/subagent policies, no LLMLingua mandate). Preserved as a historical record.

## Why
Local models fail with `CONTEXT_WINDOW_EXCEEDED` when inputs outgrow loaded KV cache, while cloud APIs offer no server-side KV-cache resizing. Providers also vary in whether they report `usage` or hard limits, and large files can overflow even Turn 1.

## What Changes
- Enforce a configurable `targetContextLimit` via stateless `messages[]` resets ("new chat" payloads) while keeping full history on disk.
- Track exact `usage` when returned and fall back to a self-calibrating `charsPerToken` estimator when counts or limits are omitted.
- Subtract explicit `compactionReserve` + `stepMaxTokens` + `safetyMargin` before triggering resets so compaction calls themselves never overflow.
- Handle oversized files/inputs via **lossless file batching** (chunking into small windows/subagents) plus **optional LLMLingua compression** for verbose prose/logs.
- Bound generation via `maxTokens`, budget nudges, and `finishReason === 'length'` truncation recovery.

## Impact
- Affected specs: `context-budget`
