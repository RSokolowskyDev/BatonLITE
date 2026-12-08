## ADDED Requirements

### Requirement: Desktop App and Local Server
The application SHALL launch via `BatonLITE.app`, which starts (or restarts, to load current code) a loopback-only Node server hosting the agent runtime and Web UI, and lists existing sessions from their `meta.json` files.

#### Scenario: User opens BatonLITE.app
- **WHEN** `BatonLITE.app` starts
- **THEN** it ensures the local server is running on loopback, opens the Web UI, and lists existing sessions.

### Requirement: Turn Loop Termination With Explicit Tools
The turn loop SHALL execute model tool calls through the six explicit tools and SHALL end a turn when the model replies without a tool call (optionally prefixed `FINAL:`), pauses for the user, is cancelled, or encounters an unrecoverable error. Neither main turns nor subagents SHALL stop solely because they reached a fixed step count.

#### Scenario: Tool call vs final reply
- **WHEN** the model returns tool calls
- **THEN** the loop executes them, updates the ledger and stall detector, and continues
- **WHEN** the model replies without a tool call
- **THEN** the turn completes and the reply is shown in the Web UI.

### Requirement: Host-to-Script Bridge
`exec_ts` scripts SHALL have async `baton.*` bindings (plan, done, spawn, readWindow, search, batchFile, tools, saveTool, runTool, finish) that call back into the harness.

#### Scenario: Script spawns a subagent
- **WHEN** a script calls `await baton.spawn({...})`
- **THEN** the harness dispatches a subagent through the shared resource scheduler and resolves its structured outcome to the script.

### Requirement: Workspace Sandbox and Approval Gate
The runtime SHALL enforce the configured sandbox policy and request Web UI approval before privileged actions such as writes or paths outside the workspace.

#### Scenario: Write outside workspace
- **WHEN** a tool in `workspace-write` mode targets a path outside the workspace
- **THEN** the action is blocked until the user approves it in the Web UI.

### Requirement: Usage Tracking With Calibrated Fallback
The harness SHALL treat provider `usage` counts as primary truth and otherwise estimate tokens with a self-calibrating chars-per-token ratio plus per-message overhead, recalibrating whenever exact prompt counts are observed.

#### Scenario: Provider omits usage
- **WHEN** a provider omits `usage`
- **THEN** the harness estimates with the calibrated ratio and recalibrates when counts arrive.

### Requirement: Lossless Oversized File Batching
The harness SHALL split oversized files into line-bounded batches that fit a requested token size without losing content.

#### Scenario: Large file exceeds remaining room
- **WHEN** a file is larger than the remaining room
- **THEN** `baton.batchFile` returns contiguous line ranges covering the whole file for sequential or subagent processing.

### Requirement: Lock-Free Session Logging and Resume
Each session SHALL be stored in its own directory with an atomically written `meta.json`, append-only `events.jsonl` and `ledger.txt`, oversized output in `spill/`, and subagent traces in `subagents/<worker-id>.jsonl`. Resuming SHALL load metadata, the ledger, and events after the latest window reset.

#### Scenario: Concurrent sessions
- **WHEN** several sessions and subagents run at once
- **THEN** each writes only its own files and `meta.json` is replaced atomically.

### Requirement: Subagent Failure and Recursion Containment
The harness SHALL contain subagent errors, timeouts, and nested spawning beyond `maxDepth`, returning structured `failed` or `partial` outcomes without crashing the parent.

#### Scenario: Recursion limit
- **WHEN** a subagent tries to spawn beyond `maxDepth`
- **THEN** the call is rejected with a structured `failed` outcome.

### Requirement: Zero-Markdown Progress Ledger
The harness SHALL keep task progress as raw pipe-delimited text (`id|status|step|files|note`), updated automatically from step outcomes, rolling completed phases into summary lines.

#### Scenario: Multi-step task
- **WHEN** a task runs across steps and subagents
- **THEN** the ledger updates automatically without markdown.

### Requirement: Same-Model Stall Recovery and Stream Loop Abort
The harness SHALL detect stalls (repeated error signatures or zero progress). Stage 1 SHALL reset the window with harness-generated guidance using the same model. Stage 2 SHALL pause and ask the user; it SHALL NOT switch models automatically. A stream emitting repeating n-gram loops SHALL be aborted early.

#### Scenario: Repeated failures
- **WHEN** steps keep failing with the same signature after Stage 1
- **THEN** the turn pauses with an explanation and the same model remains selected.

### Requirement: Ephemeral-First Tooling With Promotion and Pruning
One-off scripts SHALL run ephemerally; verified helpers SHALL be promoted to `<repo>/.baton/tools/` after `toolPromotionUses` successful uses; failing, stale (`toolTtlDays`), or excess (`maxProjectTools`) tools SHALL be pruned; prompts index at most `maxIndexedTools` entries.

#### Scenario: Tool promotion
- **WHEN** a session tool succeeds `toolPromotionUses` times
- **THEN** it is promoted and indexed as `name|purpose|path`.

### Requirement: Output Spilling
Execution output larger than `maxInlineOutputChars` SHALL be written once to `spill/` and only a bounded head/tail preview plus the path returned to the model.

#### Scenario: Oversized stdout
- **WHEN** output exceeds the inline limit
- **THEN** the full text is in `spill/<step-id>.log` and the model sees a preview and the path.

### Requirement: Release Outgoing Local Runtime Memory
When the user selects a different runtime or a cloud provider, BatonLITE SHALL wait for active work to drain before releasing outgoing local runtimes that it started. It SHALL release those runtimes before warming a new local runtime and SHALL leave independently started runtimes alone.

#### Scenario: Switch from oMLX to another provider
- **WHEN** the user selects LM Studio or a cloud provider while BatonLITE owns the oMLX runtime
- **THEN** BatonLITE waits for active work to drain and stops oMLX before warming the selected provider.

#### Scenario: Switch away from LM Studio
- **WHEN** the user switches away from a BatonLITE-managed LM Studio runtime
- **THEN** BatonLITE unloads the models before stopping the LM Studio API server.
