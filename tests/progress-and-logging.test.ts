import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConversationLogger } from '../src/logger.ts';
import { StallDetector, TaskLedger } from '../src/progress-ledger.ts';

test('TaskLedger formats raw pipe-delimited text without markdown and rolls up completed phases', () => {
  const ledger = new TaskLedger('migrate billing');
  ledger.setPlan([
    { step: 's1', files: ['a.ts'] },
    { step: 's2', files: ['b.ts'] },
    { step: 's3', files: ['c.ts'] },
    { step: 's4', files: ['d.ts'] },
    { step: 's5', files: ['e.ts'] },
    { step: 's6', files: ['f.ts'] },
    { step: 's7', files: ['g.ts'] },
  ]);
  for (let i = 1; i <= 6; i++) {
    ledger.markDone(String(i), 'ok');
  }
  const raw = ledger.formatRaw();
  assert.match(raw, /^GOAL: migrate billing/);
  assert.match(raw, /DONE_PHASE\(1-5\):/);
  assert.equal(raw.includes('**'), false);
  assert.equal(raw.includes('- [ ]'), false);

  const reparsed = TaskLedger.parseRaw(raw);
  assert.equal(reparsed.getGoal(), 'migrate billing');
  assert.equal(reparsed.getActiveTask()?.id, '7');
});

test('StallDetector escalates at 2 failures (Stage 1) and +2 failures (Stage 2 -> pause_for_user)', () => {
  const detector = new StallDetector(2);
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'ENOENT', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'ENOENT', filesChangedCount: 0, taskCompleted: false }), 'stage_1_guide_and_reset');
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'ENOENT', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'ENOENT', filesChangedCount: 0, taskCompleted: false }), 'pause_for_user');
  // Once stage 2 is reached, further identical failures keep pausing (same model, no fallback).
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'ENOENT', filesChangedCount: 0, taskCompleted: false }), 'pause_for_user');
});

test('StallDetector keeps the same model and pauses rather than falling back after stage 2', () => {
  const detector = new StallDetector(2);
  // Two consecutive stall thresholds are hit before any guidance can resolve it.
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'same_err', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'same_err', filesChangedCount: 0, taskCompleted: false }), 'stage_1_guide_and_reset');
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'same_err', filesChangedCount: 0, taskCompleted: false }), 'none');
  const stage2 = detector.observeStep({ taskId: '1', exitCode: 1, errorSignature: 'same_err', filesChangedCount: 0, taskCompleted: false });
  assert.equal(stage2, 'pause_for_user');
  // After stage 2 the detector signals a pause; recovery is driven by user guidance,
  // not by an automatic model switch/fallback.
  assert.equal(detector.observeStep({ taskId: '1', exitCode: 0, errorSignature: undefined, filesChangedCount: 1, taskCompleted: false }), 'none');
});

test('StallDetector does not falsely stall read-only inspection steps with advancing output', () => {
  const detector = new StallDetector(2);
  for (let i = 1; i <= 5; i++) {
    assert.equal(
      detector.observeStep({
        taskId: '1',
        exitCode: 0,
        outputSignature: `window_${i}_content`,
        filesChangedCount: 0,
        taskCompleted: false,
      }),
      'none',
    );
  }
});

test('ConversationLogger writes lock-free concurrent sessions and resumes post-reset tail', async () => {
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-logs-'));
  try {
    const logger = new ConversationLogger(logRoot);

    // 8 concurrent sessions writing atomic meta.json
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        logger.createSession({
          sessionId: `sess_${i}`,
          workspace: '/tmp/repo-a',
          goal: `goal ${i}`,
          model: 'local-24b',
          targetContextLimit: 16384,
          charsPerToken: 3.1,
        }),
      ),
    );

    const listed = await logger.listSessions();
    assert.equal(listed.length, 8);

    // Log pre-reset + window_reset + post-reset events on sess_0
    const s0 = created[0]!;
    await logger.appendEvent(s0.dir, { seq: 1, ts: 't1', type: 'user_message', data: { content: 'old' } });
    await logger.appendEvent(s0.dir, {
      seq: 2,
      ts: 't2',
      type: 'window_reset',
      data: { stateSummary: 'fact A', guideBlock: 'FIX: check x' },
    });
    await logger.appendEvent(s0.dir, { seq: 3, ts: 't3', type: 'assistant_message', data: { content: 'new' } });
    await logger.writeLedgerSnapshot(s0.dir, 'GOAL: goal 0\n1|now|goal 0|src/x.ts');
    await logger.appendSubagentEvent(s0.dir, 'w_1', { step: 1, ok: true });

    const resumed = await logger.resumeSession('sess_0');
    assert.ok(resumed);
    if (!resumed) throw new Error('expected resumed session');
    assert.equal(resumed.allEventsCount, 3);
    assert.equal(resumed.postResetEvents.length, 1);
    assert.equal(resumed.lastStateSummary, 'fact A');
    assert.equal(resumed.lastGuideBlock, 'FIX: check x');
    assert.equal(resumed.ledger.getActiveTask()?.files[0], 'src/x.ts');
  } finally {
    await rm(logRoot, { recursive: true, force: true });
  }
});
