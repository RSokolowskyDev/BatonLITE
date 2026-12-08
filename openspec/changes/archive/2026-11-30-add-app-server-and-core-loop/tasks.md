## 1. Implementation
- [x] Scaffold TypeScript/Node workspace and `BatonLITE.app` Electron/macOS shell launching the local HTTP/WS/SSE server (without Cordis).
- [x] Implement config schema and settings UI (`baseUrl`, `apiKey`, `model`, `fallbackModel`, `targetContextLimit`, `totalConcurrentContextBudget`, `sandboxPolicy`).
- [x] Implement core turn loop with `FINAL:` / no-code termination contract and streaming SSE events to Web UI.
- [x] Implement `baton.*` host bridge (`plan`, `done`, `spawn`, `tools`, `saveTool`, `finish`, `requestApproval`) inside the sandbox runner.
- [x] Implement `workspace-read` / `workspace-write` confinement and Web UI approval flow for privileged operations.
- [x] Build minimal Web UI (session sidebar from `meta.json`, live stream, raw progress ledger view, approval cards).

## 2. Verification
- [x] Verify end-to-end server loop, Web UI serving, and health endpoint against a mock OpenAI-compatible SSE provider.
- [x] Verify outside-workspace write triggers the approval gate and honors reject/approve decisions.
- [x] Verify `baton.plan()`, `baton.spawn()`, and `baton.finish()` resolve cleanly across the host bridge.
- [ ] Launch `BatonLITE.app` manually against live LM Studio (`16k` cap) on a multi-step repo task.
