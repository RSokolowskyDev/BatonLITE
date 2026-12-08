import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clefChecker, extractClaims, isQuotedCorrection, reviewEvidence } from '../src/evidence-check.ts';

test('quoted corrections of earlier claims are not re-scored as claims', () => {
  const answer = [
    '1. **"canBacktrack = backTrackable.size() > 1"** \u2014 Incorrect. The stepwise canBacktrack also allows i != iMandatory.',
    '"If no pair works, returns false (line 451)." \u2014 The logic is right but the line number is wrong.',
    '5. **"The original backTrack never does this: it always resumes from lastMandatory"** \u2014 Mostly correct but incomplete.',
    'The original backTrack computes from lastMandatory and updates newEdges after it.',
  ].join('\n');
  const claims = extractClaims(answer);
  assert.ok(!claims.some(c => /Incorrect|line number is wrong|Mostly correct/.test(c)), JSON.stringify(claims));
  assert.ok(claims.includes('The stepwise canBacktrack also allows i != iMandatory.'));
  assert.ok(claims.includes('The original backTrack computes from lastMandatory and updates newEdges after it.'));
  assert.equal(isQuotedCorrection('The function backTrack returns "ok" when routing succeeds.'), false);
});

test('only contradicted claims are retried; not_shown and summaries are recorded', async () => {
  const observations = [{ ref: 'r1', text: 'int lastMandatory = 0;\nstd::vector<int> backTrackable({0});' }];
  const answer = 'lastMandatory is set to 0 in repairCurrentRoute. lastMandatory is set to 1 in repairCurrentRoute. The backTrackable vector is resized by backTrackStepwise later on.';
  const checker = async (pairs: Array<{ claim: string }>) => pairs.map(p =>
    /to 0/.test(p.claim) ? { supported: 0.9, contradicted: 0.05, not_shown: 0.03, not_checkable: 0.02 }
    : /to 1/.test(p.claim) ? { supported: 0.05, contradicted: 0.9, not_shown: 0.03, not_checkable: 0.02 }
    : { supported: 0.1, contradicted: 0.2, not_shown: 0.65, not_checkable: 0.05 });
  const r = await reviewEvidence({ answer, workspace: '/nonexistent', observations, checker });
  assert.deepEqual(r.weakClaims.map(w => w.claim), ['lastMandatory is set to 1 in repairCurrentRoute.']);
  assert.deepEqual(r.unsettledClaims.map(w => w.label), ['not_shown']);
  assert.match(r.steer ?? '', /contradicts/);
});

test('Clef request follows the decision-model contract: model selector, structured state, batched choice questions', async () => {
  const calls: any[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body); calls.push(body);
    const answers = Object.fromEntries(Object.keys(body.questions).map(k => [k, { type: 'choice', choice: 'supported',
      probabilities: { supported: 0.8, contradicted: 0.1, not_shown: 0.05, not_checkable: 0.05 }, confidence: 0.7 }]));
    return new Response(JSON.stringify({ result: { answers } }), { status: 200 });
  }) as any;
  try {
    const check = clefChecker({ accountBase: 'https://x', apiKey: 'k', model: '@cf/cloudflare/clef-flash' });
    const out = await check([{ document: 'A', claim: 'one' }, { document: 'A', claim: 'two' }, { document: 'B', claim: 'three' }]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'clef-flash');
    assert.deepEqual(Object.values(calls[0].state.claims), ['one', 'two']);
    assert.equal(calls[0].questions.c0.type, 'choice');
    assert.deepEqual(Object.keys(calls[0].questions.c0.criteria), ['supported', 'contradicted', 'not_shown', 'not_checkable']);
    assert.equal((out[2] as any).supported, 0.8);
  } finally { globalThis.fetch = orig; }
});

test('logical || in code is not split as a table separator', () => {
  const claims = extractClaims('The stepwise canBacktrack is backTrackable.size() > 1 || i != iMandatory in repairCurrentRoute.');
  assert.deepEqual(claims, ['The stepwise canBacktrack is backTrackable.size() > 1 || i != iMandatory in repairCurrentRoute.']);
});


test('a fenced source excerpt is evidence, not another proposition sent to Clef', async () => {
  const snippet = '    return this.read_buffer(input, options);';
  const document = ['function load_records(input, options) {', snippet, '}'].join('\n');
  const answer = ['The load_records function returns what read_buffer returns.', '```js', snippet, '```'].join('\n');
  const seen: string[] = [];
  const review = await reviewEvidence({ answer, workspace: '/nonexistent', observations: [{ ref: 'r1', text: document }],
    checker: async pairs => pairs.map(({ claim }) => { seen.push(claim); return claim.includes('this.read_buffer') ? 0.01 : 0.99; }),
  });
  assert.deepEqual(seen, ['The load_records function returns what read_buffer returns.']);
  assert.equal(review.weakClaims.length, 0);
});

test('negative behavioral assertions are checked, but uncertainty is not asserted fact', async () => {
  const claim = 'The cancel_pending path did not resume the queued request.';
  const review = await reviewEvidence({
    answer: claim + ' I could not verify whether cancel_pending resumes other requests.',
    workspace: '/nonexistent',
    observations: [{ ref: 'r1', text: 'function cancel_pending(request) { resume_request(request); }' }],
    checker: async pairs => {
      assert.deepEqual(pairs.map(p => p.claim), [claim]);
      return [{ supported: 0.01, contradicted: 0.97, not_shown: 0.01, not_checkable: 0.01 }];
    },
  });
  assert.deepEqual(review.weakClaims.map(c => c.claim), [claim]);
  assert.equal(review.checker, 'scored');
});
