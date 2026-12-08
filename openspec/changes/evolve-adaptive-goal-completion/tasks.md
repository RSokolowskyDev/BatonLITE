## 1. Durable deliverables
- [ ] 1.1 Add completion condition, provisional verdict, and evidence references to required ledger items; persist in the baton checkpoint.
- [ ] 1.2 Rebuild post-compaction context from the full request, ledger state, and latest reviewer decision; label the model summary as unverified.
- [ ] 1.3 Test that a goal longer than the summary limit survives three compactions verbatim.

## 2. Adaptive work budget
- [ ] 2.1 Estimate `workBudget` and `synthesisReserve`; revise from observed consumption and new evidence.
- [ ] 2.2 Replace the per-turn step cap with the budget check; keep a distinct runaway safety ceiling.
- [ ] 2.3 Require a named gap to extend the budget; log every extension.

## 3. Readiness detection
- [ ] 3.1 Enable the progress review in Active mode at the defined boundaries; skip identical repeat reviews.
- [ ] 3.2 Compute coverage, novelty, conflict, and headroom; return draft, close-gap, or blocked.
- [ ] 3.3 Persist decisions on ledger items.
- [ ] 3.4 Restrict MiniLM to contradiction and weak-support flags.

## 4. Synthesis and completion
- [ ] 4.1 Issue a synthesis turn without exploration tools on a draft decision.
- [ ] 4.2 Extend the completion check to required ledger items and evidence references; separate turn-ended from goal-complete.
- [ ] 4.3 Record unmet goals as incomplete or blocked with supported parts delivered.

## 5. Command approval
- [ ] 5.1 Recognize pattern arguments of read-only text tools; keep approval for writes and real outside paths.
- [ ] 5.2 Test against the 16 recorded approval prompts and write-form counterexamples.

## 6. Validation
- [ ] 6.1 Replay the 66-step Active trace and report the first draft or close-gap decision.
- [ ] 6.2 Run one Active live audit with fixed model, prompt, checkout, and 32K ceiling; report outcome, budget use, compactions, and MiniLM activity.
