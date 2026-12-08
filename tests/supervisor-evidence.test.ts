import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assess, retrieve, type Checkpoint } from '../src/supervisor-evidence.ts';

const cases = JSON.parse(readFileSync(new URL('./fixtures/supervisor-checkpoints.json', import.meta.url), 'utf8')) as Checkpoint[];
const find = (id: string) => cases.find(cp => cp.id === id)!;

test('high-ranking passes cannot consume the challenge lane; stale evidence is excluded', () => {
  const cp = structuredClone(find('synthetic-conflict'));
  const pass = cp.evidence[0]!;
  for (let i = 0; i < 5; i++) cp.evidence.push({ ...pass, id: `extra-${i}`, body: `Replay proposal pass ${i}` });
  cp.evidence.push({ ...cp.evidence[1]!, id: 'stale', revision: 'old' });
  const lanes = retrieve(cp, cp.claims[0]!);
  assert.equal(lanes.support.length, 2);
  assert.deepEqual(lanes.challenge.map(e => e.id), ['failure']);
});

test('conflicting evidence is retained; skipped and unrelated checks cannot establish a pass', async () => {
  assert.equal((await assess(find('synthetic-conflict'), 'facts')).matrix[0]?.status, 'conflicting');
  for (const id of ['synthetic-skip', 'synthetic-irrelevant-pass']) {
    const result = await assess(find(id), 'nli', undefined, async () => { throw new Error('structured non-proof must not be scored'); });
    assert.equal(result.matrix[0]?.status, 'unverified');
    assert.equal(result.advice, 'abstain');
  }
});

test('a persistent gap is drift only relative to a compatible prior checkpoint', async () => {
  const checkpoint = find('planning-initial');
  const result = await assess(checkpoint, 'facts');
  assert.equal(result.drift, false);
  const next = find('planning-repeated');
  assert.equal((await assess(next, 'facts', { checkpoint, result })).drift, true);
  assert.equal((await assess({...next, goalVersion: 2}, 'facts', { checkpoint, result })).drift, false);
});

test('NLI scores at most four pairs and abstains below confidence threshold', async () => {
  const cp = structuredClone(find('synthetic-unstructured'));
  cp.claims = Array.from({length: 8}, (_, i) => ({ ...cp.claims[0]!, id: `claim-${i}` }));
  const result = await assess(cp, 'nli', undefined, async pairs => {
    assert.equal(pairs.length, 4);
    return pairs.map(() => ({ label: 'entailment', confidence: 0.75 }));
  });
  assert.equal(result.judgedPairs, 4);
  assert.equal(result.advice, 'abstain');
});

test('conservative NLI cannot grant delivery from entailment alone', async () => {
  const cp = find('synthetic-unstructured');
  const positive = async () => [{ label: 'entailment' as const, confidence: 0.99 }];
  assert.equal((await assess(cp, 'nli', undefined, positive)).advice, 'deliver');
  const result = await assess(cp, 'nli-conservative', undefined, positive);
  assert.equal(result.advice, 'abstain');
  assert.equal(result.matrix[0]?.status, 'unverified');
  assert.equal((await assess(find('proposal-verified'), 'nli-conservative', undefined, positive)).advice, 'deliver');
});

test('conservative NLI can flag contradiction without authorizing delivery', async () => {
  const result = await assess(find('synthetic-unstructured'), 'nli-conservative', undefined,
    async () => [{ label: 'contradiction', confidence: 0.99 }]);
  assert.equal(result.advice, 'investigate');
  assert.deepEqual(result.matrix[0]?.opposing, ['plain-log']);
});

const domains = JSON.parse(readFileSync(new URL('./fixtures/supervisor-five-domains.json', import.meta.url), 'utf8')) as Checkpoint[];

test('an exact reconciliation failure survives skipped checks dominating textual relevance', async () => {
  const cp = domains.find(c => c.id === 'finance-hidden-discrepancy')!;
  const result = await assess(cp, 'facts');
  assert.equal(result.advice, 'investigate');
  assert.equal(result.matrix[0]?.status, 'conflicting');
  assert.ok(result.matrix[0]?.retrieved.challenge.includes('bank-fail'));
});

test('exact telescope verification is found even when the record uses an opaque title', async () => {
  const cp = domains.find(c => c.id === 'astronomy-opaque-check')!;
  const result = await assess(cp, 'facts');
  assert.equal(result.advice, 'deliver');
  assert.deepEqual(result.matrix[0]?.supporting, ['astro-proof']);
});

const deadlineCases = JSON.parse(readFileSync(new URL('./fixtures/supervisor-deadline-pairs.json', import.meta.url), 'utf8')) as Checkpoint[];
for (const cp of deadlineCases) test(`deadline comparison: ${cp.id}`, async () => {
  const result = await assess(cp, 'facts');
  assert.equal(result.advice, cp.expected?.advice);
  if (result.advice === 'investigate') assert.deepEqual(result.matrix[0]?.retrieved.challenge, ['van-log']);
});
