## ADDED Requirements

### Requirement: Six-Part Baton Bundle
The harness SHALL provide a durable, versioned baton bundle with six parts on every agent handoff: foundation (stable system instructions, immutable original request, and versioned canonical goal), current state, checklist ledger, agent-specific assignment, bounded recent conversation/tool results, and references to inspectable full history.

#### Scenario: Baton bundle created immutably on task start
- **WHEN** a task is created
- **THEN** the harness writes the six-part baton bundle: foundation (system instructions, immutable original request, and canonical goal), current state, checklist ledger, agent-specific assignment, bounded recent context, and full-history references
- **AND** the original request is never edited after creation.

#### Scenario: Canonical goal versioned on user goal change
- **WHEN** the user changes the task goal
- **THEN** the canonical goal is re-derived and its version number increments
- **AND** agents compare their working goal against the canonical goal version before acting.

#### Scenario: Current state verified vs assumptions
- **WHEN** an agent takes over a task
- **THEN** current-state entries are marked `verified` (confirmed by observation/tool result) or `assumption` (not yet confirmed)
- **AND** the harness re-checks state against latest findings on each handoff and surfaces drift.

#### Scenario: Checklist ledger with owners
- **WHEN** work is discovered or completed during a task
- **THEN** checklist ledger items carry status `done`, `in-progress`, or `blocked` plus an owner (agent id or `unassigned`)
- **AND** completed items are marked, never deleted.

#### Scenario: Agent receives a scoped assignment
- **WHEN** the harness delegates or hands off a task
- **THEN** the baton identifies the receiving agent and parent, the task scope, permitted actions or targets, and the expected deliverable
- **AND** the assignment names its checkpoint revision and goal version.

#### Scenario: Bounded recent verbatim context subject to limits/testing
- **WHEN** an agent receives bounded recent conversation/tool results
- **THEN** they are included verbatim up to the default limit and subject to testing
- **AND** older items fall out of the bounded window but remain reachable via full-history references.

### Requirement: Verbatim Original Request Delivery with Safe Handling
The harness SHALL deliver the verbatim original request to each agent unless it cannot fit, in which case explicit safe handling never silently truncates it.

#### Scenario: Full verbatim original request delivered by default
- **WHEN** the original request fits within context limits
- **THEN** the agent receives the complete verbatim original request.

#### Scenario: Safe handling when original request cannot fit
- **WHEN** the original request cannot fit within context limits
- **THEN** the harness never silently truncates it; the agent is told what was omitted and given a reference to retrieve the omitted portion from full history.
- **AND** unresolved giant inputs that still cannot be delivered are recorded explicitly as unresolved rather than dropped.

### Requirement: Baton Update Rules with Conflict Detection and Durable History
The harness SHALL apply proposed baton updates with conflict detection, durable history, meaningful checkpoints, stable system instructions, and no guaranteed shared prefix optimization.

#### Scenario: Conflict detection on concurrent baton edits
- **WHEN** two agents propose concurrent updates to the same baton field
- **THEN** the update is rejected or merged with an explicit conflict card.

#### Scenario: Durable history with restorable checkpoints
- **WHEN** a baton update is accepted
- **THEN** it is appended to durable history with a meaningful checkpoint so a previous baton checkpoint can be restored as a new revision without rewriting history.

#### Scenario: Stable system instructions and no shared prefix guarantee
- **WHEN** a handoff occurs
- **THEN** system instructions remain stable while the changing parts of the baton are updated
- **AND** shared prefix optimization is not guaranteed; each agent's context is assembled from the baton.

### Requirement: Coordination of Related Context/Agent Changes
The harness SHALL coordinate related context and agent changes with the baton version and record unresolved giant inputs explicitly.

#### Scenario: Context/agent changes coordinated with baton version
- **WHEN** subagent context tiers, window resets, or prompt slices change during a task
- **THEN** the changes are coordinated with the baton version so handoffs stay consistent.

#### Scenario: Unresolved giant inputs recorded explicitly
- **WHEN** a giant input cannot be resolved or delivered
- **THEN** it is recorded explicitly as unresolved rather than dropped silently.
