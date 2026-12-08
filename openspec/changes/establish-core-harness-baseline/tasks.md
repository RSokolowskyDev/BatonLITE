## 1. Specification
- [x] Restate still-valid core requirements from the six earlier changes without superseded parts.
- [x] Classify every earlier requirement as restated, superseded, or covered by a newer change (design.md).

## 2. Runtime Verification
- [x] App launches local server and UI; sessions listed from meta.json (integration-e2e tests).
- [x] Turn ends on FINAL / non-tool reply; tools run via the six explicit tools (pi-tools tests).
- [x] baton.* bridge (plan, spawn, readWindow, search, batchFile, tools, saveTool, runTool) works from exec_ts (pi-tools, dynamic-budget tests).
- [x] Outside-workspace actions require approval (integration-e2e sandbox test).
- [x] Usage tracking calibrates chars/token (token-budget tests).
- [x] Lossless file batching (token-budget tests).
- [x] Atomic meta.json, events.jsonl, spill, subagent traces, resume (progress-and-logging tests).
- [x] Recursion depth guard and structured failed/partial outcomes (pi-tools, worker-pool tests).
- [x] Pipe-delimited ledger and same-model Stage 1 / pause at Stage 2 (progress-and-logging, integration-e2e tests).
- [x] Ephemeral scripts, promotion after reuse, pruning, output spilling (tools-and-spill tests).
