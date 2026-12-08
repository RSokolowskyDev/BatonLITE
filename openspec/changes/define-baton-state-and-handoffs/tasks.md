## 1. Specification
- [x] Define the six-part baton bundle (foundation with stable instructions, original request and canonical goal; current state; checklist ledger; agent assignment; bounded verbatim recent context; inspectable history references).
- [x] Define verbatim original request delivery: full verbatim by default; explicit safe handling when it cannot fit (never silently truncate; tell agent what was omitted and how to retrieve it; record unresolved giant inputs explicitly).
- [x] Define baton update rules: conflict detection on concurrent edits, durable history with meaningful checkpoints for restore, stable system instructions, shared prefix optimization not guaranteed.
- [x] Define coordination of related context/agent changes with baton version (subagent tiers, window resets, prompt slices).
- [x] Mark the spec as no app code — specification only.

## 2. Runtime Verification (not part of this spec-only change)
- [x] Verify the six-part baton bundle is written immutably on task creation and versioned on user goal change.
- [x] Verify verbatim original request is delivered by default and safe handling triggers when it cannot fit (no silent truncation).
- [x] Verify conflict detection rejects or explicitly merges concurrent baton field edits.
- [x] Verify accepted updates append to durable history with a restorable checkpoint.
- [x] Verify current state entries are marked verified vs assumption and drift is surfaced on handoff.
- [x] Verify checklist ledger items carry status and owner and are never deleted when completed.
- [x] Verify bounded recent context respects default limits and older items remain reachable via full-history references.
- [x] Verify unresolved giant inputs are recorded explicitly rather than dropped.
