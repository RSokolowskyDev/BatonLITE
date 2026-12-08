## ADDED Requirements

### Requirement: Lock-Free Partitioned Session Storage
The harness SHALL persist every conversation in a workspace/date/session directory with atomic per-session metadata and deduplicated spill references.

#### Scenario: Concurrent sessions log without index corruption
- **WHEN** multiple sessions and subagents run concurrently
- **THEN** each session writes to `<workspace>/<YYYY-MM-DD>/<session-id>/events.jsonl` and updates its own `meta.json` atomically via temp-file rename
- **AND** stores oversized stdout once in `spill/<step-id>.log` and subagent traces in `subagents/<worker-id>.jsonl`.

### Requirement: Fast Session Resume
The harness SHALL reconstruct active session state without replaying full pre-compaction history.

#### Scenario: Resuming a multi-reset session
- **WHEN** a user opens or resumes an existing session
- **THEN** the harness loads `meta.json`, `ledger.txt`, and `events.jsonl` entries after the latest window-reset marker to restore live context and calibration.
