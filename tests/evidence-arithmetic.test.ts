import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStatedArithmetic, evalArithmetic, foldArithmetic, reviewEvidence } from '../src/evidence-check.ts';

test('arithmetic is evaluated by code', () => {
  assert.equal(evalArithmetic('60.0 * 10.0'), 600);
  assert.equal(evalArithmetic('(1 + 2) * 4 / 2'), 6);
  assert.equal(evalArithmetic('600'), undefined);
  assert.equal(foldArithmetic('double x = 60.0 * 10.0;'), 'double x = 60.0 * 10.0 [= 600];');
  assert.equal(foldArithmetic('version 1.2.3 and foo_2 * bar'), 'version 1.2.3 and foo_2 * bar');
  assert.deepEqual(checkStatedArithmetic('so 60.0 * 10.0 = 600 seconds').map(a => a.ok), [true]);
  assert.deepEqual(checkStatedArithmetic('so 60 * 10 = 500').map(a => a.ok), [false]);
});

test('checker sees evaluated arithmetic; wrong arithmetic fails without the checker', async () => {
  const seen: string[] = [];
  const checker = async (pairs: Array<{ document: string; claim: string }>) => {
    for (const p of pairs) seen.push(p.document + ' || ' + p.claim);
    return pairs.map(() => 0.9);
  };
  const observations = [{ ref: 'a.cc', text: 'double horizon_s = 60.0 * 10.0;\nint stepCount = 3;' }];
  const good = await reviewEvidence({ answer: 'In a.cc the horizon_s value is 60.0 * 10.0 = 600 seconds.', workspace: '/nonexistent', observations, checker });
  assert.equal(good.weakClaims.length, 0);
  assert.ok(seen.length > 0 && seen.every(s => s.includes('[= 600]')));
  const bad = await reviewEvidence({ answer: 'In a.cc the horizon_s value is 60.0 * 10.0 = 500 seconds.', workspace: '/nonexistent', observations, checker });
  assert.equal(bad.weakClaims.length, 1);
  assert.match(bad.weakClaims[0]!.source, /= 600, not 500/);
});
