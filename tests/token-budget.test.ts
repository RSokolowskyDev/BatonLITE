import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TokenBudgeter } from '../src/token-budget.ts';

test('TokenBudgeter calibrates from usage and enforces compactionReserve', () => {
  const budgeter = new TokenBudgeter(3.0);
  const msgs = [
    { role: 'system' as const, content: 'A'.repeat(300) },
    { role: 'user' as const, content: 'B'.repeat(600) },
  ];

  // Fallback estimate before exact usage
  const initialEst = budgeter.estimateMessagesTokens(msgs);
  assert.ok(initialEst > 250);

  // Calibrate from observed prompt_tokens
  budgeter.recordUsage(msgs, { promptTokens: 241, completionTokens: 20 });
  assert.equal(budgeter.getLastExactPromptTokens(), 241);
  assert.ok(budgeter.getCalibration() > 3.0);

  const policy = {
    targetContextLimit: 1000,
    minOutputTokens: 300,
    safetyMargin: 100,
    compactionReserve: 250,
  };
  // No fixed per-reply cap: a reply gets ALL remaining room (1000 - input - 100 - 250).
  const estIn = budgeter.estimateMessagesTokens(msgs);
  assert.equal(budgeter.computeAllowedOutputTokens(msgs, policy), 1000 - estIn - 100 - 250);
  // Compaction only when remaining room < minimum useful reply (300).
  const bigMsgs = [{ role: 'user' as const, content: 'X'.repeat(2000) }];
  assert.equal(budgeter.needsCompaction(bigMsgs, policy), true);
  assert.equal(budgeter.needsCompaction(msgs, policy), false);
  // The runaway guard is the only upper bound, and only when configured.
  assert.equal(budgeter.computeAllowedOutputTokens(msgs, { ...policy, runawayGuard: 120 }), 120);
});

test('TokenBudgeter batches oversized files losslessly', async () => {
  const budgeter = new TokenBudgeter(3.0);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-batch-'));
  try {
    const file = path.join(dir, 'big.ts');
    const lines = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = "${'x'.repeat(30)}";`);
    await writeFile(file, lines.join('\n'), 'utf8');

    const batches = await budgeter.batchFileByLines(file, 400);
    assert.ok(batches.length > 2);
    const reassembled = batches.map((b) => b.content).join('\n');
    assert.equal(reassembled, lines.join('\n'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('over-budget input needs compaction even when the minimum reply setting is missing', () => {
  const b = new TokenBudgeter();
  const policy = { targetContextLimit: 16384, minOutputTokens: NaN, safetyMargin: 512, compactionReserve: 1200 };
  const messages = [{ role: 'user' as const, content: 'Evidence line\n'.repeat(10_000) }];
  assert.equal(b.computeAllowedOutputTokens(messages, policy), 0);
  assert.equal(b.needsCompaction(messages, policy), true);
  assert.ok(Number.isFinite(b.computeStepObservationCaps(1000, policy, NaN).maxInlineChars));
});
