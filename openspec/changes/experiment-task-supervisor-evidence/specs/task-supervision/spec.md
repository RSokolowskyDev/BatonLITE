## ADDED Requirements

### Requirement: Retrieve evidence on both sides of a claim
The experiment SHALL retrieve supporting and challenging candidates for a milestone claim using field-weighted BM25F and applicable evidence metadata. It SHALL NOT interpret low relevance as opposition.

#### Scenario: A relevant failure is not buried by passes
- **WHEN** the evidence contains multiple passing results and one applicable counterexample
- **THEN** a reserved challenge lane can surface that counterexample with its evidence ID.

### Requirement: Interpret and compare checkpoint evidence
The experiment SHALL distinguish supported, contradicted, conflicting, and unverified claims. It SHALL use direct applicable facts where available, and MAY score ambiguous evidence using MiniLM entailment, contradiction, or neutral. It SHALL compare compatible checkpoints before recommending a response to suspected drift.

#### Scenario: A skipped check is not a failed check
- **WHEN** the required verification was skipped or was not found
- **THEN** the claim remains unverified rather than contradicted.

#### Scenario: Applicable evidence disagrees
- **WHEN** a claim has both valid support and valid contradiction
- **THEN** its status remains conflicting and neither side is averaged away.

#### Scenario: Progress without completion
- **WHEN** a checkpoint shows a milestone advanced but required proof is still missing
- **THEN** the experiment does not classify the missing proof alone as drift or recommend delivery.

### Requirement: Run without steering
The experiment SHALL evaluate recommendations without changing the goal, permissions, stopping rules, or the main agent's actions.

#### Scenario: Review recommends investigating a gap
- **WHEN** the experiment produces a recommendation in shadow mode
- **THEN** it records the recommendation and evidence IDs without issuing an instruction to the main agent.
