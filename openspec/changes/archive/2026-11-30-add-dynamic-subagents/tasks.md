## 1. Implementation
- [x] Implement `baton.spawn({ task, files, facts })` bridge binding and worker runner.
- [x] Implement tailored prefill assembler (worker prompt + filtered `.baton/tools/` subset + file line slices + dependency facts).
- [x] Implement dynamic `ResourcePoolScheduler` (no hardcoded concurrency cap; allocates `4k`/`8k`/`16k`+ tiers against available budget).
- [x] Enforce `maxDepth` recursion guard and timeout/abort handling returning `{ status, summary, filesChanged, spillPaths }`.

## 2. Verification
- [x] Verify 8 small-context subtasks (`4k` each) pack concurrently inside a `32k` pool without a hardcoded count limit.
- [x] Verify subagent execution returns structured outcomes while isolating worker traces.
