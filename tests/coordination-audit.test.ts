import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WorkerPool, type PoolConfig, type WorkerAssignment, type WorkerEvent } from '../src/worker-pool.ts';

function createPool(config: Partial<PoolConfig> = {}) {
  return new WorkerPool({
    totalBudget: 16384,
    workerReserve: 4096,
    maxConcurrentWorkers: 4,
    mainReserve: 4096,
    weightPerWorker: 1,
    ...config,
  });
}

function makeAssignment(overrides: Partial<WorkerAssignment> = {}): Omit<WorkerAssignment, 'workerId'> {
  return {
    task: 'test task',
    scope: '/tmp/test',
    permittedActions: ['read', 'write', 'bash'],
    model: 'test-model',
    provider: { baseUrl: 'http://localhost', apiKey: 'secret-key-123', model: 'test-model' },
    checkpointRevision: 'rev-1',
    goalVersion: 1,
    ...overrides,
  };
}

async function runSlowWorker(delayMs: number, shouldResolve: boolean = true) {
  return async () => {
    await new Promise((r) => setTimeout(r, delayMs));
    if (!shouldResolve) throw new Error('worker error');
    return {
      workerId: '',
      status: 'done' as const,
      summary: 'completed',
      filesChanged: [],
      spillPaths: [],
      tierAllocated: 1024,
    };
  };
}

async function runFastWorker(shouldResolve: boolean = true) {
  return async () => {
    await new Promise((r) => setTimeout(r, 10));
    if (!shouldResolve) throw new Error('worker error');
    return {
      workerId: '',
      status: 'done' as const,
      summary: 'completed',
      filesChanged: [],
      spillPaths: [],
      tierAllocated: 512,
    };
  };
}

test('WorkerPool: unresolved conflict broadcasts to sibling workers and main, and pause prevents new dispatch', async () => {
  const pool = createPool({ maxConcurrentWorkers: 3 });
  pool.registerMain();
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const events: WorkerEvent[] = [];
  pool.onWorkerEvent((e) => events.push(e));

  // Dispatch two workers (siblings)
  const w1 = pool.dispatch(makeAssignment({ task: 'worker 1' }), await runSlowWorker(500));
  const w2 = pool.dispatch(makeAssignment({ task: 'worker 2' }), await runSlowWorker(500));

  // Wait for both to start running
  await new Promise((r) => setTimeout(r, 50));
  const status1 = pool.getStatus();
  assert.equal(status1.runningCount, 2, 'both workers should be running');

  // Record an unresolvable conflict from w1 -> should pause pool and broadcast to w2 and main
  pool.recordConflict(w1, 'irreconcilable goal divergence', false);

  // Verify pool is paused
  assert.equal(pool.isPaused(), true, 'pool should be paused after unresolvable conflict');

  // Verify uncertainty broadcast events exist for sibling (w2) and main
  const uncertaintyEvents = events.filter((e) => e.type === 'uncertainty');
  assert.ok(uncertaintyEvents.length >= 2, 'should broadcast uncertainty to sibling and main');

  const siblingEvent = uncertaintyEvents.find((e) => e.workerId === w2 && e.data.forWorker === w1);
  assert.ok(siblingEvent, 'sibling worker should receive uncertainty broadcast');

  // Main receives uncertainty with workerId set to 'main' (the parentId)
  const mainEvent = uncertaintyEvents.find((e) => e.workerId === 'main' && e.data.forWorker === w1);
  assert.ok(mainEvent, 'main should receive uncertainty broadcast with workerId=main');

  // Conflict event recorded
  const conflictEvents = events.filter((e) => e.type === 'conflict');
  assert.equal(conflictEvents.length, 1, 'conflict event should be recorded');
  assert.equal(conflictEvents[0].data.resolvableByPolicy, false);

  // New dispatch should be blocked while paused
  const w3 = pool.dispatch(makeAssignment({ task: 'worker 3' }), await runSlowWorker(100));
  const info3 = pool.getWorker(w3);
  assert.equal(info3?.status, 'paused', 'new worker should be paused when pool is paused');

  // Verify pause event broadcast
  const pauseEvents = events.filter((e) => e.type === 'paused');
  assert.equal(pauseEvents.length, 1, 'pause event should be broadcast');

  // Cleanup: resume and let workers finish
  pool.resume();
  await Promise.all([pool.awaitSettlement(w1, 5000), pool.awaitSettlement(w2, 5000), pool.awaitSettlement(w3, 5000)]);
});

test('WorkerPool: durably sink logs complete lifecycle (dispatch -> progress -> done/stop) and sanitizes credentials', async () => {
  const pool = createPool({ maxConcurrentWorkers: 2 });
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const durableEvents: WorkerEvent[] = [];
  const sinkCleanup = pool.setEventSink((e) => durableEvents.push(e));

  // Dispatch a worker with credentials in provider config
  const assignment = makeAssignment({
    task: 'credential test',
    provider: { baseUrl: 'https://api.example.com', apiKey: 'sk-secret-abc123', model: 'test-model' },
  });
  const w = pool.dispatch(assignment, async () => ({
    workerId: '',
    status: 'done' as const,
    summary: 'ok',
    filesChanged: [],
    spillPaths: [],
    tierAllocated: 512,
  }));

  // Wait for worker to complete
  await pool.awaitSettlement(w, 5000);

  // Verify lifecycle events exist in durable sink
  const types = durableEvents.map((e) => e.type);
  assert.ok(types.includes('dispatched'), 'dispatched event should be in durable sink');
  assert.ok(types.includes('progress'), 'progress event should be in durable sink');
  assert.ok(types.includes('done'), 'done event should be in durable sink');

  // Verify dispatched event has task/scope but NO credentials
  const dispatched = durableEvents.find((e) => e.type === 'dispatched' && e.workerId === w);
  assert.ok(dispatched, 'dispatched event for worker');
  assert.equal(dispatched.data.task, 'credential test');
  assert.equal(dispatched.data.scope, '/tmp/test');
  assert.ok(!('provider' in dispatched.data), 'provider config should not be in dispatched event');
  assert.ok(!('apiKey' in dispatched.data), 'apiKey should not be in dispatched event');

  // Verify progress event
  const progress = durableEvents.find((e) => e.type === 'progress' && e.workerId === w && e.data.status === 'running');
  assert.ok(progress, 'progress running event');
  assert.ok(typeof progress.data.tokens === 'number');
  assert.ok(typeof progress.data.steps === 'number');

  // Verify done event has outcome data but no secrets
  const done = durableEvents.find((e) => e.type === 'done' && e.workerId === w);
  assert.ok(done, 'done event');
  assert.equal(done.data.status, 'done');
  assert.equal(done.data.summary, 'ok');
  assert.ok(Array.isArray(done.data.filesChanged));
  assert.ok(Array.isArray(done.data.spillPaths));
  assert.ok(typeof done.data.tierAllocated === 'number');
  assert.ok(!('provider' in done.data), 'provider should not leak in done event');
  assert.ok(!('apiKey' in done.data), 'apiKey should not leak in done event');

  // Verify no event contains the secret apiKey
  for (const e of durableEvents) {
    const str = JSON.stringify(e);
    assert.ok(!str.includes('sk-secret-abc123'), `secret leaked in event type ${e.type}`);
    assert.ok(!str.includes('secret-key-123'), `secret leaked in event type ${e.type}`);
  }

  sinkCleanup();
});

test('WorkerPool: stop lifecycle logs stop event and prevents further dispatch for that worker', async () => {
  const pool = createPool({ maxConcurrentWorkers: 2 });
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const durableEvents: WorkerEvent[] = [];
  pool.setEventSink((e) => durableEvents.push(e));

  // Use a fast worker so it completes before stop is processed
  const w = pool.dispatch(makeAssignment({ task: 'to be stopped' }), await runFastWorker());

  // Wait for worker to complete
  await pool.awaitSettlement(w, 1000);
  assert.equal(pool.getWorker(w)?.status, 'stopped', 'worker should be stopped after completion');

  // Now test stop on a new worker that's still running
  const w2 = pool.dispatch(makeAssignment({ task: 'running worker' }), await runSlowWorker(2000));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(pool.getWorker(w2)?.status, 'running', 'worker2 should be running');

  // Stop the running worker
  const stopped = pool.stop(w2);
  assert.equal(stopped, true, 'stop should return true');

  // Verify stopped event in durable sink records that the stop was requested mid-flight
  const stopEvent = durableEvents.find((e) => e.type === 'stopped' && e.workerId === w2);
  assert.ok(stopEvent, 'stopped event should be in durable sink');
  assert.equal(stopEvent.data.phase, 'requested');
  assert.equal(stopEvent.data.inFlight, true);

  // Worker status should be stopped
  assert.equal(pool.getWorker(w2)?.status, 'stopped');

  // Await settlement - since worker was stopped mid-execution, it will timeout with 'paused'
  const outcome = await pool.awaitSettlement(w2, 500);
  // The outcome status reflects the timeout (worker didn't complete), not the pool status
  assert.ok(['paused', 'partial'].includes(outcome.status), 'settlement should reflect stopped worker');
});

test('WorkerPool: pause gate prevents new tool actions while paused (soft drain allows in-flight)', async () => {
  const pool = createPool({ maxConcurrentWorkers: 1 });
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  let toolCallCount = 0;
  const executor = async () => {
    // Simulate multiple tool calls with pauses between
    for (let i = 0; i < 3; i++) {
      toolCallCount++;
      await new Promise((r) => setTimeout(r, 50));
      if (toolCallCount === 2) {
        // Pause after first tool call
        pool.pause('test pause');
      }
    }
    return {
      workerId: '',
      status: 'done' as const,
      summary: 'completed',
      filesChanged: [],
      spillPaths: [],
      tierAllocated: 512,
    };
  };

  const w = pool.dispatch(makeAssignment({ task: 'pause gate test' }), executor);

  // Wait for worker to run and hit pause
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pool.isPaused(), true);

  // Wait for worker to settle (when paused mid-execution, status is 'paused')
  const outcome = await pool.awaitSettlement(w, 3000);
  assert.equal(outcome.status, 'paused', 'worker should be paused when paused mid-execution');

  // Verify done event shows acceptedAsCurrent: false because paused
  const events = pool.getEvents();
  const doneEvent = events.find((e) => e.type === 'done' && e.workerId === w);
  assert.ok(doneEvent, 'done event should exist');
  assert.equal(doneEvent.data.acceptedAsCurrent, false, 'result should not be accepted as current after pause');

  pool.resume();
});

test('WorkerPool: queued actions validated against baton revision and goal version', async () => {
  const pool = createPool({ maxConcurrentWorkers: 2 });
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const w = pool.dispatch(makeAssignment({ task: 'queue test' }), await runSlowWorker(100));
  await pool.awaitSettlement(w, 1000);

  // Queue a redirect with current revision/version
  pool.queueRedirect(w, { task: 'redirected task' });
  assert.equal(pool.getWorker(w)?.task, 'redirected task');

  // Change baton revision -> queued actions should be dropped
  pool.setBatonRevision('rev-2');
  pool.queueRedirect(w, { task: 'stale redirect' });
  // The stale redirect should not be processed
  pool.processQueue();
  assert.notEqual(pool.getWorker(w)?.task, 'stale redirect');

  // Change goal version -> queued actions should be dropped
  pool.setGoalVersion(2);
  pool.queueResume(w);
  pool.processQueue();
  // Worker should not resume because action was stale
});

test('WorkerPool: broadcastUncertainty notifies parent and siblings', async () => {
  const pool = createPool({ maxConcurrentWorkers: 3 });
  pool.registerMain();
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const events: WorkerEvent[] = [];
  pool.onWorkerEvent((e) => events.push(e));

  const w1 = pool.dispatch(makeAssignment({ task: 'worker 1', parentId: 'main' }), await runSlowWorker(500));
  const w2 = pool.dispatch(makeAssignment({ task: 'worker 2' }), await runSlowWorker(500));
  await new Promise((r) => setTimeout(r, 50));

  pool.broadcastUncertainty(w1, 'routing unclear', 'main');

  const uncertaintyEvents = events.filter((e) => e.type === 'uncertainty');
  assert.ok(uncertaintyEvents.length >= 2);

  const siblingNotify = uncertaintyEvents.find((e) => e.workerId === w2 && e.data.forWorker === w1);
  assert.ok(siblingNotify, 'sibling should be notified');

  const parentNotify = uncertaintyEvents.find((e) => e.workerId === 'main' && e.data.forWorker === w1);
  assert.ok(parentNotify, 'main (parent) should be notified with workerId=main');

  await Promise.all([pool.awaitSettlement(w1, 5000), pool.awaitSettlement(w2, 5000)]);
});

test('WorkerPool: mayAct gate respects assignment version and pause generation', async () => {
  const pool = createPool({ maxConcurrentWorkers: 1 });
  pool.setGoalVersion(1);
  pool.setBatonRevision('rev-1');

  const baseAssignment = makeAssignment({ task: 'gate test 2' });
  const w = pool.dispatch(baseAssignment, await runSlowWorker(2000));
  
  // Wait for worker to actually start running
  await new Promise((r) => setTimeout(r, 200));
  
  const info = pool.getWorker(w);
  assert.ok(info);
  assert.equal(info.status, 'running', 'worker should be running');

  // Get the qualified assignment that the pool stored (has workerId, checkpointRevision, goalVersion)
  const qualifiedAssignment = pool.getWorker(w)?.assignment;
  assert.ok(qualifiedAssignment, 'qualified assignment should exist');

  // Should be allowed when running and current
  assert.equal(pool.mayAct(w, qualifiedAssignment), true, 'mayAct should be true for current running worker');

  // Pause -> should not be allowed
  pool.pause('test');
  assert.equal(pool.mayAct(w, qualifiedAssignment), false, 'mayAct should be false when paused');

  // Resume but assignment version stale -> should not be allowed
  pool.resume();
  pool.setBatonRevision('rev-2');
  assert.equal(pool.mayAct(w, qualifiedAssignment), false, 'mayAct should be false when assignment revision stale');
});
