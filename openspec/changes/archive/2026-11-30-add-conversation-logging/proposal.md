# Change: Add Lock-Free Partitioned Conversation Logging and Resume

## Why
Window resets and subagents decouple live prompts from full conversation history, so the harness needs durable, organized on-disk logs of every conversation without duplicating huge build/test outputs inline or corrupting a shared index file when 8+ concurrent sessions/workers run simultaneously.

## What Changes
- Organize conversation logs under `~/.baton/logs/<workspace-slug>/<YYYY-MM-DD>/<session-id>/`.
- Replace a shared append-only `index.jsonl` with a lock-free per-session **`meta.json`** written atomically via temp-file + rename.
- Store compact append-only `events.jsonl` and `ledger.txt` per session, offloading oversized outputs once into `spill/<step-id>.log` by reference.
- Store subagent traces separately in `subagents/<worker-id>.jsonl` linked to parent step ID.
- Support fast session resume by loading `meta.json`, `ledger.txt`, and only the `events.jsonl` tail since the last window reset.

## Impact
- Affected specs: `conversation-logging`
