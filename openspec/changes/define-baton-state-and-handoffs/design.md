# Design: Baton State and Handoffs (`define-baton-state-and-handoffs`)

## Six-Part Baton Bundle
A task starts with an immutable checkpoint. Each accepted update appends a new checkpoint rather than editing the prior one. The canonical goal version changes only on user goal changes; the checkpoint revision also changes for other accepted updates.

1. **Foundation** — stable system instructions, the immutable original request, and the current canonical goal with its own version.
2. **Current state** — verified facts with evidence references and explicitly labeled assumptions; surface drift on handoff.
3. **Checklist ledger** — ordered items with status and owner; completed items are retained.
4. **Agent assignment** — agent and parent identifiers, scoped task, permitted actions or targets, and expected deliverable.
5. **Bounded recent context** — verbatim recent conversation and tool results, within the active budget.
6. **Inspectable history references** — stable pointers into durable, uncompacted records, including omitted material.

A user restatement is retained as a new history event, not a replacement for the captured original. Agents check both the assignment's checkpoint revision and the current goal version before starting new work.

## Verbatim Original Request Handling
- Default: the agent receives the full verbatim original request.
- If it cannot fit within context limits, the harness never silently truncates it. The agent is explicitly told what was omitted (e.g., first N bytes / middle / tail) and given a reference to retrieve the omitted portion from full history.
- Unresolved giant inputs that still cannot be delivered are recorded explicitly as unresolved rather than dropped silently.

## Handoff & Update Rules
- Proposals name their base checkpoint revision and the fields they change. If a touched field changed since that revision, reject the stale proposal or record an explicit conflict and its resolution before merging. Restoring an old checkpoint creates a new revision; it does not erase intervening history or silently reinstate an old goal.
- Every accepted update is appended to durable history with a meaningful checkpoint so a previous baton version can be restored.
- System instructions remain stable across handoffs; only the baton bundle changes. Shared prefix optimization is not guaranteed — each agent's context is assembled from the baton, not assumed to share a prefix with the previous agent.
- Related context/agent changes (e.g., subagent context tiers, window resets, prompt slices) are coordinated with the baton version so handoffs stay consistent.

## What This Change Does Not Include
No app/runtime code. This change is specification only: proposal, design, tasks, and the baton-state spec.
