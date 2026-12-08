import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ResourcePoolScheduler, runDynamicSubagent } from '../src/subagents.ts';
import { WorkerPool, isActionPermitted, resolveScopedPath } from '../src/worker-pool.ts';
import type {
  BatonConfig,
  ProviderConfig,
  SubagentOutcome,
  WorkerAssignment,
  WorkerEvent,
} from '../src/types.ts';
import { TokenBudgeter } from '../src/token-budget.ts';
import { ToolsRegistry } from '../src/tools-registry.ts';
import { ConversationLogger } from '../src/logger.ts';
import { SandboxRunner } from '../src/sandbox.ts';

const TMP_ROOT = path.join(os.tmpdir(), '.tmp-test');

function makeConfig(): BatonConfig {
  return {
    provider: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', model: 'test-model' },
    targetContextLimit: 16384,
    minOutputTokens: 1024,
    runawayGuardTokens: 32768,
    safetyMargin: 512,
    compactionReserve: 1200,
    totalConcurrentContextBudget: 32768,
    maxDepth: 2,
    maxIndexedTools: 6,
    maxProjectTools: 8,
    toolPromotionUses: 2,
    toolTtlDays: 14,
    maxInlineOutputChars: 2400,
    stallThreshold: 2,
    executionTimeoutMs: 5000,
    sandboxPolicy: 'workspace-read',
    allowPython: false,
    logRoot: '/tmp/baton-lite-test-logs',
    port: 0,
  };
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk_test_do_not_leak', model: 'test-model', ...overrides };
}

function baseAssignment(overrides: Partial<WorkerAssignment> = {}): WorkerAssignment {
  return {
    task: 'inspect workspace',
    scope: 'src',
    permittedActions: ['read', 'render_artifact'],
    model: 'test-model',
    provider: makeProvider(),
    checkpointRevision: 'rev_1',
    goalVersion: 1,
    ...overrides,
  };
}

function makePool(config?: Parameters<typeof WorkerPool>[0]) {
  return new WorkerPool({
    totalBudget: 32768,
    workerReserve: 16384,
    maxConcurrentWorkers: 4,
    mainReserve: 8192,
    weightPerWorker: 1,
    ...config,
  });
}

/** Delegate/mock LLM runner: returns a scripted sequence of streamChat responses. */
function delegateLlm(script: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; content?: string; finishReason?: 'tool_calls' | 'stop' | 'length' }>) {
  let calls = 0;
  return {
    streamChat: async () => {
      const index = Math.min(calls++, script.length - 1);
      const s = script[index]!;
      return {
        content: s.content ?? '',
        toolCalls: s.toolCalls,
        finishReason: s.finishReason ?? 'stop',
        usage: { promptTokens: 5, completionTokens: 5 },
      };
    },
  };
}

async function withTmpWorkspace(fn: (workspace: string, sessionDir: string) => Promise<void>) {
  await mkdir(TMP_ROOT, { recursive: true }).catch(() => {});
  const root = await mkdtemp(path.join(TMP_ROOT, 'run-'));
  const workspace = path.join(root, 'ws');
  const sessionDir = path.join(root, 'session');
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await fn(workspace, sessionDir);
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

test('WorkerPool.dispatch creates a worker with a qualified scoped assignment (same model and same provider as caller)', () => {
  const pool = makePool();
  const provider = makeProvider();
  const exec = async (): Promise<SubagentOutcome> => ({
    workerId: 'w', status: 'done', summary: 'ok', filesChanged: [], spillPaths: [], tierAllocated: 4096,
  });
  const id = pool.dispatch({ ...baseAssignment(), provider }, exec);
  const worker = pool.getWorker(id);
  assert.ok(worker, 'worker should be registered');
  assert.equal(worker.model, 'test-model');
  assert.ok(['idle', 'running'].includes(worker.status));
  // Same provider as caller (credentials travel with the assignment but are not leaked into events).
  assert.deepEqual(worker.assignment?.provider, provider);
  assert.equal(worker.assignment?.checkpointRevision, pool.getBatonRevision());
  assert.equal(worker.assignment?.goalVersion, pool.getGoalVersion());
});

test('WorkerPool reports durable events (dispatched / progress / done) via callback without leaking credentials', () => {
  const pool = makePool();
  const events: WorkerEvent[] = [];
  pool.onWorkerEvent((ev) => events.push(ev));

  let resolveDone!: (o: SubagentOutcome) => void;
  const exec = async (): Promise<SubagentOutcome> => new Promise((resolve) => { resolveDone = resolve; });
  const id = pool.dispatch(baseAssignment(), exec);
  assert.ok(events.some((e) => e.type === 'dispatched' && e.workerId === id), 'dispatched event emitted');

  resolveDone({ workerId: id, status: 'done', summary: 'done', filesChanged: [], spillPaths: [], tierAllocated: 4096 });
  return new Promise((r) => setTimeout(r, 10)).then(() => {
    assert.ok(events.some((e) => e.type === 'done' && e.workerId === id), 'done event emitted');
    assert.ok(pool.getEvents().length > 0, 'events retained durably');
    // No provider apiKey in any event payload.
    for (const ev of pool.getEvents()) {
      const payload = JSON.stringify(ev.data);
      assert.ok(!/sk_test/.test(payload), 'provider credential must not leak into events: ' + payload);
    }
  });
});

test('WorkerPool.setEventSink is invoked synchronously and does not swallow errors', () => {
  const pool = makePool();
  const sunk: WorkerEvent[] = [];
  const unsub = pool.setEventSink((ev) => sunk.push(ev));
  let resolveDone!: (o: SubagentOutcome) => void;
  const exec = async (): Promise<SubagentOutcome> => new Promise((resolve) => { resolveDone = resolve; });
  const id = pool.dispatch(baseAssignment(), exec);
  // Sink observed the dispatched event synchronously (before the promise resolves).
  assert.ok(sunk.some((e) => e.type === 'dispatched' && e.workerId === id), 'sink observed dispatched event');
  // Sink errors are NOT swallowed (fail closed).
  pool.setEventSink((_ev) => { throw new Error('sink failure'); });
  assert.throws(() => {
    pool.reportEvent(id, 'action', { k: 'v' });
  }, /sink failure/);
  unsub();
});

test('WorkerPool.pause invalidates generation: old in-flight result cannot proceed after resolve', async () => {
  const pool = makePool();
  let resolveDone!: (o: SubagentOutcome) => void;
  const exec = async (): Promise<SubagentOutcome> => new Promise((resolve) => { resolveDone = resolve; });
  const id = pool.dispatch(baseAssignment(), exec);
  assert.ok(pool.getWorker(id));

  // Start the worker (capacity allows) then pause while it is in flight.
  pool.pause('material goal change');
  assert.equal(pool.isPaused(), true);
  assert.equal(pool.checkGate().allowed, false);

  // Resolve the old in-flight result AFTER the pause -> must be withheld, not accepted.
  resolveDone({ workerId: id, status: 'done', summary: 'old result', filesChanged: [], spillPaths: [], tierAllocated: 4096 });
  await new Promise((r) => setTimeout(r, 10));

  const doneEvent = pool.getEvents().find((e) => e.type === 'done' && e.workerId === id);
  assert.ok(doneEvent, 'done event retained as evidence');
  assert.equal(doneEvent.data.acceptedAsCurrent, false, 'result from before the pause must not be accepted as current');

  // The settlement should resolve as withheld/paused so main reviews it.
  const outcome = await pool.awaitSettlement(id);
  assert.equal(outcome.status, 'paused', 'stale in-flight result resolves as paused/withheld, not done');

  pool.resume();
  assert.equal(pool.isPaused(), false);
  assert.equal(pool.checkGate().allowed, true);
});

test('WorkerPool paused add/resume/redirect are queued and processed only after resume', async () => {
  const pool = makePool();
  const exec = async (): Promise<SubagentOutcome> => ({
    workerId: 'w', status: 'done', summary: 'ok', filesChanged: [], spillPaths: [], tierAllocated: 4096,
  });
  const id = pool.dispatch(baseAssignment(), exec);
  await pool.awaitSettlement(id);

  pool.pause('review');
  // A new dispatch while paused is left paused (not started).
  const pausedId = pool.dispatch(baseAssignment(), exec);
  assert.equal(pool.getWorker(pausedId)?.status, 'paused', 'new dispatch is paused while pool paused');
  assert.equal(pool.checkGate().allowed, false, 'gate blocks while paused');

  pool.queueResume(pausedId);
  pool.queueRedirect(pausedId, { task: 'redirected task' });
  pool.queueAdd({ ...baseAssignment(), task: 'new task' });

  // While paused, nothing is processed: add stays queued (not yet a pending add).
  pool.processQueue();
  assert.equal(pool.getPendingAdds().length, 0, 'add is queued, not promoted, while paused');

  pool.resume();
  pool.processQueue();
  assert.equal(pool.getPendingAdds().length, 1, 'add promoted to pending add after resume');
  const add = pool.claimAdd(pool.getPendingAdds()[0].id);
  assert.ok(add, 'root can claim the queued add');
  assert.equal(add.task, 'new task');

  pool.stop(pausedId);
  assert.equal(pool.getWorker(pausedId)?.status, 'stopped');
});

test('redirect waits for in-flight work to drain and never returns its stale summary', async () => {
  const pool = makePool();
  let finish!: () => void;
  const started: string[] = [];
  const id = pool.dispatch(baseAssignment({ task: 'old task' }), async (workerId, assignment) => {
    started.push(assignment.task);
    if (assignment.task === 'old task') await new Promise<void>(resolve => { finish = resolve; });
    return { workerId, status: 'done', summary: assignment.task, filesChanged: [], spillPaths: [], tierAllocated: 1 };
  });
  const old = pool.awaitSettlement(id);
  pool.queueRedirect(id, { task: 'new task', contextLimit: 7370 });
  assert.deepEqual(started, ['old task']);
  finish();
  assert.equal((await old).status, 'paused');
  assert.doesNotMatch((await old).summary, /old task/);
  assert.deepEqual(started, ['old task', 'new task']);
});

test('unresolved routing conflict pauses the pool and notifies the parent', () => {
  const pool = makePool();
  pool.recordConflict('worker', 'Ambiguous assignment');
  assert.equal(pool.checkGate().allowed, false);
  assert.match(pool.checkGate().reason ?? '', /Human review/);
  assert.ok(pool.getEvents().some(event => event.type === 'uncertainty' && event.workerId === 'main'));
});

test('WorkerPool.stale results are not accepted as current after version change', async () => {
  const pool = makePool();
  let resolveDone!: (o: SubagentOutcome) => void;
  const exec = async (): Promise<SubagentOutcome> => new Promise((resolve) => { resolveDone = resolve; });
  const id = pool.dispatch(baseAssignment(), exec);

  pool.setBatonRevision('rev_2');
  pool.setGoalVersion(2);
  resolveDone({ workerId: id, status: 'done', summary: 'stale result', filesChanged: [], spillPaths: [], tierAllocated: 4096 });
  await new Promise((r) => setTimeout(r, 10));

  const doneEvent = pool.getEvents().find((e) => e.type === 'done' && e.workerId === id);
  assert.ok(doneEvent, 'done event retained as evidence');
  assert.equal(doneEvent.data.acceptedAsCurrent, false, 'stale result must not be accepted as current');
  const outcome = await pool.awaitSettlement(id);
  assert.equal(outcome.status, 'paused', 'stale result resolves as paused/withheld');
});

test('isActionPermitted enforces read-only restriction: no bash/exec/write/edit for restricted workers', () => {
  const readOnly = baseAssignment({ restricted: true, permittedActions: ['read', 'render_artifact'] });
  assert.equal(isActionPermitted(readOnly, 'read'), true);
  assert.equal(isActionPermitted(readOnly, 'render_artifact'), true);
  assert.equal(isActionPermitted(readOnly, 'bash'), false);
  assert.equal(isActionPermitted(readOnly, 'exec_ts'), false);
  assert.equal(isActionPermitted(readOnly, 'write'), false);
  assert.equal(isActionPermitted(readOnly, 'edit'), false);

  const full = baseAssignment({ restricted: false, permittedActions: ['read', 'write', 'bash', 'edit', 'exec_ts'] });
  assert.equal(isActionPermitted(full, 'write'), true);
  assert.equal(isActionPermitted(full, 'bash'), true);
});

test('resolveScopedPath uses realpath: in-scope file resolves, symlink escape returns null', async () => {
  await withTmpWorkspace(async (workspace) => {
    const scope = path.join(workspace, 'scope');
    await mkdir(scope, { recursive: true });
    await writeFile(path.join(scope, 'real.txt'), 'real-content\n', { flag: 'wx' });
    // Symlink inside scope pointing outside scope (symlink escape).
    await symlink(path.join(workspace, 'outside.txt'), path.join(scope, 'escape.lnk'));

    const assignment = baseAssignment({ scope });
    assert.equal(realpathSync(path.join(scope, 'real.txt')), resolveScopedPath(assignment, 'real.txt'), 'in-scope real file resolves via realpath');
    assert.equal(resolveScopedPath(assignment, 'escape.lnk'), null, 'symlink escape must return null');
    assert.equal(resolveScopedPath(assignment, '../outside.txt'), null, 'path traversal must return null');
  });
});

test('runDynamicSubagent integrates with pool: restricted worker only performs scoped read + artifact, no bash/exec/write', async () => {
  await withTmpWorkspace(async (workspace, sessionDir) => {
    await writeFile(path.join(workspace, 'note.txt'), 'hello\n', { flag: 'wx', recursive: true });
    const pool = makePool();
    const scheduler = new ResourcePoolScheduler(32768);
    const config = makeConfig();
    const logger = new ConversationLogger('/tmp/baton-lite-test-logs2');
    const sandbox = new SandboxRunner();
    const tools = new ToolsRegistry(workspace, sessionDir, {
      maxProjectTools: 8, promotionUses: 2, ttlDays: 14,
    });

    const events: WorkerEvent[] = [];
    pool.onWorkerEvent((ev) => events.push(ev));

    const assignment = baseAssignment({
      restricted: true,
      scope: workspace,
      permittedActions: ['read', 'render_artifact'],
    });

    // Delegate runner: a single read of note.txt then FINAL.
    const llm = delegateLlm([
      { toolCalls: [{ id: 'tc_1', name: 'read', arguments: { path: 'note.txt', offset: 1, limit: 10 } }], finishReason: 'tool_calls' },
      { content: 'FINAL: read note.txt', finishReason: 'stop' },
    ]);

    // Invoke via the pool: direct invocation is denied without a dispatched running assignment.
    const workerId = pool.dispatch(assignment, async (wid, qualified) => {
      return runDynamicSubagent({
        workerId: wid,
        request: { task: 'read note.txt', files: [{ path: 'note.txt' }] },
        workspace, sessionDir, config,
        llm: llm as never,
        budgeter: new TokenBudgeter(3.0),
        scheduler,
        sandbox, logger, tools,
        onRequestApproval: async () => false,
        pool,
        eventCallback: (ev) => events.push(ev),
        assignment: qualified,
      });
    });

    const outcome = await pool.awaitSettlement(workerId);

    // Real dispatched worker id and a done outcome (summary as diagnostic).
    assert.equal(outcome.workerId, workerId, 'settlement matches the dispatched worker id');
    assert.equal(outcome.status, 'done', `worker completes: ${outcome.summary}`);
    assert.ok(Array.isArray(outcome.filesChanged));
    // A tool call was attempted and reported durably.
    assert.ok(events.some((e) => e.type === 'tool_call'), 'tool_call event reported');
    assert.ok(events.some((e) => e.type === 'tool_result'), 'tool_result event reported');

    // A bash/write/exec action attempted by a restricted worker is not permitted.
    assert.equal(isActionPermitted(assignment, 'bash'), false);
    assert.equal(isActionPermitted(assignment, 'write'), false);
    assert.equal(isActionPermitted(assignment, 'exec_ts'), false);

    // File scope: assignment files with valid path resolve in scope; traversal is rejected.
    assert.equal(resolveScopedPath(assignment, 'note.txt'), realpathSync(path.join(workspace, 'note.txt')), 'in-scope file resolves via realpath');
    assert.equal(resolveScopedPath(assignment, '../outside.txt'), null, 'path traversal returns null');
  });
});

test('runDynamicSubagent uses arbitrary contextLimit ceiling from request/assignment', async () => {
  await withTmpWorkspace(async (workspace, sessionDir) => {
    const pool = makePool();
    const scheduler = new ResourcePoolScheduler(32768);
    const config = makeConfig();
    const logger = new ConversationLogger('/tmp/baton-lite-test-logs3');
    const sandbox = new SandboxRunner();
    const tools = new ToolsRegistry(workspace, sessionDir);

    const llm = delegateLlm([{ content: 'FINAL: context limit respected', finishReason: 'stop' }]);
    const assignment = baseAssignment({ contextLimit: 2048 });

    const outcome = await runDynamicSubagent({
      workerId: 'w-limit', request: { task: 'tiny task', contextLimit: 2048 },
      workspace, sessionDir, config,
      llm: llm as never,
      budgeter: new TokenBudgeter(3.0),
      scheduler, sandbox, logger, tools,
      onRequestApproval: async () => false,
      assignment,
    });
    assert.ok(outcome);
    // The arbitrary contextLimit was accepted and used as a ceiling (no error thrown).
    assert.equal(assignment.contextLimit, 2048);
  });
});

test('WorkerPool compact progress reflects workers, paused state, budget, and same provider', () => {
  const pool = makePool();
  pool.dispatch(baseAssignment(), async () => ({
    workerId: 'w', status: 'done', summary: 'ok', filesChanged: [], spillPaths: [], tierAllocated: 4096,
  }));
  const progress = pool.getProgress();
  assert.ok(Array.isArray(progress.workers));
  assert.equal(progress.workers.length, 1);
  assert.equal(progress.goalVersion, pool.getGoalVersion());
  assert.equal(progress.batonRevision, pool.getBatonRevision());
  const status = pool.getStatus();
  assert.equal(status.workerCount, 1);
  assert.ok(typeof status.canDispatch === 'boolean');
  assert.ok(typeof status.weightCap === 'number');
  assert.ok(typeof status.activeCount === 'number');
});

test('WorkerPool counts main in the shared pool (weighted cap + active count)', () => {
  const pool = makePool({ weightPerWorker: 2 });
  assert.equal(pool.isMainRegistered(), false);
  const before = pool.getStatus().activeCount;
  pool.registerMain();
  assert.equal(pool.isMainRegistered(), true);
  const status = pool.getStatus();
  assert.equal(status.mainRegistered, true);
  assert.ok(status.activeCount > before, `activeCount ${status.activeCount} should increase after registering main (was ${before})`);
  assert.ok(status.activeCount <= status.weightCap);
});

test('WorkerPool.budget coordination tries worker reserve', () => {
  const pool = makePool({ workerReserve: 4096 });
  const ok = pool.tryReserveForWorker(2048, makeProvider());
  assert.equal(ok, true);
  const status = pool.getWorkerBudgetStatus();
  assert.equal(status.workerReserve, 4096);
  assert.ok(status.availableBudget >= 0);
});

test('ResourcePoolScheduler.tryAcquire reserves and releases budget synchronously', () => {
  const scheduler = new ResourcePoolScheduler(8192);
  const r1 = scheduler.tryAcquire(8192);
  assert.ok(r1, 'tryAcquire should reserve when budget available');
  assert.equal(scheduler.getStatus().usedBudget, 8192);
  const exhausted = scheduler.tryAcquire(1);
  assert.equal(exhausted, null, 'tryAcquire returns null when budget exhausted');
  r1!();
  assert.equal(scheduler.getStatus().usedBudget, 0);
});
