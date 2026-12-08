# Design: Lock-Free Conversation Logging & Resume (`add-conversation-logging`)

## Directory Layout
```text
~/.baton/logs/
  <workspace-slug>/<YYYY-MM-DD>/<session-id>/
    meta.json                          # atomic temp+rename summary (id, workspace, goal, status, tokens, charsPerToken)
    events.jsonl                       # append-only raw events (messages, scripts, usage, reset markers)
    ledger.txt                         # latest raw task progress snapshot
    spill/<step-id>.log                # oversized stdout/stderr stored once by reference
    subagents/<worker-id>.jsonl        # isolated worker trace linked to parent step id
```

## Concurrency & Resume Rules
- **Zero lock contention:** Each session owns only its own folder and updates `meta.json` via atomic write-temp + rename, so 8+ concurrent workers or sessions never interleave writes.
- **No inline bloat:** `events.jsonl` records `{ spillPath, bytes, lines, preview }` instead of duplicating large blobs.
- **Fast Resume:** Loading a session reads `meta.json` (model, tier, `charsPerToken` calibration), `ledger.txt`, and replays only events after the last `window_reset` marker in `events.jsonl`.
