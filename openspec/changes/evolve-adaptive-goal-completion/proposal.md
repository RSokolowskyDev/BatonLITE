# Change: Adaptive goal completion

## Why
Live EnergyPlus audits on 2026-12-08 showed three failure modes that no single fixed limit addresses:

- A run hit the 24-step cap, then ended with "Unverified" and was marked `done`, although the requested audit was missing.
- After the step cap was removed, an Active run used 66 steps, four real compactions, and about 1.1M cumulative input tokens without drafting. It stopped only when the account quota ran out.
- Compaction summaries truncated the goal ("...several short"), and a final answer claimed that evidence was missing after the agent had fetched it.

MiniLM returned `continue` at every checkpoint in both runs. The existing `ready_to_answer` progress review is disabled in Active mode. Sixteen approval prompts, mostly for read-only `grep`/`awk`/`sed`, stalled one run for minutes.

The harness needs to recognize when the agent is close enough to answer, reserve the resources to do so, and refuse to call a goal complete when it is not. These are dynamic decisions based on progress evidence, not a fixed step count.

## What changes
- **Durable deliverables.** Required ledger items carry an observable completion condition, a provisional verdict, and evidence references. The full original request and open items are restored verbatim after every compaction, independent of the model-written summary.
- **Adaptive work budget.** Replace the per-turn step cap with a cumulative token budget estimated from the task and revised from observed consumption. A synthesis reserve is sized from the expected answer and the evidence to be cited, and grows as evidence accumulates.
- **Readiness detection.** At meaningful boundaries (after a real compaction, after a stretch of tool calls that add no new evidence to an open item, or when the reserve is approached), Active mode decides whether to **draft**, **close one named gap**, or **stop with a blocker**. Signals include ledger coverage, evidence novelty, MiniLM contradiction checks, and budget headroom.
- **Synthesis turn.** A draft decision issues the next model call with the goal, ledger, and cited evidence and without exploration tools.
- **Completion check.** A final answer is checked against required ledger items. Turn ended and goal completed are separate states; unmet goals are recorded as `incomplete` or `blocked`, with supported parts delivered.
- **MiniLM's role.** MiniLM flags contradiction or weak support. Neutral or `continue` is never treated as approval or as a reason to keep exploring. Any stronger role requires calibration evidence.
- **Read-only command approval.** Recognize pattern arguments to common read-only text tools so they are not mistaken for paths outside the workspace. Writes and real outside paths still require approval.

## Impact
- New capabilities: `goal-completion`, `command-approval`.
- Affected code: `src/agent-loop.ts`, `src/progress-ledger.ts`, `src/baton-state.ts`, `src/task-progress-review.ts`, `src/goal-completion.ts`, `src/supervisor-shadow.ts`, `src/pi-tools.ts`.
- Builds on the uncommitted completion guard (`src/goal-completion.ts`, `tests/goal-completion.test.ts`) and on `experiment-task-supervisor-evidence`. Calibration numbers in this proposal are starting points to be replaced by replay results.
- Not a DSH change. Any claim about DSH requires testing in DSH.
