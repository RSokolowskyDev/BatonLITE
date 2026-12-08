import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ShadowSupervisor } from '../src/supervisor-shadow.ts';

async function record(dir: string) {
  for (let i = 0; i < 100; i++) {
    const body = await readFile(path.join(dir, 'supervisor-shadow.jsonl'), 'utf8').catch(() => '');
    if (body.trim()) return body.trim().split('\n').map(line => JSON.parse(line));
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error('Shadow record missing');
}

test('shadow saves facts and MiniLM advice separately without returning instructions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'baton-shadow-'));
  try {
    const shadow = new ShadowSupervisor({ session: 'test', dir, judge: async pairs => {
      assert.equal(pairs.length, 1);
      return [{ label: 'contradiction', confidence: 0.99 }];
    } });
    shadow.observe({ id: 'events.jsonl#3', goalVersion: 1, action: 'verify replay', output: 'Replay failed', changed: false });
    assert.equal(shadow.checkpoint({ step: 2, goalVersion: 1, milestone: 'replay', claim: 'Replay was verified.', signal: 'tool-failure' }), undefined);
    const [row] = await record(dir);
    assert.equal(row.facts.advice, 'continue');
    assert.equal(row.result.advice, 'investigate');
    assert.deepEqual(row.result.matrix[0].opposing, ['events.jsonl#3']);
    assert.equal(row.fallback, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('shadow invalidates earlier evidence on change and degrades to facts on model failure', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'baton-shadow-'));
  try {
    const shadow = new ShadowSupervisor({ session: 'test', dir, judge: async () => { throw new Error('broken model'); } });
    shadow.observe({ id: 'old', goalVersion: 1, action: 'verify replay', output: 'Replay passed', changed: false });
    shadow.observe({ id: 'new', goalVersion: 1, action: 'edit replay', output: 'Replay changed', changed: true });
    shadow.checkpoint({ step: 4, goalVersion: 1, milestone: 'replay', claim: 'Replay was verified.', signal: 'exploration' });
    const [row] = await record(dir);
    assert.deepEqual(row.evidenceIds, ['new']);
    assert.equal(row.fallback, 'judge-unavailable');
    assert.deepEqual(row.result, row.facts);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('PR review scores complete reliability claims instead of the clipped task label', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'baton-shadow-'));
  try {
    const label = 'Can you review [Steady-Balance PR #121](https://github.com/CSAI-420/Steady-Balance/pull/121)? I want to know whether it';
    const shadow = new ShadowSupervisor({ session: 'review', dir, judge: async pairs => {
      assert.deepEqual(pairs.map(p => p.hypothesis), [
        'A command is not lost if a worker restarts or two workers try to pick it up around the same time.',
        'A command is not applied twice if a worker restarts or two workers try to pick it up around the same time.',
      ]);
      return pairs.map(() => ({ label: 'neutral', confidence: 0.99 }));
    } });
    shadow.observe({ id: 'events.jsonl#12', goalVersion: 1, action: 'read command handler', output: 'A worker can retry a command after a restart.', changed: false });
    const args = { step: 4, goalVersion: 1, milestone: 'review', claim: label, signal: 'exploration' as const, active: true };
    assert.equal(shadow.checkpoint(args), undefined, 'no usable claim in the label alone');
    const result = await shadow.checkpoint({ ...args, request: `${label} actually fixes polling. Could a command get lost or run twice if a worker restarts or two workers try to pick it up around the same time? Do not run tests.` });
    assert.equal(result?.judgedPairs, 2);
    const [row] = await record(dir);
    assert.ok(row.claims.every((c: { query: string }) => !/github|review|tests/.test(c.query)));
    assert.equal(row.fallback, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
