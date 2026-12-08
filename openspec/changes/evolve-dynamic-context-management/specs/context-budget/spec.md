## ADDED Requirements

### Requirement: Dynamic Main Max Context Policy (16K–32K)
The harness SHALL define a dynamic main max context ceiling in the `16K`–`32K` range, defaulting to `32K` for coding models when feasible. Estimates are initial and adjustable; exact actual vs maximum is tracked from provider `usage` when available, with cloud usage or a tokenizer estimate fallback otherwise.

#### Scenario: Coding model defaults to 32K main max when feasible
- **WHEN** a coding model run starts and `32K` is feasible
- **THEN** `mainMaxTokens` defaults to `32K` within the `16K`–`32K` range
- **AND** the estimate is adjustable at runtime as actual usage is observed.

#### Scenario: Local oQ3e starts with a soft working budget
- **WHEN** the local oMLX oQ3e profile begins a main-agent turn under adaptive budgeting
- **THEN** the harness SHALL start with a working budget of 12,288 tokens, bounded by the effective ceiling, without padding or reloading the model
- **AND** it SHALL grow the budget before dispatch as needed for the request, reply room and reserves, up to 32,768 tokens subject to engine and scheduler limits. This does not change the general main ceiling or cloud policy.

#### Scenario: Missing provider usage falls back to estimator
- **WHEN** local telemetry is unavailable and the provider omits `usage`
- **THEN** the harness uses an available tokenizer, or a calibrated estimate if exact counts are unavailable
- **AND** tracks actual vs maximum once counts are observed.

### Requirement: Task-Specific Subagent Arbitrary Token Ceilings
The harness SHALL support task-specific subagent token ceilings of arbitrary size (e.g., `7370`) rather than fixed-tier-only limits, estimable initially and adjustable at runtime.

#### Scenario: Subagent arbitrary ceiling enforced
- **WHEN** a subagent is assigned an arbitrary ceiling such as `7370`
- **THEN** the harness enforces that ceiling and may adjust it in response to observed usage and available resources.

### Requirement: Reply Length Comes From Remaining Room (No Fixed Per-Reply Cap)
The harness SHALL NOT impose a fixed per-reply token cap. Each reply SHALL be allowed all remaining room under the agent's current ceiling after input, `compactionReserve`, and `safetyMargin`; `runawayGuardTokens` SHALL only stop degenerate generation.

#### Scenario: Reply uses remaining room
- **WHEN** a main agent with a 32K ceiling sends a request with 3K of input
- **THEN** the reply allowance is the remaining room (ceiling minus input, compaction reserve, and safety margin), not a fixed value such as 1024.

#### Scenario: Not enough room for a useful reply
- **WHEN** remaining room is below `minOutputTokens`
- **THEN** the harness compacts before generating, or uses a safe oversized-input fallback if compaction cannot fit.

#### Scenario: Cut-off reply is continued, not discarded
- **WHEN** a reply stops because it ran out of room (`finishReason === 'length'`)
- **THEN** the partial reply is kept in context, the model is asked to continue from where it stopped, and the event is logged
- **AND** tool calls from that response are not executed, and a `FINAL:` marker does not make a truncated answer complete
- **AND** if it is still cut off after bounded retries, the agent pauses (main) or escalates (worker) with an explanation.

### Requirement: Subagent Budget Growth, Compaction, and Escalation
A subagent's task estimate SHALL be only its starting ceiling. When a subagent needs more room, the harness SHALL, in order: (1) grow its budget from the shared pool up to its hard ceiling; (2) if the pool cannot grant more, compact its context and continue; (3) if it still cannot fit, stop and return a `partial` result to the main agent with its progress and the reason, so the main agent can split the task or raise the ceiling. There SHALL be no fixed per-reply cap for subagents.

#### Scenario: Worker needs more than its estimate
- **WHEN** a worker estimated at 8K needs more room for a reply and the shared pool has capacity
- **THEN** the harness grows its budget (logged as `budget_expanded`) and the reply proceeds.

#### Scenario: Worker cut off mid-reply
- **WHEN** a worker reply is cut off by the output limit
- **THEN** the harness keeps the partial reply, grows the budget if the pool allows, and asks the worker to continue from where it stopped.

#### Scenario: Pool exhausted
- **WHEN** a worker cannot grow and compaction still leaves less than `minOutputTokens` of room
- **THEN** the worker returns a `partial` outcome to the main agent explaining that it ran out of room, instead of looping or silently failing.

### Requirement: Total Workload and Concurrency Resource Limits
The harness SHALL enforce total workload and concurrency resource limits across all active workers and subagents, with dynamic (not fixed-tier-only) concurrency.

#### Scenario: Concurrency bounded by total workload budget
- **WHEN** multiple workers and subagents are active concurrently
- **THEN** the scheduler admits work only when its resource policy permits, accounting for available telemetry and estimated usage.

### Requirement: Proactive Compaction With Bounded Raw Tail and Durable Loop Recovery
The harness SHALL compact proactively, bound a rolling recent raw tail (experimental), and support loop recovery with durable history, without claiming that SSD or any storage evidence diagnoses loops.

#### Scenario: Proactive compaction preserves recoverable history
- **WHEN** compaction is triggered proactively
- **THEN** a bounded rolling recent raw tail is kept and loop recovery uses durable history
- **AND** no claim is made that SSD evidence diagnoses loops.

### Requirement: Local Assignment-Aware Compaction Gates
For the adaptive local oQ3e profile, the harness SHALL inspect projected next-call occupancy (input, reply allowance and reserves) when it crosses 24,576 and 28,672 tokens. These gates SHALL NOT force a reset or a separate review call. Before dispatch, the harness SHALL enforce the effective ceiling even if projected occupancy skips a gate.

#### Scenario: Assignment can finish without compaction
- **WHEN** a gate is reached and the remaining assignment work is expected to fit
- **THEN** the harness allows it to finish and reassesses at handoff before carrying its working history into the next assignment.

#### Scenario: Compaction makes room for the next action
- **WHEN** older material crowds out the work ahead and compacting it would make useful room
- **THEN** the harness rebuilds the prompt around the smallest sufficient input, preferring below 8K when sufficient but imposing no fixed post-compaction size
- **AND** preserves the goal, constraints, assignment, and references to original history and evidence. It does not repeatedly compact unchanged material merely because the same gate is still exceeded.

#### Scenario: Next request would overflow
- **WHEN** the projected request exceeds the effective ceiling
- **THEN** the harness compacts, narrows the input, or pauses with an explanation rather than dispatching an oversized request or silently dropping essential evidence.

### Requirement: Provider/Model Limit Conflicts and Local/Cloud Support
The harness SHALL declare provider/model limit conflicts explicitly. Cloud is primary with local support where telemetry is available; oMLX prefix sharing / SSD cache and memory actuals require benchmark before reliance.

#### Scenario: Explicit provider/model limit conflict
- **WHEN** a provider and model declare conflicting limits
- **THEN** the conflict is declared explicitly and resolved against the effective feasible ceiling; if the 16K minimum cannot be supported, the harness declines to start under this policy.

### Requirement: Context-preserving delegation
Main SHALL decide whether to delegate a bounded assignment based on expected main-context savings after briefing and integrating the result, not a fixed occupancy trigger or a required list of use cases. Delegation remains subject to worker capacity and workspace permissions.

#### Scenario: A bounded change has a small handoff
- **WHEN** implementation is authorized and a worker can make a localized change without returning its intermediate reads to main
- **THEN** main may request an edit worker scoped to named existing files and use its concise result. Scouting is optional, not the only permissible assignment.
