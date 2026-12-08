## 1. Implementation
- [x] Define minimal code-execution prompt instruction and `.baton/tools/` header convention (`// tool: name | purpose`).
- [x] Implement code-action parser (fenced TS/JS/Python extraction).
- [x] Implement sandboxed Node 26 TS/JS runner (plus `python3` support) with timeouts and workspace confinement.
- [x] Implement two-tier `ToolsRegistry` (session-scoped tools, `>= 2` verified-use promotion to `.baton/tools/`, LRU/TTL/failure pruning, and top-`K` capped `name|purpose|path` index).
- [x] Implement `spillIfOversized` for output truncation and deduplicated `spill/<step-id>.log` storage.

## 2. Verification
- [x] Verify one-off scripts execute cleanly without adding entries to `.baton/tools/`.
- [x] Verify a session tool promotes after 2 verified runs, fails promotion on non-zero exit, and prunes on failure/LRU/TTL.
- [x] Verify oversized stdout spills to disk with only a bounded preview entering context.
