## ADDED Requirements

### Requirement: Zero-Markdown Automatic Task Progress Ledger
The harness SHALL track user-task progress in a compact non-markdown plain-text format updated automatically from step outcomes and rolling up completed phases.

#### Scenario: Multi-step task updates automatically without markdown
- **WHEN** a task executes across multiple steps and subagents
- **THEN** the harness formats the ledger as raw pipe-delimited text without markdown syntax, rolls completed phases into summary lines, and automatically updates files touched and error notes.

### Requirement: Two-Stage Stall Detection and Recovery Ladder
The harness SHALL detect stalled loops and escalate automatically from guidance/reset at 2 failures to model switching after 2 additional failures.

#### Scenario: Stage 1 intervention after 2 consecutive stalls
- **WHEN** 2 consecutive steps fail with the same error signature or zero file/task progress
- **THEN** the harness performs a de-poisoned window reset and injects targeted guidance (from deterministic rules or a 4k diagnostic advisor subagent).

#### Scenario: Stage 2 model switch after 2 more failures
- **WHEN** 2 additional steps fail on the same task after Stage 1 guidance
- **THEN** the harness switches to the configured alternate local or cloud fallback model (and pauses for user guidance if that model also stalls).

#### Scenario: Stream token-loop degeneration
- **WHEN** an active model stream emits repeating n-gram loops beyond threshold
- **THEN** the harness aborts the stream immediately before reaching `maxTokens`.
