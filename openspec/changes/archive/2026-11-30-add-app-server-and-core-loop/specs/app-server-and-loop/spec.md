## ADDED Requirements

### Requirement: Desktop App Local Server Entrypoint
The application SHALL launch via `BatonLITE.app`, starting a local TypeScript/Node HTTP/WebSocket/SSE server that hosts the agent runtime and Web UI.

#### Scenario: User opens BatonLITE.app
- **WHEN** `BatonLITE.app` starts
- **THEN** it spawns the local Node server on loopback, loads the Web UI, and lists existing sessions from `~/.baton/logs/` via `meta.json`.

### Requirement: Core Turn Loop and Termination Contract
The local server SHALL drive the stateless loop and distinguish intermediate script steps from final answers and user prompts.

#### Scenario: Script execution vs. final response
- **WHEN** the assistant streams a complete fenced code block
- **THEN** the loop executes it in the sandbox, updates `TaskLedger`, checks `StallDetector`, and continues;
- **WHEN** the assistant calls `baton.finish()` or emits a `FINAL:` / non-code response
- **THEN** the turn completes and streams the final answer to the Web UI.

### Requirement: Host-to-Script Bridge
The sandbox runtime SHALL expose async `baton.*` bindings to executed scripts without requiring JSON tool schemas.

#### Scenario: Script calls baton.spawn or baton.plan
- **WHEN** an executed script calls `await baton.plan(...)` or `await baton.spawn(...)`
- **THEN** the host bridge updates `TaskLedger` or dispatches the subagent via `ResourcePoolScheduler` and resolves the result back to the script.

### Requirement: Workspace Sandbox and UI Approval Gate
The runtime SHALL enforce configured filesystem/network policies and request Web UI confirmation for privileged actions.

#### Scenario: Script attempts write outside workspace root
- **WHEN** running in `workspace-write` mode and a script attempts to write outside the active workspace directory
- **THEN** the sandbox blocks or pauses the operation and emits an approval prompt to the Web UI before proceeding.
