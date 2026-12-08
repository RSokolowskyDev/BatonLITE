## ADDED Requirements

### Requirement: Local evidence checker
When the main model runs locally, the harness SHALL use a small grounded fact-checking model to judge whether each cited claim in a final answer is supported by the tool output it cites, and SHALL fit within the memory left by the local main model.

#### Scenario: Unsupported claim with a real citation
- **WHEN** a final answer cites a file and line that exist and were read, but the claim does not follow from that output
- **THEN** the checker flags the claim as unsupported and the goal is not marked complete without a bounded retry.

#### Scenario: Checker unavailable
- **WHEN** the local checker fails to load or times out
- **THEN** the deterministic citation check still runs and the checker outcome is recorded as unavailable.
