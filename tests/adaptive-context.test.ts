import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptiveLocalProfile, AssignmentGates, evidenceAdvice, workingWindow } from '../src/adaptive-context.ts';
import { ResourcePoolScheduler } from '../src/subagents.ts';

test('soft start, direct growth, pool and engine bounds; cloud excluded', () => {
  const p = { id: 'omlx', kind: 'local' as const, name: 'local', model: 'model-oq3e-mtp', apiKey: '', baseUrl: 'http://localhost:8000/v1' };
  assert.ok(adaptiveLocalProfile(p, true));
  assert.ok(!adaptiveLocalProfile({...p, kind:'cloud'}, true));
  assert.ok(!adaptiveLocalProfile(p, false));
  assert.deepEqual([100, 19000, 40000].map(v => workingWindow(v, 32768, 65536)), [12288,19000,32768]);
  assert.equal(workingWindow(30000,32768,15000),15000);
});

test('gates allow finish, reassess handoff, avoid repeating and handle skipped gates', () => {
  const g = new AssignmentGates();
  assert.ok(!g.inspect(25000,'a',1,9000).rebuild);
  assert.ok(g.inspect(25000,'b',1,9000).rebuild);
  assert.ok(!g.inspect(25000,'b',3,9000).rebuild);
  assert.ok(g.inspect(29000,'b',3,9000).rebuild);
  assert.ok(!g.inspect(5000,'b',2,2000).crossed);
  assert.ok(g.inspect(40000,'b',2,9000).rebuild);
});

test('advice needs current revision, concrete mismatch and known evidence', () => {
  const review={revision:4,verdict:'drift',ref:'events#9',mismatch:'Different unit',next:'Verify units'};
  const check=(s:string)=>evidenceAdvice(s,4,['events#9']);
  assert.match(check(JSON.stringify(review))!,/Verify units/);
  for(const overrides of [{revision:3},{verdict:'on_course'},{verdict:'insufficient'},{ref:'missing'}]) assert.equal(check(JSON.stringify({...review,...overrides})),undefined);
  assert.equal(check('{'),undefined);
});

test('sequential local slot survives failure and skips cancelled inference', async () => {
  const pool = new ResourcePoolScheduler(32768); const order:string[]=[];
  const first=pool.localCall(undefined,async()=>{await new Promise(r=>setTimeout(r,5));order.push('first');throw Error('test');});
  const second=pool.localCall(AbortSignal.abort(),async()=>order.push('aborted'));
  const third=pool.localCall(undefined,async()=>order.push('third'));
  await Promise.allSettled([first,second,third]); assert.deepEqual(order,['first','third']);
});
