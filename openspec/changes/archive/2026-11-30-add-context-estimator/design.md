# Design: Smart Context Estimator & Window Cap (`add-context-estimator`)

## Token Accounting & Compaction Headroom
- **Primary:** Request `stream_options: { include_usage: true }` and record exact `usage.prompt_tokens`.
- **Fallback:** Estimate pre-flight deltas and unmeasured providers via `Math.ceil(chars / charsPerToken) + perMessageOverhead` (default `3.0` chars/token), recalibrated on every `usage` response.
- **Trigger Threshold:** Reset/compact when `estimatedInput + stepMaxTokens + safetyMargin + compactionReserve > targetContextLimit`.
- **Cache-Pinned Layout:** Keep `[Static System Prompt]` byte-identical at index 0 for cloud prefix-cache hits.

## Oversized File & Input Handling
- **Lossless File Batching (Primary for code):** When an input file or file set exceeds the available window slice, chunk by line/symbol boundaries into `4k`–`8k` batches and map-reduce across scripts or parallel subagents.
- **Optional LLMLingua Sidecar (Prose/Logs only):** If configured, invoke an optional local LLMLingua compressor on verbose natural-language docs or logs—never on editable source code syntax.
