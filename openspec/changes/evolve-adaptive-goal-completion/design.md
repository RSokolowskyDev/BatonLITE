# Design: Adaptive goal completion

## Evidence this responds to
| Observation | Source |
|---|---|
| "Unverified" reply marked `done` after a 24-step pause | `sess_mxe9su5w_qgjz`, events 86 and 104 |
| 66 steps, 4 compactions, ~1.1M input tokens, no draft | `Testing/energyplus-completion/active/result.json` |
| MiniLM `continue` at all 15 checkpoints | `supervisor-shadow.jsonl` in the same run |
| Goal truncated in compaction summary | `window_reset` stateSummary, events 28-96 of `sess_mxe9su5w_qgjz` |
| 16 approval prompts; one ~8 minute wait on a read-only `grep`/`awk` | Active `approval_request` events |
| Replay of the false `done`: MiniLM neutral, guard returns `blocked` | `Testing/energyplus-completion/replay.json` |

## Layering
The goal, ledger, and reviewer each have one job and share state:

- **Durable goal** (baton foundation): what the user asked for; never summarized.
- **Ledger**: required items, each with a completion condition, status, provisional verdict, and evidence references.
- **Reviewer** (Active mode): decides the next mode from ledger state and budget; does not maintain a second plan.
- **Completion check**: gates `complete` against required items at the end.

Reviewer decisions and item verdicts are persisted in the baton checkpoint, so they survive compaction and resume.

## Budget model
- `workBudget`: cumulative tokens for the goal. Initial estimate from task profile, workspace size, and required items; revised from observed input growth per step and per compaction. Bounded by provider quota telemetry when available.
- `synthesisReserve`: estimated tokens for the answer plus re-reading cited evidence. Recomputed when evidence references are added.
- Exploration continues only while `spent + synthesisReserve + margin < workBudget`.
- Revising `workBudget` upward requires a reviewer decision naming the gap it serves; it cannot grow silently.

No fixed step count. A hard safety ceiling remains for runaway loops and is reported distinctly from goal outcomes.

## Readiness detection
Inputs at a boundary:
- **Coverage**: required items with a provisional verdict and at least one evidence reference.
- **Novelty**: whether recent tool results added new evidence references to open items (deduplicated by source and span), not merely succeeded.
- **Conflict**: MiniLM contradiction between evidence and a provisional verdict; structured facts take precedence.
- **Headroom**: remaining budget relative to the synthesis reserve.

Decision:
- All required items covered, no unresolved conflict -> **draft**.
- Some items open but novelty has stalled across consecutive boundaries -> **draft** supported parts and name each gap.
- One item open with a concrete next source -> **close gap**; record the target fact.
- Headroom at or below the reserve -> **draft**.
- Missing prerequisite with no alternative -> **blocked**.

Thresholds (stall length, margin) are calibration parameters set from replay, not constants in this design.

Boundaries are: after a real compaction; after `k` tool calls without new evidence on an open item; when headroom crosses the reserve. Repeated identical reviews with unchanged inputs are skipped.

## MiniLM
Use MiniLM for contradiction and weak-support flags only. Do not treat neutral, entailment alone, or `continue` as delivery or as permission to keep exploring. Promote any stronger use only after replay shows reduced false-ready and missed-gap rates against the facts-only policy.

## Compaction durability
After every compaction, rebuild the context with:
1. The full original request (or a pointer plus distilled brief, as today).
2. Open and closed ledger items with verdicts and evidence references.
3. The latest reviewer decision and named gap.
4. The model summary, labeled unverified.

Item 1-3 are written by the harness, not the summarizer.

## Read-only command approval
Before path checks, strip quoted and unquoted pattern arguments of known read-only tools (`grep`, `rg`, `awk`, `sed -n`, `nl`, `head`, `tail`, `wc`, `cut`, `sort`, `uniq`). Keep approval for writes, redirections, `sed -i`, and real outside paths. Validate on recorded approval prompts.

## Validation plan
1. Replay the 66-step trace: record the first step where the reviewer would draft or name a gap, and the budget at that point.
2. Unit and harness-stub tests for each decision, compaction restore, and completion states.
3. One Active live run with the same model, prompt, checkout, and 32K ceiling. Success: cited verdicts for every required item within budget, no false `complete`. Compaction count is reported but not a target.

## Risks
- Premature drafting. Mitigated by coverage requirements and by reporting gaps rather than marking complete.
- Under-estimated budget. Mitigated by observed-rate revision and gap-justified extension.
- Over-broad read-only matching. Mitigated by tests against write forms.
