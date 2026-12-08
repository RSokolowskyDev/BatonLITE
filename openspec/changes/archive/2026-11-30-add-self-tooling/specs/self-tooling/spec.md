## ADDED Requirements

### Requirement: Ephemeral-First Code Execution
The harness SHALL execute model-written TypeScript/Node scripts (and optional Python scripts) ephemerally by default without cluttering `.baton/tools/`.

#### Scenario: One-off script runs and cleans up
- **WHEN** the model emits a one-off script block
- **THEN** the harness executes it in the workspace sandbox, records it in `events.jsonl`, removes the temporary script file, and leaves `.baton/tools/` unchanged.

### Requirement: Reuse-Promoted and Self-Pruning Project Tool Library
The harness SHALL maintain session-scoped helpers, promote verified helpers to `<repo>/.baton/tools/` upon reuse, and automatically prune stale or broken tools.

#### Scenario: Verified tool promotes on second use
- **WHEN** a session-scoped tool passes (`exitCode === 0`) and reaches `toolPromotionUses` (default `2`)
- **THEN** the harness promotes it into `<repo>/.baton/tools/` and surfaces up to `maxIndexedTools` `name|purpose|path` entries in prompts.

#### Scenario: Broken or stale tool is pruned automatically
- **WHEN** a promoted tool fails execution (`exitCode !== 0`), exceeds `toolTtlDays`, or exceeds `maxProjectTools`
- **THEN** the harness removes it from the active project library so broken/unused tools do not accumulate.

### Requirement: Output Spilling
The harness SHALL write oversized execution output once to disk and return only a bounded preview.

#### Scenario: Script produces oversized stdout
- **WHEN** stdout exceeds `maxInlineOutputChars`
- **THEN** the harness stores full output in `spill/<step-id>.log` and returns a head/tail preview plus the spill path.
