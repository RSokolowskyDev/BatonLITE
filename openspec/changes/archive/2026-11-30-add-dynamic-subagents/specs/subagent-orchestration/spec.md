## ADDED Requirements

### Requirement: Minimal Tailored Subagent Prefill
The harness SHALL build subagent initial prompts containing only the subtask goal, filtered relevant tools, dependency facts, and referenced file slices.

#### Scenario: Worker isolated from unrelated parent history
- **WHEN** a parent spawns a subagent for subtask `T` with referenced files and facts
- **THEN** the worker receives only `[Worker Prompt] + [Filtered Tools] + [T Brief] + [Referenced Slices]`
- **AND** returns a compact structured outcome (`status`, `summary`, `filesChanged`, `spillPaths`).

### Requirement: Dynamic Resource-Budget Concurrency and Sizing
The harness SHALL dynamically schedule subagent concurrency and per-worker context tiers from available resource budget without a fixed concurrency cap.

#### Scenario: Packing multiple small-context workers dynamically
- **WHEN** 8 independent subtasks each fit within a `4k` tier and the available pool supports `32k` total concurrent context
- **THEN** the scheduler allocates `4k` windows and runs all 8 concurrently
- **AND** queues or right-sizes subsequent spawns only when remaining pool budget or recursion depth prevents immediate dispatch.

### Requirement: Subagent Failure and Recursion Containment
The harness SHALL contain subagent timeouts, stalls, and nested spawning without crashing the parent session.

#### Scenario: Subagent times out or reaches maxDepth
- **WHEN** a worker exceeds its step/time budget or attempts to exceed `maxDepth`
- **THEN** the harness aborts or rejects the nested call and returns a structured `failed` or `partial` outcome to the parent ledger.
