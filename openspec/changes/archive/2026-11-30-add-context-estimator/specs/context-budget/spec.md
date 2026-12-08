## ADDED Requirements

### Requirement: Stateless Context Window Ceiling With Compaction Reserve
The harness SHALL keep every outgoing `messages[]` payload within `targetContextLimit` and reserve headroom so compaction resets never overflow.

#### Scenario: Approaching ceiling triggers safe compaction reset
- **WHEN** `estimatedInput + stepMaxTokens + safetyMargin + compactionReserve` exceeds `targetContextLimit`
- **THEN** the harness compacts prior uncompacted steps into state and rebuilds `messages[]` as `[Static System Prompt] + [Compact State] + [Active Step]`.

### Requirement: Exact Usage Tracking With Self-Calibrating Fallback
The harness SHALL use provider `usage` counts as primary truth and fall back to a self-calibrating character estimator when omitted.

#### Scenario: Missing usage or pre-flight delta estimation
- **WHEN** a provider omits `usage` or pre-flight estimation is needed
- **THEN** the harness estimates tokens with calibrated `charsPerToken` (default `<= 3.0`) plus message overhead and updates calibration whenever `usage.prompt_tokens` is observed.

### Requirement: Oversized File Batching and Optional Compression
The harness SHALL handle files or tasks larger than the active window without crashing on Turn 1.

#### Scenario: Large source file exceeds active window budget
- **WHEN** a referenced file or file set exceeds the remaining prompt budget
- **THEN** the harness batches it into bounded line/symbol chunks for sequential or parallel subagent processing (or applies optional LLMLingua compression to verbose non-code prose/logs).

### Requirement: Bounded Generation and Truncation Recovery
The harness SHALL clamp `maxTokens` inside remaining headroom and reject truncated incomplete code.

#### Scenario: Output hits maxTokens mid-code-block
- **WHEN** generation stops with `finishReason === 'length'` and an unclosed code block
- **THEN** the harness skips execution and requests continuation or a shorter split script.
