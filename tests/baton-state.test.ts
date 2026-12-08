import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BatonState } from '../src/baton-state.ts';

function freshBaton(overrides?: Partial<ConstructorParameters<typeof BatonState.create>[0]>): BatonState {
  const params = {
    sessionId: `sess_${Math.random().toString(36).slice(2, 6)}`,
    systemInstructions: 'You are a helpful assistant.',
    originalRequest: 'Please migrate the billing service to the new schema.',
    goal: 'Migrate billing service',
    agentId: 'agent_a',
    task: 'migrate billing',
    ...overrides,
  };
  return BatonState.create(params);
}

test('BatonState creates the six-part bundle immutably on task start (revision 1)', () => {
  const baton = freshBaton();
  const b = baton.getBundle();

  assert.equal(b.sessionId, paramsSessionId(baton));
  assert.equal(b.revision, 1);
  assert.equal(b.goalVersion, 1);
  assert.equal(b.createdAt, b.updatedAt);

  // 1. Foundation
  assert.equal(b.foundation.systemInstructions, 'You are a helpful assistant.');
  assert.equal(b.foundation.originalRequest, 'Please migrate the billing service to the new schema.');
  assert.equal(b.foundation.canonicalGoal.text, 'Migrate billing service');
  assert.equal(b.foundation.canonicalGoal.version, 1);

  // 2. Current state
  assert.equal(b.currentState.entries.length, 0);
  assert.equal(b.currentState.drift, undefined);

  // 3. Ledger — one in-progress item owned by the agent
  assert.equal(b.ledger.items.length, 1);
  assert.equal(b.ledger.items[0]!.status, 'in-progress');
  assert.equal(b.ledger.items[0]!.owner, 'agent_a');

  // 4. Assignment names checkpoint revision + goal version
  assert.ok(b.assignment);
  assert.equal(b.assignment!.agentId, 'agent_a');
  assert.equal(b.assignment!.task, 'migrate billing');
  assert.equal(b.assignment!.checkpointRevision, 1);
  assert.equal(b.assignment!.goalVersion, 1);

  // 5. Bounded recent context
  assert.equal(b.recent.entries.length, 0);
  assert.equal(b.recent.omittedCount, 0);

  // 6. History references
  assert.equal(b.history.refs.length, 0);

  // Original request is immutable
  assert.equal(baton.getOriginalRequest(), 'Please migrate the billing service to the new schema.');
});

function paramsSessionId(baton: BatonState): string {
  return baton.getBundle().sessionId;
}

test('canonical goal is versioned on user goal change; original request stays immutable', () => {
  const baton = freshBaton();
  baton.reviseGoal('Migrate billing and invoicing');
  const b = baton.getBundle();

  assert.equal(b.revision, 2); // new checkpoint revision
  assert.equal(b.goalVersion, 2); // goal version bumped
  assert.equal(b.foundation.canonicalGoal.text, 'Migrate billing and invoicing');
  assert.equal(b.foundation.canonicalGoal.version, 2);
  // Original request untouched
  assert.equal(b.foundation.originalRequest, 'Please migrate the billing service to the new schema.');
  assert.equal(baton.getOriginalRequest(), 'Please migrate the billing service to the new schema.');
  assert.equal(baton.getGoalVersion(), 2);
  assert.equal(baton.goalIsCanonical(2), true);
  assert.equal(baton.goalIsCanonical(1), false);

  // History records the goal revision
  const refs = baton.getHistoryRefs();
  assert.ok(refs.some((r) => r.kind === 'goal' && r.label.includes('revised')));
});

test('agents compare their working goal against the canonical goal version before acting', () => {
  const baton = freshBaton();
  assert.equal(baton.goalIsCanonical(1), true);
  baton.reviseGoal('new goal');
  assert.equal(baton.goalIsCanonical(1), false);
  assert.equal(baton.goalIsCanonical(2), true);
});

test('current state entries are labeled verified vs assumption and drift is surfaced', async () => {
  const baton = freshBaton();
  const r = baton.setCurrentState({
    baseRevision: 1,
    entries: [
      {
        id: 'e1',
        fact: 'schema v2 is deployed',
        evidenceRefs: ['event:3'],
        verified: true,
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'e2',
        fact: 'all reports point to v2',
        evidenceRefs: [],
        verified: false, // assumption
        updatedAt: new Date().toISOString(),
      },
    ],
    drift: 'assumption e2 not yet confirmed by latest run',
  });
  assert.ok(r.ok);
  assert.equal(baton.getBundle().currentState.entries.length, 2);
  assert.equal(baton.getBundle().currentState.entries[0]!.verified, true);
  assert.equal(baton.getBundle().currentState.entries[1]!.verified, false);
  assert.equal(baton.getBundle().currentState.drift, 'assumption e2 not yet confirmed by latest run');
  assert.equal(baton.getRevision(), 2);
});

test('setEntryVerified flips verification and records evidence ref', () => {
  const baton = freshBaton();
  baton.setCurrentState({
    baseRevision: 1,
    entries: [{ id: 'e1', fact: 'x', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  const r = baton.setEntryVerified('e1', true, 'tool_result:7');
  assert.ok(r.ok);
  const entry = baton.getBundle().currentState.entries.find((e) => e.id === 'e1');
  assert.ok(entry);
  assert.equal(entry!.verified, true);
  assert.ok(entry!.evidenceRefs.includes('tool_result:7'));
});

test('drift is surfaced on handoff', () => {
  const baton = freshBaton();
  const r = baton.surfaceDrift('state no longer matches latest findings');
  assert.ok(r.ok);
  assert.equal(baton.getBundle().currentState.drift, 'state no longer matches latest findings');
});

test('checklist ledger items carry status + owner and completed items are never deleted', () => {
  const baton = freshBaton();
  const r1 = baton.addLedgerItem({ baseRevision: 1, text: 'write migration script', status: 'in-progress', owner: 'agent_a' });
  assert.ok(r1.ok);
  const r2 = baton.addLedgerItem({ baseRevision: r1.ok ? 2 : 1, text: 'run tests', status: 'todo', owner: 'unassigned' });
  assert.ok(r2.ok);

  const r3 = baton.markLedgerDone('1', 'done'); // note: id is generated; use the first added item's id
  // find actual ids
  const items = baton.getLedgerItems();
  assert.equal(items.length, 3); // initial + 2 added
  const first = items[1];
  const done = baton.markLedgerDone(first.id, 'completed');
  assert.ok(done.ok);
  const after = baton.getLedgerItems();
  const marked = after.find((i) => i.id === first.id);
  assert.ok(marked);
  assert.equal(marked!.status, 'done');
  assert.ok(marked!.text.includes('completed'));

  // Completed item still present (never deleted)
  assert.equal(after.length, 3);
  assert.ok(after.some((i) => i.status === 'done'));
});

test('ledger item owner can be reassigned (scoped ownership)', () => {
  const baton = freshBaton();
  const items = baton.getLedgerItems();
  const r = baton.setLedgerItemOwner(items[0]!.id, 'agent_b');
  assert.ok(r.ok);
  assert.equal(baton.getLedgerItems().find((i) => i.id === items[0]!.id)!.owner, 'agent_b');
});

test('agent assignment is scoped and names checkpoint revision + goal version', () => {
  const baton = freshBaton();
  baton.reviseGoal('updated goal');
  const r = baton.setAssignment({
    baseRevision: 2,
    agentId: 'agent_b',
    parentId: 'agent_a',
    task: 'review migration',
    permittedActions: ['read', 'edit'],
    permittedTargets: ['src/billing.ts'],
    expectedDeliverable: 'review report',
  });
  assert.ok(r.ok);
  const a = baton.getAssignment();
  assert.ok(a);
  assert.equal(a!.agentId, 'agent_b');
  assert.equal(a!.parentId, 'agent_a');
  assert.equal(a!.task, 'review migration');
  assert.deepEqual(a!.permittedActions, ['read', 'edit']);
  assert.equal(a!.checkpointRevision, 3);
  assert.equal(a!.goalVersion, 2); // names current goal version
});

test('bounded recent context keeps verbatim entries within limit and omits older ones', () => {
  const baton = BatonState.create({
    sessionId: 'sess_recent',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 3 },
  });

  for (let i = 1; i <= 5; i++) {
    const r = baton.addRecentEntry({
      baseRevision: baton.getRevision(),
      type: 'tool_result',
      content: `verbatim content ${i}`,
    });
    assert.ok(r.ok);
  }

  const recent = baton.getBundle().recent;
  assert.equal(recent.entries.length, 3); // bounded to 3
  assert.equal(recent.entries[0]!.content, 'verbatim content 3');
  assert.equal(recent.entries[2]!.content, 'verbatim content 5');
  assert.equal(recent.omittedCount, 2); // entries 1 and 2 fell out

  // Older items remain reachable via history references
  const refs = baton.getHistoryRefs();
  assert.ok(refs.some((r) => r.kind === 'omitted'));
  assert.equal(recent.limit, 3);
});

test('all recent entries are verbatim (not summarized)', () => {
  const baton = BatonState.create({
    sessionId: 'sess_verbatim',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 10 },
  });
  const long = 'x'.repeat(500);
  baton.addRecentEntry({ baseRevision: 1, type: 'conversation', content: long });
  assert.equal(baton.getBundle().recent.entries[0]!.content, long);
  assert.equal(baton.getBundle().recent.entries[0]!.content.length, 500);
});

test('original request delivered verbatim by default; safe handling when oversized', () => {
  // Fits — full verbatim
  const baton = freshBaton();
  const delivery = baton.deliverOriginalRequest();
  assert.equal(delivery.kind, 'full');
  assert.equal(delivery.text, 'Please migrate the billing service to the new schema.');
  assert.equal(delivery.unresolved, false);

  // Oversized — explicit handling, never silent truncation
  const big = 'z'.repeat(10000);
  const baton2 = BatonState.create({
    sessionId: 'sess_big',
    systemInstructions: 'sys',
    originalRequest: big,
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxOriginalChars: 1000 },
  });
  const d2 = baton2.deliverOriginalRequest();
  assert.equal(d2.kind, 'omitted');
  assert.ok(d2.omittedWhat);
  assert.ok(d2.retrieveRef);
  assert.equal(d2.unresolved, true);
  // head + tail shown, not the whole thing silently
  assert.ok(d2.text!.includes(big.slice(0, 450)));
  assert.ok(d2.text!.includes(big.slice(-450)));
  assert.notEqual(d2.text, big);

  // Recorded explicitly as an oversized record (not dropped)
  const records = baton2.getOversizedRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0]!.reason, 'too_large');
  assert.equal(records[0]!.resolved, false);

  // Marking it resolved keeps it recorded but resolved
  assert.ok(baton2.resolveOversized(records[0]!.id));
  assert.equal(baton2.getOversizedRecords()[0]!.resolved, true);
  assert.equal(baton2.getOversizedRecords().length, 1); // still recorded, not dropped
});

test('conflict detection rejects concurrent edits to the same touched field', () => {
  const baton = freshBaton();
  // First update succeeds at revision 1 -> 2
  const r1 = baton.setCurrentState({
    baseRevision: 1,
    entries: [{ id: 'e1', fact: 'a', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  assert.ok(r1.ok);

  // Second proposal built on stale base revision 1 touches the same field -> conflict
  const r2 = baton.setCurrentState({
    baseRevision: 1, // stale: current is 2
    entries: [{ id: 'e1', fact: 'conflicting', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  assert.ok(!r2.ok);
  assert.ok(r2.conflict);
  assert.equal(r2.conflict!.baseRevision, 1);
  assert.equal(r2.conflict!.currentRevision, 2);
  assert.ok(r2.conflict!.conflictingFields.includes('currentState'));
  // Bundle unchanged
  assert.equal(baton.getRevision(), 2);
});

test('non-overlapping concurrent edits to different fields can both apply', () => {
  const baton = freshBaton();
  // currentState at revision 1 -> 2
  const r1 = baton.setCurrentState({
    baseRevision: 1,
    entries: [{ id: 'e1', fact: 'a', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  assert.ok(r1.ok);

  // ledger proposal built on base revision 1 touches only 'ledger', which was
  // not modified since revision 1 -> should apply (revision 2 -> 3)
  const r2 = baton.addLedgerItem({ baseRevision: 1, text: 'ledger item', owner: 'agent_a' });
  assert.ok(r2.ok);
  assert.equal(baton.getRevision(), 3);
});

test('stale base is rejected only when a touched field changed since that revision', () => {
  const baton = freshBaton();
  baton.reviseGoal('new goal'); // revision 2, touched foundation only

  // currentState was NOT modified since revision 1 -> per-field, no conflict -> merges
  const merged = baton.setCurrentState({
    baseRevision: 1,
    entries: [{ id: 'e1', fact: 'a', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  assert.ok(merged.ok);
  assert.equal(baton.getRevision(), 3);

  // Now a proposal touching currentState with an even older base conflicts
  const r = baton.setCurrentState({
    baseRevision: 2,
    entries: [{ id: 'e1', fact: 'conflicting', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }],
  });
  assert.ok(!r.ok);
  assert.ok(r.conflict);
  assert.ok(r.conflict!.conflictingFields.includes('currentState'));
  assert.equal(baton.getRevision(), 3);
});

test('accepted updates append to durable history with restorable checkpoints', () => {
  const baton = freshBaton();
  baton.reviseGoal('goal B');
  baton.surfaceDrift('some drift');
  const checkpoints = baton.getCheckpoints();
  assert.equal(checkpoints.length, 3); // initial + 2 accepted updates
  assert.equal(checkpoints[0]!.revision, 1);
  assert.equal(checkpoints[1]!.revision, 2);
  assert.equal(checkpoints[2]!.revision, 3);
  assert.equal(checkpoints[2]!.foundation.canonicalGoal.text, 'goal B');
});

test('restore creates a new revision preserving the current goal (does not reinstate old goal)', () => {
  const baton = freshBaton();
  baton.reviseGoal('current canonical goal'); // revision 2, goal v2
  // Mutate state at revision 2
  baton.setCurrentState({
    baseRevision: 2,
    entries: [{ id: 'e1', fact: 'later fact', evidenceRefs: [], verified: true, updatedAt: new Date().toISOString() }],
  }); // revision 3

  // Restore revision 1 (the original checkpoint) as a new revision
  const restored = baton.restoreRevision(1);
  assert.equal(restored.revision, 4); // new revision
  // Goal preserved — old goal NOT reinstated
  assert.equal(restored.foundation.canonicalGoal.text, 'current canonical goal');
  assert.equal(restored.goalVersion, 2);
  // Other parts restored from revision 1
  assert.equal(restored.currentState.entries.length, 0);
  assert.equal(baton.getRevision(), 4);

  // History is never rewritten — all checkpoints still present
  assert.equal(baton.getCheckpoints().length, 4);
});

test('restore of unknown revision throws', () => {
  const baton = freshBaton();
  assert.throws(() => baton.restoreRevision(999));
});

test('stable references: history refs carry kind, pointer, retrievable', () => {
  const baton = freshBaton();
  baton.recordHistoryRef({
    label: 'window reset 1',
    kind: 'window_reset',
    pointer: 'events.jsonl#seq:5',
    retrievable: true,
  });
  const refs = baton.getHistoryRefs();
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.kind, 'window_reset');
  assert.equal(refs[0]!.pointer, 'events.jsonl#seq:5');
  assert.equal(refs[0]!.retrievable, true);
  assert.ok(refs[0]!.id);
});

test('persist and reload round-trips the full bundle incl. history', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-state-'));
  try {
    const baton = BatonState.create({
      sessionId: 'sess_persist',
      sessionDir: dir,
      systemInstructions: 'sys',
      originalRequest: 'orig request',
      goal: 'goal',
      agentId: 'agent_a',
      task: 't',
      options: { maxRecentEntries: 3 },
    });
    baton.reviseGoal('revised goal');
    baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'hi' });
    await baton.save();

    const reloaded = await BatonState.load(dir);
    assert.ok(reloaded);
    const b = reloaded!.getBundle();
    assert.equal(b.revision, 3);
    assert.equal(b.goalVersion, 2);
    assert.equal(b.foundation.canonicalGoal.text, 'revised goal');
    assert.equal(b.foundation.originalRequest, 'orig request');
    assert.equal(b.recent.entries.length, 1);
    assert.equal(b.recent.entries[0]!.content, 'hi');
    // History checkpoints restored
    assert.equal(reloaded!.getCheckpoints().length, 3);
    assert.equal(reloaded!.getGoalVersion(), 2);
    assert.equal(reloaded!.goalIsCanonical(2), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reload preserves the immutable original request and oversized records', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-oversized-'));
  try {
    const big = 'q'.repeat(5000);
    const baton = BatonState.create({
      sessionId: 'sess_o',
      sessionDir: dir,
      systemInstructions: 'sys',
      originalRequest: big,
      goal: 'g',
      agentId: 'a',
      task: 't',
      options: { maxOriginalChars: 500 },
    });
    baton.deliverOriginalRequest();
    await baton.save();

    const reloaded = await BatonState.load(dir);
    assert.ok(reloaded);
    assert.equal(reloaded!.getOriginalRequest(), big); // immutable, intact
    assert.equal(reloaded!.getOversizedRecords().length, 1);
    assert.equal(reloaded!.getOversizedRecords()[0]!.reason, 'too_large');
    assert.equal(reloaded!.getOversizedRecords()[0]!.resolved, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('load returns null when no stored baton exists', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-empty-'));
  try {
    assert.equal(await BatonState.load(dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writes are serialized per session directory', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-serial-'));
  try {
    const baton = BatonState.create({
      sessionId: 'sess_serial',
      sessionDir: dir,
      systemInstructions: 'sys',
      originalRequest: 'orig',
      goal: 'g',
      agentId: 'a',
      task: 't',
    });
    // Fire many saves concurrently — they must serialize without corruption
    await Promise.all(Array.from({ length: 20 }, () => baton.save()));
    const reloaded = await BatonState.load(dir);
    assert.ok(reloaded);
    assert.equal(reloaded!.getBundle().sessionId, 'sess_serial');
    const raw = await readFile(path.join(dir, 'baton-checkpoints', '1.json'), 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.sessionId, 'sess_serial');
    assert.equal(parsed.revision, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent conflicting updates serialized — one wins, other records conflict', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-conflict-'));
  try {
    const baton = BatonState.create({
      sessionId: 'sess_c',
      sessionDir: dir,
      systemInstructions: 'sys',
      originalRequest: 'orig',
      goal: 'g',
      agentId: 'a',
      task: 't',
    });
    const results = await Promise.all([
      baton.setCurrentState({ baseRevision: 1, entries: [{ id: 'e1', fact: 'a', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }] }),
      baton.setCurrentState({ baseRevision: 1, entries: [{ id: 'e1', fact: 'b', evidenceRefs: [], verified: false, updatedAt: new Date().toISOString() }] }),
    ]);
    const successes = results.filter((r) => r.ok);
    const conflicts = results.filter((r) => !r.ok);
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 1);
    assert.equal(baton.getRevision(), 2);
    assert.equal(baton.getBundle().currentState.entries.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deliverOriginalRequest supports a custom fit callback and retrieveRef override', () => {
  const original = 'A'.repeat(5000);
  const baton = BatonState.create({
    sessionId: 'sess_fit',
    systemInstructions: 'sys',
    originalRequest: original,
    goal: 'g',
    agentId: 'a',
    task: 't',
    options: { maxOriginalChars: 1000 },
  });

  // fit says it fits -> full verbatim delivered
  const fits = baton.deliverOriginalRequest({ fit: () => true });
  assert.equal(fits.kind, 'full');
  assert.equal(fits.text, original);

  // fit says it doesn't fit -> omitted, explicit retrieveRef override used
  const omitted = baton.deliverOriginalRequest({
    fit: () => false,
    retrieveRef: 'spill/original-request.txt',
  });
  assert.equal(omitted.kind, 'omitted');
  assert.equal(omitted.retrieveRef, 'spill/original-request.txt');
  assert.equal(omitted.unresolved, true);
  assert.ok(omitted.text!.includes(original.slice(0, 450)));
  assert.ok(omitted.text!.includes(original.slice(-450)));

  // maxOriginalChars override controls the threshold
  const big = baton.deliverOriginalRequest({ maxOriginalChars: 10000 });
  assert.equal(big.kind, 'full');
});

test('recordOversizedRecord marks first/later user inputs explicitly (never dropped)', () => {
  const baton = freshBaton();
  const r = baton.recordOversizedRecord({
    baseRevision: 1,
    reason: 'giant_input',
    omittedWhat: 'first 20000 bytes of a 50000-byte pasted log',
    retrieveRef: 'spill/original-request.txt',
  });
  assert.ok(r.ok);
  const records = baton.getOversizedRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0]!.reason, 'giant_input');
  assert.equal(records[0]!.retrieveRef, 'spill/original-request.txt');
  assert.equal(records[0]!.resolved, false);
  assert.ok(baton.resolveOversized(records[0]!.id));
  assert.equal(baton.getOversizedRecords()[0]!.resolved, true);
  assert.equal(records[0]!.resolved, false, 'previous snapshots stay immutable');
});

test('syncLedger replaces pending items while preserving completed items', () => {
  const baton = freshBaton();
  // Complete the initial ledger item
  const initial = baton.getLedgerItems()[0]!.id;
  baton.markLedgerDone(initial, 'done');

  const r = baton.syncLedger({
    baseRevision: baton.getRevision(),
    items: [
      { text: 'new task 1', status: 'in-progress', owner: 'agent_a' },
      { text: 'new task 2', status: 'todo', owner: 'unassigned' },
    ],
  });
  assert.ok(r.ok);

  const items = baton.getLedgerItems();
  const completed = items.filter((i) => i.status === 'done');
  assert.equal(completed.length, 1); // preserved, never deleted
  assert.equal(completed[0]!.id, initial);
  const pending = items.filter((i) => i.status !== 'done');
  assert.equal(pending.length, 2);
});

test('history durability: checkpoints survive goal revision, drift, and restore', () => {
  const baton = freshBaton();
  baton.reviseGoal('goal B');
  baton.surfaceDrift('drift detected');
  baton.restoreRevision(1);

  const checkpoints = baton.getCheckpoints();
  assert.equal(checkpoints.length, 4); // initial + reviseGoal + surfaceDrift + restore
  // History is never rewritten: every checkpoint remains
  assert.equal(checkpoints[0]!.revision, 1);
  assert.equal(checkpoints[1]!.revision, 2);
  assert.equal(checkpoints[2]!.revision, 3);
  assert.equal(checkpoints[3]!.revision, 4);
  // Restored revision preserves the current goal (v2), not the old goal (v1)
  assert.equal(checkpoints[3]!.foundation.canonicalGoal.text, 'goal B');
  assert.equal(checkpoints[3]!.goalVersion, 2);
});

test('getRecentEntry returns a clone from the current bounded window', () => {
  const baton = BatonState.create({
    sessionId: 'sess_recent_get',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 5 },
  });
  const r = baton.addRecentEntry({
    baseRevision: baton.getRevision(),
    type: 'tool_result',
    content: 'needle content to retrieve',
    evidenceRef: 'events.jsonl#7',
  });
  assert.ok(r.ok);
  const entryId = baton.getBundle().recent.entries[0]!.id;
  const entry = baton.getRecentEntry(entryId);
  assert.ok(entry);
  assert.equal(entry!.content, 'needle content to retrieve');
  assert.equal(entry!.evidenceRef, 'events.jsonl#7');
  // Clone is a copy, not a live reference
  entry!.content = 'mutated';
  assert.equal(baton.getBundle().recent.entries[0]!.content, 'needle content to retrieve');
});

test('getRecentEntry retrieves an evicted entry from an immutable checkpoint', () => {
  const baton = BatonState.create({
    sessionId: 'sess_evict_get',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 2 },
  });
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'first entry', evidenceRef: 'events.jsonl#1' });
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'second entry', evidenceRef: 'events.jsonl#2' });
  // Adding a third evicts the first
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'third entry', evidenceRef: 'events.jsonl#3' });
  // First entry is no longer in the current window
  assert.equal(baton.getBundle().recent.entries.length, 2);
  assert.ok(!baton.getBundle().recent.entries.some((e) => e.content === 'first entry'));
  // But it is retrievable from a checkpoint
  const entry = baton.getRecentEntry(baton.getBundle().recent.entries[0]!.id === 'x' ? '' : 'nonexistent');
  assert.equal(entry, null);
  const firstId = baton.getCheckpoints()[1]!.recent.entries.find((e) => e.content === 'first entry')!.id;
  const retrieved = baton.getRecentEntry(firstId);
  assert.ok(retrieved);
  assert.equal(retrieved!.content, 'first entry');
  assert.equal(retrieved!.evidenceRef, 'events.jsonl#1');
});

test('getRecentEntry retrieves exact content after persist and reload', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-reopen-'));
  try {
    const baton = BatonState.create({
      sessionId: 'sess_reopen',
      sessionDir: dir,
      systemInstructions: 'sys',
      originalRequest: 'orig',
      goal: 'goal',
      agentId: 'agent_a',
      task: 't',
      options: { maxRecentEntries: 2 },
    });
    baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'old exact content to survive reopen', evidenceRef: 'events.jsonl#9' });
    baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'newer entry', evidenceRef: 'events.jsonl#10' });
    // Add one more to evict the first
    baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'newest entry', evidenceRef: 'events.jsonl#11' });
    await baton.save();

    const reloaded = await BatonState.load(dir);
    assert.ok(reloaded);
    // First entry was evicted from current window but survives in a checkpoint
    const checkpoints = reloaded!.getCheckpoints();
    const firstEntry = checkpoints.some((c) => c.recent.entries.some((e) => e.content === 'old exact content to survive reopen'));
    assert.ok(firstEntry, 'evicted entry must survive in an immutable checkpoint');
    // Retrieve by id from checkpoint
    const firstId = checkpoints.find((c) => c.recent.entries.some((e) => e.content === 'old exact content to survive reopen'))!.recent.entries.find((e) => e.content === 'old exact content to survive reopen')!.id;
    const retrieved = reloaded!.getRecentEntry(firstId);
    assert.ok(retrieved);
    assert.equal(retrieved!.content, 'old exact content to survive reopen');
    assert.equal(retrieved!.evidenceRef, 'events.jsonl#9');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default maxRecentBytes is 24 KiB and evicts by byte bound', () => {
  const baton = BatonState.create({
    sessionId: 'sess_bytes',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 100 },
  });
  assert.equal(baton.getBundle().recent.maxRecentBytes, undefined, 'bundle does not override default byte limit');
  // Default maxRecentBytes is applied internally (24 KiB)
  const big1 = 'a'.repeat(20000);
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: big1 });
  assert.equal(baton.getBundle().recent.entries.length, 1);
  const big2 = 'b'.repeat(20000);
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: big2 });
  // 40000 bytes > 24 KiB -> oldest evicted
  assert.equal(baton.getBundle().recent.entries.length, 1);
  assert.equal(baton.getBundle().recent.entries[0]!.content, big2);
  assert.equal(baton.getBundle().recent.omittedCount, 1);
});

test('setRecentLimit records retrievable references for evicted entries', () => {
  const baton = BatonState.create({
    sessionId: 'sess_limit',
    systemInstructions: 'sys',
    originalRequest: 'orig',
    goal: 'goal',
    agentId: 'agent_a',
    task: 't',
    options: { maxRecentEntries: 10 },
  });
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'dropped by limit', evidenceRef: 'events.jsonl#50' });
  baton.addRecentEntry({ baseRevision: baton.getRevision(), type: 'conversation', content: 'kept' });
  baton.setRecentLimit(1);
  assert.equal(baton.getBundle().recent.entries.length, 1);
  assert.equal(baton.getBundle().recent.entries[0]!.content, 'kept');
  const refs = baton.getHistoryRefs();
  assert.ok(refs.some((r) => r.kind === 'omitted' && r.pointer === 'events.jsonl#50' && r.retrievable === true));
});


test('a duplicate immutable save succeeds but a conflicting revision remains unchanged', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-save-collision-'));
  try {
    const baton = freshBaton({ sessionDir: dir });
    await baton.save();
    const rival = (await BatonState.load(dir))!;
    const update = { baseRevision: 1, content: 'same message', type: 'conversation' as const };
    baton.addRecentEntry(update);
    rival.addRecentEntry({ ...update, content: 'different message' });
    await baton.save();
    const target = path.join(dir, 'baton-checkpoints', '2.json');
    const saved = await readFile(target, 'utf8');
    await assert.rejects(rival.save(), { name: 'Error', message: /checkpoint changed while saving/ });
    assert.equal(await readFile(target, 'utf8'), saved);
    // Simulate publication succeeding before the writer advances its in-memory watermark.
    Object.assign(baton, { persistedRevision: 1 });
    await baton.save();
    assert.equal(await readFile(target, 'utf8'), saved);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
