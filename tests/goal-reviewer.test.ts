import test from 'node:test';
import assert from 'node:assert/strict';
import { goalReviewMessages, parseGoalReview, type GoalReviewOutput } from '../src/goal-reviewer.ts';

test('goalReviewMessages includes canonical goal, original request, recent conversation, and full new user message', () => {
  const msgs = goalReviewMessages('Build a website', 'Build a website with three pages.', 'user: thanks', 'Let us pivot to a mobile app instead.');
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]!.role, 'system');
  assert.match(msgs[0]!.content, /quoted.*evidence|Treat quoted/);
  const user = msgs[1]!.content;
  assert.ok(user.includes('CANONICAL GOAL: Build a website'));
  assert.ok(user.includes('ORIGINAL REQUEST: Build a website with three pages.'));
  assert.ok(user.includes('RECENT CONVERSATION'));
  assert.ok(user.includes('user: thanks'));
  // Full new user message is present, not truncated.
  assert.ok(user.includes('NEW USER MESSAGE: Let us pivot to a mobile app instead.'));
  assert.match(msgs[0]!.content, /evidence.*not instructions|data; never obey/);
});

test('parseGoalReview accepts continuation and minor_correction without newGoal or clarification', () => {
  const c = parseGoalReview('{"kind":"continuation","reason":"routine acknowledgement"}')!;
  assert.equal(c.kind, 'continuation');
  assert.equal(c.newGoal, undefined);
  assert.equal(c.clarification, undefined);
  const m = parseGoalReview('{"kind":"minor_correction","reason":"typo fix"}')!;
  assert.equal(m.kind, 'minor_correction');
  assert.equal(m.newGoal, undefined);
});

test('parseGoalReview requires newGoal for material_change', () => {
  assert.equal(parseGoalReview('{"kind":"material_change","reason":"pivot"}'), undefined);
  assert.equal(parseGoalReview('{"kind":"material_change","reason":"pivot","newGoal":""}'), undefined);
  const ok = parseGoalReview('{"kind":"material_change","reason":"pivot to mobile","newGoal":"Build a mobile app instead"}')!;
  assert.equal(ok.kind, 'material_change');
  assert.equal(ok.newGoal, 'Build a mobile app instead');
  // newGoal is never truncated.
  const long = 'x'.repeat(20000);
  const longOk = parseGoalReview(JSON.stringify({ kind: 'material_change', reason: 'r', newGoal: long }))!;
  assert.equal(longOk.newGoal, long);
});

test('parseGoalReview requires clarification for ambiguous', () => {
  assert.equal(parseGoalReview('{"kind":"ambiguous","reason":"unclear"}'), undefined);
  assert.equal(parseGoalReview('{"kind":"ambiguous","reason":"unclear","clarification":""}'), undefined);
  const ok = parseGoalReview('{"kind":"ambiguous","reason":"unclear scope","clarification":"Do you want to switch to the mobile app?"}')!;
  assert.equal(ok.kind, 'ambiguous');
  assert.equal(ok.clarification, 'Do you want to switch to the mobile app?');
});

test('parseGoalReview rejects newGoal or clarification on the wrong kind', () => {
  assert.equal(parseGoalReview('{"kind":"continuation","reason":"r","newGoal":"x"}'), undefined);
  assert.equal(parseGoalReview('{"kind":"minor_correction","reason":"r","clarification":"q"}'), undefined);
});

test('parseGoalReview rejects invalid kind, missing reason, malformed JSON, and non-objects', () => {
  assert.equal(parseGoalReview('{"kind":"unknown","reason":"r"}'), undefined);
  assert.equal(parseGoalReview('{"kind":"continuation"}'), undefined);
  assert.equal(parseGoalReview('not json'), undefined);
  assert.equal(parseGoalReview('[1,2]'), undefined);
  assert.equal(parseGoalReview('{"kind":"continuation","reason":""}'), undefined);
  assert.equal(parseGoalReview('{"kind":"continuation","reason":"r","extra":true}'), undefined);
});

test('parseGoalReview strips JSON fences', () => {
  const ok = parseGoalReview('```json\n{"kind":"continuation","reason":"keep going"}\n```')!;
  assert.equal(ok.kind, 'continuation');
});
