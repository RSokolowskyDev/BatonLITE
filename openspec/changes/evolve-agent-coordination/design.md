# Design: Subagent Orchestration (`evolve-agent-coordination`)

## Scope
This is a harness-level specification delta only. It defines coordination rules, routing, traces, ledger, and pool review for subagents. No app code changes are introduced here.

## Harness-First Rules and Routing
- All agent coordination decisions — delegation to subagents, pooled review, resume, redirect, stop, and add — are made by the harness, not by a separate decision model.
- No separate decision model is introduced initially. The main model can resolve decisions requiring judgment; ask the human when meaningful ambiguity remains.
- The same selected model serves main and workers/subagents initially.
- Escalation via model-switch is explicitly superseded by this coordination design.

## Task-Aware Delegation and Intermediate Work
- Delegation is task-aware: the harness selects a subagent for a bounded task scope rather than dumping everything into main.
- Intermediate subagent work stays out of main. Main receives only reviewed, consolidated results.
- Subagents report progress and evidence to the harness progress ledger; main does not poll subagent internals by default.

## Evidence and Inspectable Traces
- Every subagent action (delegation, tool call, result, correction, steer, stop) is recorded durably in the harness log.
- Traces are inspectable through the harness: progress card, ledger, and session details surface subagent activity without a rich detailed viewer (deferred).
- Durable history is retained across subagent steps so compacted or completed work remains recoverable.

## Compact Live Progress and Ledger
- A compact live progress card summarizes each active subagent: task, status, model, tokens, and steer/stop controls.
- A progress ledger records completed, in-flight, paused, and stopped subagent work for steering and audit.
- Progress is compact: no rich detailed viewer is built in this change.

## Pause, Resume, Redirect, Stop, Add (Pool Review)
- The harness pauses all subagent work on a material goal change or ambiguity until the change or ambiguity is resolved; no new subagent action starts while paused.
- Pool review supports four actions on the pooled set: resume, redirect, stop, add. While paused these actions are recorded, but do not launch work until the harness resolves the cause and checks assignments against the current baton revision and goal version.
- Resume continues a paused subagent; redirect re-scopes a subagent; stop halts a subagent; add delegates a new task.

## Safe In-Flight Actions
- Prevent new actions; safely complete or interrupt in-flight actions according to their cancellation and side-effect properties. No rollback is assumed.
- Corrections are recorded against the current baton revision, routed by the harness, and acknowledged by affected agents before they resume. A result from a stale assignment is retained as evidence but is not accepted as current without review.
- When routing is uncertain, the harness broadcasts the correction to active agents and notifies the parent subagent/main.

## Conflict Handling
- Conflicts between subagent outputs, goals, or routes are arbitrated by the harness via the ledger and progress card.
- The human is asked when a conflict cannot be resolved by policy.

## Deferred / Out of Scope
- Rich detailed viewer for subagent traces.
- Separate decision model.
- Model-switch escalation (superseded).
- App code changes.

## Implementation Note: Follow-Up Classification Policy and Limits
- Implemented in `src/follow-up-policy.ts`. It is a small set of lexical heuristics and does NOT reliably understand natural language; it is deliberately conservative.
- `continuation` only for short, clearly routine messages ("continue", "looks good, keep going"). Unrecognized messages are `unclassified`, never silently treated as routine.
- `unclassified` with live subagents is treated as ambiguous: the pool pauses and the user is asked to confirm. With no live subagents, the main model judges the message against the canonical goal and asks the user when consequential ambiguity remains. No separate decision model.
- `material_change`: pool paused, canonical goal revised (full text, not truncated), history recorded, pool re-qualified to the new goal version; pool review then offers resume, redirect, stop, or add.
- `minor_correction`: shared state + log updated, main notified in its next prompt, routed to the target worker or broadcast to all active workers when the recipient is uncertain.
- Stop/redirect: the action gate closes immediately and the attempt's abort signal fires. Cancellable actions (model streams, child processes) are interrupted; non-cancellable actions finish. The drained outcome, including side effects already produced, is recorded in the ledger, durable history, and main's next prompt; nothing is assumed rolled back. A redirected worker restarts only after its in-flight attempt drains.
- Artifact "Use in chat" places the bounded bridge message into the chat input for user review before sending; this satisfies "delivered to chat through the host bridge" while keeping the user in control.
