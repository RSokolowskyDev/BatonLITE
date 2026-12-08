## 1. Implementation
- [x] Implement `TaskLedger` in raw pipe-delimited text (`1|now|<goal>` default, `baton.plan()` splitting, phase roll-ups).
- [x] Wire automatic post-execution updates (exit code, touched files, error signature, subagent result).
- [x] Implement stream n-gram repetition detector to abort degenerate output early.
- [x] Implement `StallDetector` tracking consecutive identical errors and zero-progress steps.
- [x] Implement 2-stage `RecoveryAdvisor`: Stage 1 at 2 failures (de-poisoned reset + `GUIDE:` / 4k advisor), Stage 2 at +2 failures (local/cloud model switch, then user pause).

## 2. Verification
- [x] Verify 2 deliberate failed retries trigger Stage 1 clean window reset + advisor guidance injection.
- [x] Verify 2 further failures trigger Stage 2 model switch/escalation cleanly.
- [x] Verify stream repetition guard detects token loops early.
