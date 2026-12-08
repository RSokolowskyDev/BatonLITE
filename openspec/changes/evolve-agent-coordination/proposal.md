# Change: Evolve Agent Coordination

## Why
The harness currently routes all agent work through a single main context and can switch models mid-turn on escalation. There is no structured way to delegate task-aware work to subagents, keep intermediate work out of main, review pooled subagent output, pause for material goal change or ambiguity, or maintain durable inspectable traces across subagents. This change defines harness-first agent coordination rules and routing centered on the harness (not separate models), while preserving safe in-flight actions without assuming rollback.

## What Changes
- Define harness-first rules and routing: all delegation, review, resume, redirect, stop, and add decisions go through the harness; no separate decision model is introduced initially.
- Same selected model serves main and workers/subagents initially; escalation via model-switch is superseded — use main-model judgment when necessary and ask the human when uncertainty remains.
- Task-aware delegation keeps intermediate subagent work out of main; main receives reviewed results only.
- Evidence and inspectable traces: every subagent action is recorded durably and is inspectable through the harness progress card / ledger.
- Compact live progress plus a progress ledger for steering subagents (steer/stop) and pooled review.
- Pause all subagent work on material goal change or ambiguity until the change or ambiguity is resolved; pool review supports resume/redirect/stop/add.
- Safe in-flight actions proceed without a rollback assumption; corrections route through shared state + log + harness route, broadcasting when routing is uncertain and notifying the parent.
- Progress card steer/stop subagent with compact chat surface; durable history retained.
- Handle conflicts via harness arbitration; defer a rich detailed viewer.
- No app code changes; this is a specification/design delta only.

## Impact
- Affected specs: `subagent-orchestration`
- Explicitly supersedes the previous model-switch escalation behavior for agent coordination.
