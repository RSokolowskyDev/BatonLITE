## ADDED Requirements

### Requirement: Durable required deliverables
The harness SHALL represent each required deliverable as a ledger item with an observable completion condition, a status, an optional provisional verdict, and evidence references, and SHALL persist them in the baton checkpoint.

#### Scenario: Deliverables survive compaction
- **WHEN** a context compaction occurs
- **THEN** the rebuilt context includes the full original request and every required item with its status, verdict, and evidence references, written by the harness rather than by the summarizer.

#### Scenario: A tool call alone does not close an item
- **WHEN** a tool call succeeds without adding evidence that meets an item's completion condition
- **THEN** the item remains open.

### Requirement: Adaptive work budget
The harness SHALL govern exploration with a cumulative token budget and a synthesis reserve that are estimated from the task and revised from observed consumption and accumulated evidence, rather than with a fixed step count.

#### Scenario: Reserve protects the answer
- **WHEN** spent tokens plus the synthesis reserve approach the work budget
- **THEN** the next model call is a synthesis turn.

#### Scenario: Budget extension is justified
- **WHEN** the work budget is increased
- **THEN** the increase is tied to a named open gap and is logged.

#### Scenario: Runaway guard is distinct
- **WHEN** the runaway safety ceiling stops a turn
- **THEN** the outcome is reported as a safety stop, not as goal completion.

### Requirement: Readiness detection in Active mode
In Active mode, the harness SHALL evaluate readiness at defined boundaries using ledger coverage, evidence novelty, conflict flags, and budget headroom, and SHALL decide to draft, close one named gap, or stop as blocked.

#### Scenario: Enough evidence
- **WHEN** every required item has a provisional verdict with evidence and no unresolved conflict
- **THEN** the decision is to draft.

#### Scenario: Stalled exploration
- **WHEN** consecutive boundaries add no new evidence to open items
- **THEN** the decision is to draft the supported parts and name each remaining gap.

#### Scenario: Decision survives compaction
- **WHEN** a compaction follows a readiness decision
- **THEN** the decision and its named gap are restored.

### Requirement: Separate turn end from goal completion
The harness SHALL mark a goal complete only when the final answer addresses every required item with recorded evidence. Otherwise it SHALL record the goal as incomplete or blocked and deliver the supported parts.

#### Scenario: Self-reported unverified answer
- **WHEN** a final answer states that the goal could not be verified
- **THEN** the goal is not marked complete.

#### Scenario: Plausible answer missing an item
- **WHEN** a final answer omits a required item
- **THEN** the goal is recorded as incomplete and the omission is named.

### Requirement: Bounded MiniLM role
The harness SHALL use MiniLM to flag contradiction or weak support, and SHALL NOT treat a neutral result, entailment alone, or a continue advice as approval to complete or as a reason to continue exploring.

#### Scenario: Neutral score
- **WHEN** MiniLM returns neutral for a draft and its evidence
- **THEN** the completion decision rests on ledger coverage and explicit checks.
