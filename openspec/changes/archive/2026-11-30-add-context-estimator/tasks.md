## 1. Implementation
- [x] Implement stateless OpenAI-compatible streaming client with `include_usage: true`.
- [x] Implement `TokenBudgeter` (exact `usage` primary + self-calibrating `charsPerToken` fallback + `compactionReserve` trigger).
- [x] Implement dynamic `maxTokens` clamping and `finishReason === 'length'` truncation recovery.
- [x] Implement stateless "new chat" window reset builder preserving byte-identical system prefix.
- [x] Implement lossless line-based file batching helper and optional LLMLingua prose/log compression hook.

## 2. Verification
- [x] Verify `TokenBudgeter` calibrates from `usage`, triggers compaction with `compactionReserve`, and batches oversized files losslessly.
- [ ] Run a multi-step task at 8k/16k against live LM Studio without `CONTEXT_WINDOW_EXCEEDED`.
