# Change: Define Baton State and Handoffs (`define-baton-state-and-handoffs`)

## Why
BatonLITE's "passing the baton" model hands work between agents and across window resets, but there is no durable, versioned, shared baton bundle describing what an incoming agent receives, what changed since the last agent, what state is verified versus assumed, and who owns the task next. Each handoff risks silent truncation, lost original intent, duplicate work, or ambiguous assignment.

## What Changes
- Define a six-part baton bundle written immutably on task creation and versioned when the user changes the goal:
  1. **Foundation** — stable system instructions, the immutable original request, and the current canonical goal with its own version.
  2. **Current state** — verified facts with evidence references and explicitly labeled assumptions; surface drift on handoff.
  3. **Checklist ledger** — ordered items with status and owner; completed items are retained.
  4. **Agent assignment** — agent and parent identifiers, scoped task, permitted actions or targets, and expected deliverable.
  5. **Bounded recent context** — verbatim recent conversation and tool results, within the active budget.
  6. **Inspectable history references** — stable pointers into durable, uncompacted records, including omitted material.
- Agents receive the verbatim original request unless it cannot fit; when it cannot fit, explicit safe handling never silently truncates — the agent is told what was omitted and how to retrieve it.
- Harness applies proposed baton updates with conflict detection, durable history, and meaningful checkpoints; system instructions stay stable; shared prefix optimization is not guaranteed.
- Coordinate related context/agent changes so handoffs stay consistent; record unresolved giant inputs explicitly rather than dropping them.
- No app code in this change — proposal/spec/design/tasks only.

## Impact
- Affected specs: `baton-state`
