# Design: Dynamic Context Management (`evolve-dynamic-context-management`)

## Main Max Context Policy (16K–32K, coding default 32K)
- **Primary:** A configurable `mainMaxTokens` in the `16K`–`32K` range, defaulting to `32K` for coding models when feasible.
- **Estimates vs actuals:** Initial estimates are adjustable at runtime; exact `usage` (prompt/completion/actual) is primary truth when the provider/model reports it, else cloud usage or a tokenizer estimate fallback.
- **Reply length:** No fixed per-reply cap. A reply may use all remaining room under the agent ceiling after input, `compactionReserve`, and `safetyMargin`. `minOutputTokens` is only the floor that triggers compaction/growth first; `runawayGuardTokens` only stops degenerate generation.
- **Total workload/concurrency:** Aggregate resource limits across all active workers and subagents; concurrency is dynamic, not fixed-tier-only.

## Task-Specific Subagent Limits
- Arbitrary per-subagent token ceilings (e.g., `7370`) rather than fixed tiers; the estimate is a starting ceiling.
- When a subagent needs more: grow from the shared pool up to its hard ceiling -> compact and continue -> escalate a `partial` result to the main agent.
- A cut-off reply is kept and continued, never discarded.

## Compaction & Loop Recovery
- Compact proactively; bound a rolling recent raw tail (experimental).
- Loop recovery uses durable history so compacted steps remain recoverable; no claim that SSD or any storage evidence diagnoses loops.

## Provider / Model & Local/Cloud
- Provider/model limit conflicts are declared explicitly.
- oMLX prefix sharing / SSD cache and memory actuals require benchmark before reliance; cloud primary with local support where telemetry is available.

## Validation Gate
- Report each provider/model effective ceiling and evidence source. If the provider cannot support 16K, declare the conflict and refuse that run under this policy rather than pretending it fits.
- Measure actual input and completion counts separately from estimates. Budget each compaction request against its own estimated input and output cap; split or reject when no compliant request fits.
- Validate cloud and local separately with representative prompts. Report configured ceilings, observed usage, reserve behavior, and peak admitted workload. Do not infer physical allocation or cache reuse from token counts.

## Deferred / Out of Scope
- Deferred experiments preserve verbatim-vs-compaction comparison.
- No LLMLingua mandate.

## Conflicts / Acknowledgments
- Modifies the earlier `add-context-estimator` spec; does not claim its baseline archived.
- Runtime verification status is tracked in tasks.md.

## Local-only follow-up for discussion: a 12K soft target under a 32K ceiling

Status: candidate design, not an accepted requirement or runtime change. The existing 32K requirement concerns the maximum; the proposed soft target is not a smaller model maximum. Cloud policy is out of scope.

For the tested oQ3e profile, keep the engine ceiling at 32,768. Begin with a 12,288-token working target. Do not pad prompts, reserve 12K of physical memory, or reload the engine to change this target. Before *each* inference call (including distillation and goal review), estimate the complete serialized input plus planned output and a safety margin. If that exceeds the target, grow directly to fit before sending, subject to the effective hard ceiling, active grants and available memory. A large first request need not pass through a 12K model call. Keep compaction headroom explicit; if growth is unsafe, queue concurrent work or reduce the input without silently dropping evidence. Reassess grants at call boundaries, including on cancellation; do not reclaim or reconfigure an in-flight generation. Keep workers out of the pool until needed and avoid waiting on a worker while holding the grant it needs.

Evidence: one fresh-process run granted 32K main and processed a 30,790-token distiller input; the final main call used 1,900 input tokens. This is single-request evidence, not sustained/concurrent safety or proof of RAM savings at 12K. Compare fixed vs adaptive admission using identical prompts and cache conditions. Record grants, actual prompt/output, peak memory/pressure, TTFT, correctness and any retries. A short isolated request may perform identically under both policies.

### Local single-job refinement: one inference slot, multiple assignments

Candidate, not implemented. Prefer one active local model request across main, helpers and auxiliary calls. Four queued assignments do not require four live inference contexts. Persist main state and release the inference slot before a child runs. Give each helper a scoped objective, interface, evidence references and acceptance test; try up to 8K per helper call. Return proposed patches and evidence rather than full transcripts. Main owns edits and integration under current read-only worker constraints. Resume from the baton. One slot limits active inference, not retained cache bytes.

Distinguish the 12K planning target from the paper-inspired 32K ceiling / 24K history inspection checkpoint. Selectively read long source inputs. Neither threshold is permission to exceed the backend ceiling or discard essential evidence. No change to cloud scheduling.

### Steering workers: main implements, helpers advise

Candidate refinement for local mode. A helper is a fresh scoped call on the same model, not an independent authority or a concurrent process. Start with an event-driven goal/evidence check at a milestone, before compaction, or after a repeated failure; no per-turn polling. The harness assembles the original goal, user constraints, acceptance tests, current plan/diff references, and latest observations. A worker may read scoped originals, report insufficient evidence, or return on-course with no note injected. For a correction require a concrete mismatch, a source reference, and one suggested next action. Validate its form and freshness against the current goal/checkpoint revision. Main alone applies edits; harness permissions/tests remain authoritative. An advisory timeout or malformed response must not deadlock main; this does not bypass existing approval or goal-change gates. Bound reviews per checkpoint and log their cost and whether main accepted or rejected the suggestion. Compare against main-only on both on-course and drifted tasks before enabling automatic steering.

Local user preference confirmed: start planning at 12,288 tokens and grow on demand up to 32,768 for the tested oQ3e profile. A grant is not a prefill request. Prefix-cache hits are opportunistic: do not assume the whole previous request is reusable, or that a 2K increase in prompt length means only 2K of prefill. Preserve a stable prefix where appropriate and distinguish total prompt tokens from measured reused tokens when telemetry exists. Implementation and runtime validation are pending.

### Compaction exploration remains open

Distinguish the trigger (how much history to carry before considering a reset), the post-reset input size (what the next call actually needs), and the next working grant (input plus reply room and margin). Compare the current sliding tail with a baton-first reset plus selective evidence retrieval. Use the smallest rebuilt input sufficient for the next assignment or action. Below 8K is preferable when it preserves the goal, constraints, and necessary evidence; 8K-12K is a rough reference range, not a floor, target, or cap. Preserve the session, goal, exact source references and complete history regardless of reset size; no new model process is required. Measure lost details, redundant reads, prefix-cache reuse and recovery cost before choosing a policy.

For exploration, use 24,576 as a checkpoint to inspect accumulated history, not an automatic reset. Inventory the main inference payload before choosing what to compact: frozen system instructions and user preferences; callable tool schemas; saved-tool index; goal and checklist; execution brief and recent facts; assignment, checkpoint and evidence pointers; original request or derived brief; recent messages and tool results. Track framing, attachments, output allowance and reserves separately. Explore preserving a stable prefix and selectively rebuilding the mutable suffix. Measure rebuilt input size and task correctness together; never pad or discard necessary context to meet the reference range.

### Explore: context vocabulary and change gates

Distinguish runtime contract (built-in instructions and six tool schemas), session preferences, source record (verbatim user messages and evidence), canonical goal (versioned current intent), current assignment (the active subgoal, plus any permissions and expected deliverable), task ledger (structured checklist), working state (facts and next step), and live tail (recent messages and tool results). Keep stable material early if serialization permits; measure prefix size and reuse instead of assuming 2K-4K. Preserve the full ledger on disk; include only useful rows in the prompt. Compact the displayed goal or objective wording when safe, not the authoritative record or user constraints. A saved-tool index changes only when its source or selection changes.

Explore a lightweight chat path that does not create or inject a goal, checklist or assignment for a greeting or simple answer. Promote to a task when the user requests durable work; a greeting during a task does not erase it. Default to no change. Prefer deterministic updates from events for completion, tool changes and budget checks. Ask one bounded model reviewer only when judgment is required, such as ambiguous intent or deciding what evidence to preserve at the 24K checkpoint. Review is a separate sequential call, not necessarily a worker, and should propose one versioned patch rather than rewrite each section independently. Preserve raw source references, avoid silent goal changes, and avoid an extra call if the task is about to finish and the next response fits. No runtime change.

### Explore: assignment-aware 24K and 28K checks

Try two gates on projected next-call occupancy: serialized input, planned reply room, and safety and compaction headroom. At 24K (24,576), inspect what is driving growth and whether the current assignment has a concrete, nearby completion point. At 28K (28,672), recheck with the latest evidence and be more conservative about large tool results. Neither crossing mandates a reset or a reviewer call. Finish the assignment if the remaining steps and reply are likely to fit, then evaluate the handoff before starting the next assignment. Compact earlier if substantial work remains and older material can be set aside. If the next call cannot fit the effective ceiling, rebuild or read smaller evidence slices before sending it, regardless of gate state.

Use the current assignment as the unit of progress, not a promise that every assignment fits one window. Preserve its completion condition, exact constraints, results and source pointers in the baton. A completed assignment is a natural opportunity to stop carrying its raw working history, not a mandatory reset. Prevent repeated resets: consider each gate once per growth cycle, recheck on material changes or projected overflow, and require a meaningful reduction before elective compaction. If recently preserved material still fills the window, narrow the next action or read evidence in slices rather than repeatedly summarizing it. A rebuilt input may be below 8K or above 12K if that is what the next action requires. Ask a bounded reviewer only if uncertainty about progress or evidence would change the decision.
