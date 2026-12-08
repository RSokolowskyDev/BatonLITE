# Design: BatonLITE.app Local Server, Core Loop & Safety (`add-app-server-and-core-loop`)

## Desktop & Local Server Architecture (DSH-style)
```text
BatonLITE.app (Electron Shell)
  └─► Node/TS Local Server (127.0.0.1:<ephemeral-port>)
        ├── HTTP REST + SSE/WS -> Web UI (sessions, live stream, progress ledger, approvals)
        ├── Core Turn Loop + TokenBudgeter + TaskLedger + StallDetector
        ├── ResourcePoolScheduler (dynamic 4k/8k/16k+ subagent workers)
        ├── Sandbox Runner (ptc-runtime-node / Node 24 TS + optional python3)
        └── ~/.baton/logs/<workspace>/<date>/<session-id>/
```
- **No CLI required for normal use:** Launching `BatonLITE.app` boots the authenticated local Node server and renders the Web UI directly in the app window (or browser tab if opened).

## Turn Termination & Bridge Contract
- **Code step:** Assistant output contains a runnable fenced code block (and did not hit `finishReason === 'length'` mid-fence) -> execute via sandbox -> loop continues.
- **Completion:** Assistant emits `FINAL:` (or calls `baton.finish()`) or responds with plain text containing no code block -> turn ends and persists final reply.
- **Host Bridge (`baton.*`):** Sandbox injects async host bindings (`baton.plan`, `baton.done`, `baton.spawn`, `baton.tools`, `baton.finish`) over `ptc-runtime-node` VM/worker channels so scripts never need external tool-call JSON schemas.

## Sandbox & Approval Policy
- **Modes:** `workspace-read` (read-only), `workspace-write` (read/write confined inside workspace root; default), `unrestricted` (explicit opt-in).
- **Approval Gate:** File writes outside workspace root, destructive shell commands, or outbound network access pause execution and push an approval card to the Web UI over WebSocket.
