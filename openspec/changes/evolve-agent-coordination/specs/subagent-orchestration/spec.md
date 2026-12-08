## ADDED Requirements

### Requirement: Harness-First Rules and Routing
The harness SHALL make all agent coordination decisions — delegation to subagents, pooled review, resume, redirect, stop, and add — without introducing a separate decision model initially. If a model decision is genuinely necessary, the harness asks the human rather than switching models silently. The same selected model serves main and workers/subagents initially.

#### Scenario: Coordination routes through the harness
- **WHEN** a task requires subagent delegation
- **THEN** the harness executes coordination rules and the main agent may exercise judgment when necessary
- **AND** no separate decision model is consulted.

#### Scenario: Same selected model for main and workers initially
- **WHEN** subagents are spawned for a task
- **THEN** they use the same selected model as main
- **AND** no model-switch escalation occurs unless the human is asked.

#### Scenario: Model-switch escalation superseded
- **WHEN** a prior model-switch escalation would apply to agent coordination
- **THEN** the system uses same-model recovery and asks the human if it cannot proceed safely.

### Requirement: Task-Aware Delegation Keeps Intermediate Work Out of Main
The harness SHALL delegate task-aware, bounded work to subagents and keep intermediate subagent work out of main, delivering only reviewed consolidated results to main.

#### Scenario: Intermediate work stays out of main
- **WHEN** a subagent performs intermediate steps on a delegated task
- **THEN** those steps are not written to main context
- **AND** main receives only the reviewed, consolidated result.

### Requirement: Evidence and Inspectable Traces
The harness SHALL durably record every subagent action and make the trace inspectable through the progress card, ledger, and session details, retaining durable history across subagent steps.

#### Scenario: Subagent actions are durably logged and inspectable
- **WHEN** a subagent takes an action (delegation, tool call, result, correction, steer, stop)
- **THEN** the action is recorded in the harness log
- **AND** it is inspectable via the progress card, ledger, or session details without a rich detailed viewer.

### Requirement: Compact Live Progress and Progress Ledger
The harness SHALL provide a compact live progress card per active subagent (task, status, model, tokens, steer/stop controls) plus a progress ledger of completed, in-flight, paused, and stopped subagent work.

#### Scenario: Progress card and ledger reflect subagent state
- **WHEN** subagents are active, paused, or stopped
- **THEN** the progress card shows each subagent's task, status, model, and tokens
- **AND** the ledger records completed, in-flight, paused, and stopped work for steering and audit.

### Requirement: Pause on Material Goal Change or Ambiguity
The harness SHALL pause all subagent work on a material goal change or ambiguity until resolved by available context or user clarification; no new subagent action starts while paused. Pool review supports resume, redirect, stop, and add.

#### Scenario: All subagents pause on material goal change
- **WHEN** a material goal change or ambiguity is detected
- **THEN** all subagent work is paused until the ambiguity or change is resolved
- **AND** pool review offers resume, redirect, stop, or add, but no new action is dispatched until the pause is resolved and the assignment is checked against the current baton revision and goal version.

### Requirement: Safe In-Flight Actions Without Rollback
The harness SHALL prevent new actions while paused and handle in-flight actions according to their safety and cancellation capabilities, allowing safe completion or interruption; completed effects are not assumed rolled back. Corrections route through shared state + log + harness route; when routing is uncertain, the harness broadcasts the ambiguity and notifies the parent.

#### Scenario: Correction routes through harness without rollback
- **WHEN** an in-flight subagent action needs correction
- **THEN** the correction is applied via shared state + log + harness route
- **AND** no rollback of completed actions is assumed; stale results remain inspectable but cannot be accepted as current without review.

#### Scenario: Uncertain routing is broadcast
- **WHEN** routing for a subagent action is uncertain
- **THEN** the harness broadcasts the correction to active agents
- **AND** notifies the parent subagent/main.

### Requirement: Conflict Handling
The harness SHALL arbitrate conflicts between subagent outputs, goals, or routes via the ledger and progress card, asking the human when policy cannot resolve the conflict.

#### Scenario: Conflict arbitration
- **WHEN** subagent outputs or goals conflict
- **THEN** the harness arbitrates via the ledger and progress card
- **AND** asks the human if the conflict cannot be resolved by policy.
