# Design: Two-Tier Self-Tooling Lifecycle (`add-self-tooling`)

## Tool Lifecycle Tiers
1. **Ephemeral (default):** Step scripts run in `tmp/` and are deleted immediately; raw source remains in `events.jsonl`.
2. **Session-Scoped (`<sessionDir>/tools/`):** Reusable helpers saved during a session live for that session and are cleaned up on session completion.
3. **Project-Promoted (`<repo>/.baton/tools/`):** Tracked in `.baton/tools/manifest.json` (`uses`, `lastUsedAt`, `lastExitCode`, `pinned`).
   - **Promote:** Moves from session-scoped to project-local once verified (`exitCode === 0`) and `uses >= toolPromotionUses` (default `2`) or `pinned: true`.
   - **Auto-Prune:** Removes entries failing on subsequent runs (`exitCode !== 0`, unless pinned), older than `toolTtlDays` (default `14`), or exceeding `maxProjectTools` (default `8`, LRU eviction).

## Capped Raw Prompt Index
- Prompt injects at most `maxIndexedTools` (default `6`) compact `name|purpose|path` lines ranked by relevance and recency.
- Oversized stdout/stderr spills once to `spill/<step-id>.log` with head/tail preview.
