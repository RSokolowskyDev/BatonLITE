## 1. Specification
- [x] Define harness-first rules and routing: delegation, review, resume, redirect, stop, and add go through the harness; no separate decision model initially.
- [x] Use the same selected model for main and workers/subagents initially; use main-model judgment when necessary and ask the human when uncertainty remains.
- [x] Supersede the previous model-switch escalation behavior for agent coordination.
- [x] Specify task-aware delegation that keeps intermediate subagent work out of main; main receives reviewed results only.
- [x] Record every subagent action durably in the harness log; make traces inspectable via progress card, ledger, and session details.
- [x] Specify a compact live progress card (task, status, model, tokens, steer/stop) plus a progress ledger.
- [x] Pause all subagent work on material goal change or ambiguity until the change or ambiguity is resolved.
- [x] Specify pool review actions: resume, redirect, stop, add.
- [x] Keep in-flight actions safe with no rollback assumption; route corrections through shared state + log + harness route.
- [x] Broadcast when routing is uncertain and notify the parent subagent/main.
- [x] Handle conflicts via harness arbitration; ask the human when policy cannot resolve.
- [x] Retain durable history across subagent steps.
- [x] Defer the rich detailed viewer; no app code changes.

## 2. Runtime Verification (not part of this spec-only change)
- [x] Verify all delegation/resume/redirect/stop/add decisions route through the harness, not a separate decision model.
- [x] Verify main and subagents use the same selected model initially; no silent model-switch escalation.
- [x] Verify intermediate subagent work stays out of main; main receives only reviewed results.
- [x] Verify every subagent action is durably logged and inspectable via progress card/ledger.
- [x] Verify material goal change or ambiguity pauses all subagent work until resolved by available evidence or user clarification.
- [x] Verify pool review supports resume, redirect, stop, and add.
- [x] Verify in-flight actions proceed without rollback assumption and corrections route via shared state + log + harness.
- [x] Verify uncertain routing triggers a broadcast and parent notification.
- [x] Verify conflicts are arbitrated by the harness with human escalation when unresolved.
- [x] Verify follow-up wording (material, ambiguous, minor filename correction, routine, unrecognized) and material change with active subagents (tests/follow-up-and-stop.test.ts).
- [x] Verify stop during an in-flight tool action, including a completed side effect, and redirect-after-drain; main, ledger, and history informed (tests/follow-up-and-stop.test.ts).

## Deferred
- [ ] Rich detailed viewer for subagent traces.
- [ ] Separate decision model.
App code changes are outside this change.
