## 1. Implementation
- [x] Implement workspace-slug + date + session-id folder layout under `~/.baton/logs/`.
- [x] Implement atomic temp-file + rename `meta.json` writer and directory-scan session lister.
- [x] Implement append-only `events.jsonl` and `ledger.txt` snapshot writers with `window_reset` markers.
- [x] Integrate deduplicated `spill/<step-id>.log` references and linked `subagents/<worker-id>.jsonl` files.
- [x] Implement fast session resume loader restoring `charsPerToken`, `ledger.txt`, and post-reset active turns.

## 2. Verification
- [x] Verify 8 concurrent sessions write atomic `meta.json` without torn JSON or lock errors.
- [x] Verify resuming a multi-reset session restores exact active state without replaying pre-reset turns.
