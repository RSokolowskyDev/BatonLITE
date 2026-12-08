# Change: Add Two-Tier Ephemeral and Self-Pruning Project Tool Library

## Why
Injecting 25–40 predefined JSON tool schemas into every turn overflows small local context windows and degrades model attention. Saving every one-off script permanently would recreate tool bloat, while wiping everything every turn loses useful project shortcuts.

## What Changes
- Run one-off per-step scripts **ephemerally** (logged to `events.jsonl`, deleted after step).
- Keep task helpers scoped to the **session** (`<sessionDir>/tools/`) until session close.
- **Promote** verified tools (`exitCode === 0`) to `<repo>/.baton/tools/` only after `>= 2` uses (or explicit pin).
- **Auto-prune** project tools via LRU cap (`maxProjectTools`, default `8`), TTL (`toolTtlDays`, default `14`), and automatic removal on execution failure.
- Cap the prompt's `TOOLS:` raw index to `maxIndexedTools` (`name|purpose|path`).

## Impact
- Affected specs: `self-tooling`
