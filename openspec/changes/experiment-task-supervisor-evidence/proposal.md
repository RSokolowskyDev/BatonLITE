# Experiment: Evidence-based task supervision

## Why
A tool call succeeding is not proof of task progress. In a live read-only planning run, the agent gathered relevant evidence but reached the 24-step limit twice without delivering its plan. Test whether a supervisor can distinguish progress, gaps, and drift without rereading the whole transcript or interrupting healthy work.

## Proposed change
- Trigger on cheap, observable signals. Use field-weighted BM25F to retrieve both supporting and challenging records for a specific milestone claim.
- Use structured facts directly and evaluate ambiguous evidence with the stock MiniLM NLI head. Combine both sides in a per-claim evidence matrix and compare it with the prior checkpoint.
- Evaluate offline first, then in shadow mode. No automatic steering, permission changes, or task termination. Replacing the fixed step cap is a later decision, not part of this experiment.

## Impact
New capability: `task-supervision`. Potential future consumers are the agent loop and durable session evidence. No runtime changes in this proposal.
