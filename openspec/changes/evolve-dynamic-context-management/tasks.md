## 1. Specification
- [x] Define dynamic main max context policy: `16K`–`32K` initial range, coding model default `32K` when feasible, initial estimates adjustable at runtime.
- [x] Define accounting for exact actual vs maximum from provider `usage`; fall back to cloud usage or tokenizer estimate when local telemetry is unavailable.
- [x] Define task-specific subagent arbitrary token ceilings (e.g., `7370`), estimable initially and adjustable at runtime, replacing fixed-tier-only limits.
- [x] Specify that reply length comes from remaining room under the ceiling (no fixed per-reply cap); `compactionReserve` and `safetyMargin` protect compaction; `runawayGuardTokens` only guards runaway output.
- [x] Specify subagent budget growth: grow from shared pool -> compact -> escalate a `partial` result to main.
- [x] Specify enforcement of total workload and concurrency resource limits across all active workers/subagents.
- [x] Specify proactive compaction with a bounded rolling recent raw tail (experimental).
- [x] Specify loop recovery with durable history; make no SSD/loop-diagnosis claims.
- [x] Declare provider/model limit conflicts explicitly; treat oMLX prefix sharing / SSD cache / memory actuals as benchmark-required.
- [x] Define support for cloud primary with local telemetry where available.

## 2. Runtime verification
- [x] Verify main max defaults to `32K` for coding models when feasible and stays within `16K`–`32K`.
- [x] Verify subagent arbitrary ceiling (e.g., `7370`) is enforced and adjustable at runtime.
- [x] Verify replies are not capped at a fixed value and equal remaining room (tests/output-budget.test.ts).
- [x] Verify cut-off replies are kept and continued for main and subagents (tests/output-budget.test.ts).
- [x] Verify a subagent grows its budget from the shared pool instead of being rejected (tests/output-budget.test.ts, tests/integration-e2e.test.ts).
- [x] Verify the pool-exhausted escalation path with a dedicated test (`tests/output-budget.test.ts`).
- [x] Verify total workload/concurrency limits bound active workers.
- [x] Verify loop recovery uses durable history without SSD-diagnosis claims.

## Deferred
- [ ] Deferred experiments: preserve verbatim-vs-compaction comparison.
No LLMLingua mandate.

## Adaptive local runtime
- [x] Gate adaptive admission on the local oMLX oQ3e profile; separate working grants from the hard engine ceiling.
- [x] Budget main, review, distillation and compaction calls before dispatch; serialize adaptive local inference across shared sessions and workers.
- [x] Check assignment progress and recoverable history at the two occupancy gates. Preserve durable evidence and enforce overflow checks independently of gate crossings.
- [x] Add an opt-in, version-checked advisory evidence reviewer; reject malformed, stale and unsupported suggestions.
- [x] Test soft start, direct growth for a large first request, refusal under contention and successful retry, plus gate and review decisions (`tests/adaptive-context.test.ts`, `tests/output-budget.test.ts`).

## Remaining verification and experiments
- [ ] Compare fixed 32K admission with a 12K soft target under the same 32K engine ceiling: short chat, large first request, growing conversation, and worker contention. Keep the model/offload settings unchanged.
- [ ] Verify all inference paths fit before dispatch, growth does not reload the model, and reservations are released on finish/failure/cancel. Verify cloud behavior is unchanged.
- [ ] Compare main-only against main plus four sequential scoped helpers on the same local coding task. Enforce one active inference call and include handoff and integration costs. Record correctness, wall time, peak context, total tokens and memory.
- [ ] Prototype one advisory goal/evidence reviewer behind an opt-in switch. Test correct, drifting, stale, insufficient-evidence and malformed-review cases. Measure caught drift, false alarms, extra input/output tokens, elapsed time and final test outcomes against main-only.

- [ ] Verify 24K and 28K gates allow a fitting finish, compact usefully when work remains, and handle a jump past both gates without overflow. Verify a rebuilt prompt can be below 8K and retains necessary evidence or references.

### Live smoke observation (not a performance acceptance test)

`bench:local --benchmark smoke --backend omlx --model Qwen4-35B-A3B-oQ3e-mtp --limits auto,32768 --count 1` passed the same bug-fix fixture in both modes. Adaptive: 12,288-token grant, 2,824 peak input, 12,155 total tokens, 51.2 s. Fixed: 32,768-token grant, 2,583 peak input, 11,205 total tokens, 37.8 s. Both took five steps, four executions and zero resets. This single, ordered run does not control cache warmth or establish a speed, memory or correctness advantage. It does not exercise the high-water gates or compare four helpers.
