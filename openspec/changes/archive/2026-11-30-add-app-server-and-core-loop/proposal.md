# Change: Add BatonLITE.app Local Server, Core Loop, and Sandbox Boundary

> **Supersession Note:** The fenced-code-only / no-JSON-schema tool contract in this change is **superseded** by `openspec/changes/add-embedded-visual-artifacts/`, which establishes the authoritative six-tool model-facing surface (`read`, `write`, `edit`, `bash`, `exec_ts`, `render_artifact`). Preserved as a historical record.

## Why
BatonLITE needs to operate like DSH—launched via `BatonLITE.app` running a local HTTP/WebSocket/SSE server and Web UI rather than CLI-only—and the five core capabilities need a shared entrypoint, configuration schema, `baton.*` host-to-script bridge, turn termination contract, and sandbox permission gate to be buildable end-to-end.

## What Changes
- Add **`BatonLITE.app`** Electron desktop shell that spawns the TypeScript/Node local server and opens the Web UI (with local-only and cloud provider support).
- Define the provider & runtime config schema (`baseUrl`, `apiKey`, `model`, `fallbackModel`, `targetContextLimit`, `totalConcurrentContextBudget`, `sandboxPolicy`).
- Define the main turn loop and termination contract (fenced script step vs. `FINAL:` / non-code reply vs. user clarification pause).
- Define the **`baton.*` host-to-script bridge** (in-process VM / worker async bindings adapted from DSH `ptc-runtime-node`) exposing `baton.plan()`, `baton.done()`, `baton.spawn()`, `baton.tools()`, and `baton.finish()`.
- Add workspace-scoped sandbox enforcement and UI approval prompts for destructive shell, outside-workspace writes, or network requests.

## Impact
- Affected specs: `app-server-and-loop`
