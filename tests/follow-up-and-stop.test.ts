import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentSession } from '../src/agent-loop.ts';
import { defaultConfig } from '../src/config.ts';
import { classifyFollowUp } from '../src/follow-up-policy.ts';
import { LlmClient } from '../src/llm-client.ts';
import { ConversationLogger } from '../src/logger.ts';
import { TaskLedger } from '../src/progress-ledger.ts';
import { SandboxRunner } from '../src/sandbox.ts';
import { ResourcePoolScheduler } from '../src/subagents.ts';
import { WorkerPool } from '../src/worker-pool.ts';
import type { SubagentOutcome, WorkerAssignment, WorkerEvent } from '../src/types.ts';

/* ---------------- classifier unit coverage (varied wording) ---------------- */

test('follow-up policy: varied wording is classified conservatively', () => {
  const cases: Array<[string, string]> = [
    ['Let’s build a mobile app rather than the website.', 'material_change'],
    ['Forget the API, make a game instead.', 'material_change'],
    ['New goal: Build a CLI tool', 'material_change'],
    ['Hmm, maybe we should focus on the admin dashboard instead?', 'ambiguous'],
    ['What if we did the reporting part first?', 'unclassified'], // paused as ambiguous when workers are live
    ['Oops, the file is named config.yaml, not config.yml.', 'minor_correction'],
    ['Sorry, use server.ts instead of index.ts', 'minor_correction'],
    ['Correction: use port 3001 instead of 3000.', 'minor_correction'],
    ['Looks good, keep going.', 'continuation'],
    ['continue', 'continuation'],
    ['thanks!', 'continuation'],
    // Unrecognized messages are never silently treated as routine continuation.
    ['Can you also handle payments?', 'unclassified'],
  ];
  for (const [msg, kind] of cases) assert.equal(classifyFollowUp(msg).kind, kind, msg);
  // The full proposed goal is retained, never truncated.
  const long = `Let's build a mobile app rather than the website. ${'x'.repeat(20000)}`;
  assert.equal(classifyFollowUp(long).newGoal, long);
});

/* ---------------- session-level integration ---------------- */

function mockLlm() {
  const requests: string[] = [];
  function reviewerReply(lastUserContent: string) {
    const t = lastUserContent.split('NEW USER MESSAGE:').at(-1)!.toLowerCase();
    if (/malformed reviewer|switch the goal to a billing app/.test(t)) return { chunks: ['not JSON'] };
    if (/match the application to/.test(t)) return { chunks: [JSON.stringify({ kind: 'material_change', reason: 'Align registration to existing website', newGoal: 'Prepare the Twilio toll-free registration using the current website use case, including verbal consent script and an accessible privacy policy URL; do not wait for website updates.' })] };
    if (/(mobile app|rather than the website|pivot)/.test(t)) {
      return { chunks: [JSON.stringify({ kind: 'material_change', reason: 'clear pivot to mobile app', newGoal: 'Build a mobile app rather than the website.' })] };
    }
    if (/(maybe|admin dashboard|keep both|change the goal|payments|also handle)/.test(t)) {
      return { chunks: [JSON.stringify({ kind: 'ambiguous', reason: 'unclear goal intent', clarification: 'Do you want to switch the canonical goal to that new work, or keep the current goal?' })] };
    }
    if (/(config\.yaml|port 3001|correction)/.test(t)) {
      return { chunks: [JSON.stringify({ kind: 'minor_correction', reason: 'narrow correction' })] };
    }
    return { chunks: [JSON.stringify({ kind: 'continuation', reason: 'routine acknowledgement' })] };
  }
  const server = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    requests.push(Buffer.concat(buf).toString('utf8'));
    const body = JSON.parse(Buffer.concat(buf).toString('utf8')) as Record<string, unknown>;
    const msgs = body.messages as Array<{ role: string; content: string }>;
    const isReviewer = msgs.some(m => m.role === 'system' && /dedicated goal reviewer/.test(m.content));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (isReviewer) {
      const lastUser = msgs.filter(m => m.role === 'user').pop()?.content || '';
      const reply = reviewerReply(lastUser);
      for (const chunk of reply.chunks) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: Acknowledged.' } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 200, completion_tokens: 10 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return {
    requests,
    start: () => new Promise<string>(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))),
    stop: () => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

async function makeSession(goal: string) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-fu-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-fu-log-'));
  const llm = mockLlm();
  const baseUrl = await llm.start();
  const config = { ...defaultConfig(), provider: { baseUrl, apiKey: '', model: 'mock-model' }, logRoot };
  const logger = new ConversationLogger(logRoot);
  const sessionId = `sess_fu_${Math.random().toString(16).slice(2)}`;
  const { dir, meta } = await logger.createSession({ sessionId, workspace, goal, model: 'mock-model', targetContextLimit: 32768, charsPerToken: 3 });
  const sess = new AgentSession({ sessionId, sessionDir: dir, meta, ledger: new TaskLedger(meta.goal), config,
    llm: new LlmClient(), logger, sandbox: new SandboxRunner(), scheduler: new ResourcePoolScheduler(config.totalConcurrentContextBudget), emitUi: () => {} });
  const provider = { id: 'primary', name: 'Primary', kind: 'cloud' as const, ...config.provider };
  const events: WorkerEvent[] = [];
  sess.workerPool.onWorkerEvent(ev => events.push(ev));
  return {
    sess, llm, config, provider, dir, events, workspace,
    turn: (m: string) => sess.runTurn(m, config, provider),
    cleanup: async () => { await llm.stop(); await rm(workspace, { recursive: true, force: true }); await rm(logRoot, { recursive: true, force: true }); },
  };
}

/** Dispatch a long-running fake worker that honours its abort signal. */
function startActiveWorker(sess: AgentSession) {
  const baton = sess.baton!;
  let actions = 0;
  const id = sess.workerPool.dispatch({ task: 'Build website pages', scope: 'site/', permittedActions: ['read'], parentId: 'main', model: 'mock-model',
    checkpointRevision: String(baton.getRevision()), goalVersion: baton.getGoalVersion(), expectedDeliverable: 'pages' } as Omit<WorkerAssignment, 'workerId'>,
  async (workerId, assignment, signal) => {
    while (!signal.aborted) {
      if (!sess.workerPool.mayAct(workerId, assignment)) {
        if (sess.workerPool.isGoalReviewPending()) { await new Promise(r => setTimeout(r, 5)); continue; }
        break;
      }
      actions += 1;
      await new Promise(r => setTimeout(r, 5));
    }
    return { workerId, status: 'partial', summary: 'interrupted', filesChanged: [], spillPaths: [], tierAllocated: 0 } satisfies SubagentOutcome;
  });
  return { id, actions: () => actions };
}

test('material change in new wording while subagents are active pauses pool, revises goal, and allows redirect/stop/add', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website with three pages.');
    const w = startActiveWorker(h.sess);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(h.sess.workerPool.getWorker(w.id)?.status, 'running');

    const before = h.llm.requests.length;
    const res = await h.turn('Let’s build a mobile app rather than the website.');
    assert.equal(res.status, 'done');
    assert.equal(h.sess.workerPool.isPaused(), true, 'pool paused before workers start new actions');
    assert.equal(h.llm.requests.length, before + 2, 'one reviewer call followed by the main task call');
    const countAtPause = w.actions();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(w.actions() <= countAtPause + 1, 'no new worker actions after pause');
    assert.match(h.sess.baton!.getGoal(), /mobile app rather than the website/);
    assert.equal(h.sess.baton!.getGoalVersion(), 2);
    assert.ok(h.sess.baton!.getBundle().history.refs.some(r => /Goal changed by follow-up/.test(r.label)));
    assert.equal(h.sess.workerPool.getGoalVersion(), 2, 'pool reassessed against new goal version');

    // Pool review: stop the stale worker, resolve, and add a new worker for the new goal.
    await h.sess.controlWorkers({ action: 'stop', workerId: w.id });
    await h.sess.workerPool.drained(w.id);
    await h.sess.controlWorkers({ action: 'resolve', reason: 'Switched to mobile app; stale website worker stopped.' });
    assert.equal(h.sess.workerPool.isPaused(), false);
    await writeFile(path.join(h.workspace, 'app.md'), 'mobile\n');
    const status = await h.sess.controlWorkers({ action: 'add', task: 'Plan mobile app screens', files: [{ path: 'app.md' }] });
    assert.equal(status.workers.length, 2);
    const added = status.workers.find(x => x.id !== w.id)!;
    assert.equal(h.sess.workerPool.getWorker(added.id)?.assignment?.goalVersion, 2, 'new worker is qualified for the new goal');
    await h.sess.workerPool.awaitSettlement(added.id, 3000);
  } finally { await h.cleanup(); }
});

test('ambiguous follow-up calls the reviewer and asks a specific clarification question', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    startActiveWorker(h.sess);
    const before = h.llm.requests.length;
    const res = await h.turn('Hmm, maybe we should focus on the admin dashboard instead?');
    assert.equal(res.status, 'paused');
    // The dedicated reviewer (not the main model) produced a specific question.
    assert.match(res.text, /switch the canonical goal|keep the current goal/);
    assert.equal(h.sess.workerPool.isPaused(), true);
    assert.equal(h.llm.requests.length, before + 1, 'goal reviewer model was consulted once');
    assert.equal(h.sess.baton!.getGoal(), 'Build a marketing website', 'goal not changed on ambiguity');
    for (const id of h.sess.workerPool.liveWorkers()) await h.sess.controlWorkers({ action: 'stop', workerId: id });
  } finally { await h.cleanup(); }
});

test('unrecognized wording with active subagents goes to the reviewer and pauses on ambiguity', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    const w = startActiveWorker(h.sess);
    const before = h.llm.requests.length;
    const res = await h.turn('Can you also handle payments?');
    assert.equal(res.status, 'paused');
    assert.equal(h.sess.workerPool.isPaused(), true);
    assert.equal(h.llm.requests.length, before + 1, 'goal reviewer model was consulted once');
    await h.sess.controlWorkers({ action: 'stop', workerId: w.id });
  } finally { await h.cleanup(); }
});

test('minor filename correction updates shared state, logs it, notifies main and workers without pausing', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    const w = startActiveWorker(h.sess);
    const before = h.llm.requests.length;
    const res = await h.turn('Oops, the file is named config.yaml, not config.yml.');
    assert.equal(res.status, 'done');
    assert.equal(h.llm.requests.length, before + 2, 'one reviewer call followed by the main task call');
    assert.equal(h.sess.workerPool.isPaused(), false);
    assert.ok(h.sess.baton!.getBundle().currentState.entries.some(e => /config\.yaml/.test(e.fact)), 'shared state updated');
    assert.ok(h.events.some(e => e.workerId === w.id && e.data.correction), 'routed to the relevant worker');
    assert.ok(h.events.some(e => e.workerId === 'main' && e.data.routedCorrectionTo === w.id), 'main notified');
    assert.match(h.llm.requests.at(-1)!, /Minor correction recorded/, 'main model sees the correction');
    const log = await readFile(path.join(h.dir, 'events.jsonl'), 'utf8');
    assert.match(log, /"kind":"minor_correction"/);
    await h.sess.controlWorkers({ action: 'stop', workerId: w.id });
  } finally { await h.cleanup(); }
});

test('minor correction with several workers broadcasts when the recipient is uncertain', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    const a = startActiveWorker(h.sess); const b = startActiveWorker(h.sess);
    await h.turn('Correction: use port 3001 instead of 3000.');
    assert.equal(h.sess.workerPool.isPaused(), false);
    const unc = h.events.filter(e => e.type === 'uncertainty');
    assert.ok(unc.some(e => e.workerId === a.id) && unc.some(e => e.workerId === b.id), 'broadcast to all active workers');
    assert.ok(unc.some(e => e.workerId === 'main'), 'main notified');
    for (const w of [a, b]) await h.sess.controlWorkers({ action: 'stop', workerId: w.id });
  } finally { await h.cleanup(); }
});

test('clearly routine continuation does not pause subagents', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    const w = startActiveWorker(h.sess);
    const res = await h.turn('Looks good, keep going.');
    assert.equal(res.status, 'done');
    assert.equal(h.sess.workerPool.isPaused(), false);
    assert.equal(h.sess.workerPool.getWorker(w.id)?.status, 'running');
    await h.sess.controlWorkers({ action: 'stop', workerId: w.id });
  } finally { await h.cleanup(); }
});

/* ---------------- stop / redirect during an active tool action ---------------- */

function assignment(extra: Partial<WorkerAssignment> = {}): Omit<WorkerAssignment, 'workerId'> {
  return { task: 't', scope: '.', permittedActions: ['read'], parentId: 'main', model: 'm', checkpointRevision: '', goalVersion: 0, expectedDeliverable: 'x', ...extra } as Omit<WorkerAssignment, 'workerId'>;
}

test('stop during a cancellable in-flight tool action interrupts it and blocks new actions', async () => {
  const pool = new WorkerPool({ totalBudget: 32768 });
  const events: WorkerEvent[] = []; pool.setEventSink(e => events.push(e));
  let started = 0; let secondAction = false;
  const id = pool.dispatch(assignment(), async (workerId, a, signal) => {
    started += 1;
    // Cancellable action (e.g. child process / model stream) honours abort.
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 5000);
      signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    }).catch(() => undefined);
    if (pool.mayAct(workerId, a) && !signal.aborted) secondAction = true;
    return { workerId, status: 'partial', summary: 'tool interrupted', filesChanged: [], spillPaths: [], tierAllocated: 0 };
  });
  await new Promise(r => setTimeout(r, 10));
  const t0 = Date.now();
  pool.stop(id);
  const outcome = await pool.awaitSettlement(id, 2000);
  assert.ok(Date.now() - t0 < 1000, 'interrupted promptly');
  assert.equal(started, 1); assert.equal(secondAction, false);
  assert.equal(outcome.status, 'partial'); assert.match(outcome.summary, /Stopped/);
  const drained = events.find(e => e.type === 'stopped' && e.data.phase === 'drained');
  assert.ok(drained); assert.equal(drained!.data.rolledBack, false);
  assert.equal(pool.getWorker(id)?.status, 'stopped');
});

test('stop after a non-cancellable action already produced a side effect records it and never claims rollback', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-stop-se-'));
  try {
    const pool = new WorkerPool({ totalBudget: 32768 });
    const events: WorkerEvent[] = []; pool.setEventSink(e => events.push(e));
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let wroteSecond = false;
    const id = pool.dispatch(assignment(), async (workerId, a, signal) => {
      await writeFile(path.join(dir, 'out.txt'), 'written');   // side effect happens
      await gate;                                             // non-cancellable tail of the action
      if (pool.mayAct(workerId, a) && !signal.aborted) { await writeFile(path.join(dir, 'second.txt'), 'x'); wroteSecond = true; }
      return { workerId, status: 'done', summary: 'wrote out.txt', filesChanged: ['out.txt'], spillPaths: [], tierAllocated: 0 };
    });
    await new Promise(r => setTimeout(r, 10));
    pool.stop(id);
    assert.equal(pool.isInFlight(id), true, 'non-cancellable action still draining');
    release();
    const outcome = await pool.awaitSettlement(id, 2000);
    assert.equal(wroteSecond, false, 'no new action after stop');
    assert.equal(await readFile(path.join(dir, 'out.txt'), 'utf8'), 'written', 'side effect not rolled back');
    assert.deepEqual(outcome.filesChanged, ['out.txt']);
    const drained = events.find(e => e.type === 'stopped' && e.data.phase === 'drained')!;
    assert.deepEqual(drained.data.sideEffects, ['out.txt']);
    assert.equal(drained.data.rolledBack, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('redirect does not restart a worker until its in-flight attempt has drained', async () => {
  const pool = new WorkerPool({ totalBudget: 32768 });
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const runs: string[] = []; let overlap = false; let active = 0;
  const id = pool.dispatch(assignment({ task: 'old' }), async (workerId, a) => {
    active += 1; if (active > 1) overlap = true;
    runs.push(a.task);
    if (a.task === 'old') await gate;  // non-cancellable in-flight work
    active -= 1;
    return { workerId, status: 'done', summary: a.task, filesChanged: [], spillPaths: [], tierAllocated: 0 };
  });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(pool.redirect(id, { task: 'new' }), true);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(runs, ['old'], 'replacement waits for drain');
  release();
  await pool.drained(id);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(runs, ['old', 'new']); assert.equal(overlap, false);
  assert.equal((await pool.awaitSettlement(id, 1000)).summary, 'new');
});

test('session stop/redirect during active work informs main, ledger, and durable history', async () => {
  const h = await makeSession('Build a marketing website');
  try {
    await h.turn('Build a marketing website.');
    const dir = h.workspace;
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    const baton = h.sess.baton!;
    const id = h.sess.workerPool.dispatch({ task: 'write page', scope: '.', permittedActions: ['read'], parentId: 'main', model: 'mock-model',
      checkpointRevision: String(baton.getRevision()), goalVersion: baton.getGoalVersion(), expectedDeliverable: 'page' } as Omit<WorkerAssignment, 'workerId'>,
    async (workerId) => { await writeFile(path.join(dir, 'index.html'), '<h1>hi</h1>'); await gate;
      return { workerId, status: 'done', summary: 'wrote index.html', filesChanged: ['index.html'], spillPaths: [], tierAllocated: 0 }; });
    await new Promise(r => setTimeout(r, 10));
    await h.sess.controlWorkers({ action: 'stop', workerId: id });
    release();
    await h.sess.workerPool.drained(id);
    await new Promise(r => setTimeout(r, 50));
    const items = h.sess.baton!.getBundle().ledger.items.map(i => i.text).join('\n');
    assert.match(items, /stop: Stop requested during an in-flight action/);
    assert.match(items, /Side effects already produced \(not rolled back\): index\.html/);
    const log = await readFile(path.join(h.dir, 'events.jsonl'), 'utf8');
    assert.match(log, /not rolled back/);
    await h.turn('Looks good, keep going.');
    const next = JSON.parse(h.llm.requests.at(-1)!) as { messages: Array<{ content: string }> };
    assert.ok(next.messages.some(({ content }) => content.includes(`Worker ${id.slice(0, 8)} stop: Stop requested during an in-flight action`)), 'main receives the stop notice');
    assert.ok(next.messages.some(({ content }) => content.includes('Side effects already produced (not rolled back): index.html')), 'main receives the already-completed effects');
  } finally { await h.cleanup(); }
});

test('cloud main leaves the default 32K shared pool available for workers', async () => {
  const h = await makeSession('Interactive session');
  try {
    const cfg = { ...h.config, totalConcurrentContextBudget: 32768, mainMaxTokens: 32768, subagentCeiling: 8192 };
    const sched = new ResourcePoolScheduler(32768);
    const sess = new AgentSession({ sessionId: 'sess_share_a', sessionDir: h.dir, meta: { ...h.sess.meta }, ledger: new TaskLedger('x'), config: cfg,
      llm: new LlmClient(), logger: new ConversationLogger(path.dirname(path.dirname(h.dir))), sandbox: new SandboxRunner(), scheduler: sched, emitUi: () => {} });
    let observed = -1;
    const orig = sched.tryAcquire.bind(sched);
    sched.tryAcquire = (n: number) => { if (observed < 0) observed = n; return orig(n); };
    const res = await sess.runTurn('hello', cfg, h.provider);
    assert.equal(res.status, 'done');
    assert.equal(observed, -1, 'cloud main does not acquire local shared capacity');
    assert.equal(sess.latestContext?.contextLimit, 32768);
    assert.equal(sched.getStatus().usedBudget, 0);
  } finally { await h.cleanup(); }
});

test('Twilio pivot runs one separate review, revises goal, and continues main without confirmation', async () => {
  const h = await makeSession('Update the website for Twilio verification');
  try {
    await h.turn('Update the website for Twilio verification.');
    const before = h.llm.requests.length;
    const result = await h.turn("Let's actually just match the application to what we already have so we don't have to wait for the website to be updated; use the number for what is described on the website. Verbal consent script and privacy policy URL required.");
    assert.equal(result.status, 'done');
    assert.equal(h.llm.requests.length, before + 2);
    assert.match(h.sess.baton!.getGoal(), /current website use case/);
    assert.equal(h.sess.baton!.getGoalVersion(), 2);
    const review = JSON.parse(h.llm.requests[before]!);
    assert.equal(review.tools, undefined, 'reviewer is tool-free and separate from main context');
    assert.match(h.llm.requests.at(-1)!, /Canonical goal v2/);
  } finally { await h.cleanup(); }
});

test('review failure holds workers without calling the main model or claiming user ambiguity', async () => {
  const h = await makeSession('Build a website');
  try {
    await h.turn('Build a website');
    const worker = startActiveWorker(h.sess);
    assert.equal(h.sess.workerPool.getWorker(worker.id)?.status, 'running');
    const before = h.llm.requests.length;
    const result = await h.turn('malformed reviewer');
    assert.equal(result.status, 'failed');
    assert.match(result.text, /reviewer could not/);
    assert.doesNotMatch(result.text, /ambiguous/i);
    assert.equal(h.llm.requests.length, before + 1);
    assert.equal(h.sess.workerPool.isPaused(), true);
    await h.sess.workerPool.drained(worker.id);
    assert.equal(h.sess.baton!.getGoalVersion(), 1);
  } finally { await h.cleanup(); }
});

test('malformed follow-up review without workers keeps the goal and permits ordinary follow-up', async () => {
  const h = await makeSession('Build a website');
  try {
    await h.turn('Build a website');
    const before = h.llm.requests.length;
    assert.equal((await h.turn('malformed reviewer')).status, 'done');
    assert.equal(h.llm.requests.length, before + 2, 'review followed by main');
    assert.equal(h.sess.workerPool.isPaused(), false);
    assert.equal(h.sess.baton!.getGoalVersion(), 1);
    assert.match(await readFile(path.join(h.dir, 'events.jsonl'), 'utf8'), /"type":"goal_review_failed"/);
  } finally { await h.cleanup(); }
});

test('malformed review of a proposed pivot cannot revise the goal or reach main', async () => {
  const h = await makeSession('Build a website');
  try {
    await h.turn('Build a website');
    const before = h.llm.requests.length;
    const result = await h.turn('Switch the goal to a billing app.');
    assert.equal(result.status, 'failed');
    assert.match(result.text, /current goal is unchanged/);
    assert.equal(h.llm.requests.length, before + 1, 'review only');
    assert.equal(h.sess.baton!.getGoalVersion(), 1);
    assert.equal(h.sess.workerPool.isPaused(), false);
  } finally { await h.cleanup(); }
});

test('review and routine follow-ups never clear a pre-existing pool pause', async () => {
  const h = await makeSession('Build a website');
  try {
    await h.turn('Build a website');
    h.sess.pauseWorkers('Manual review needed');
    assert.equal((await h.turn('Explain what is left to do')).status, 'done');
    assert.equal(h.sess.workerPool.isPaused(), true);
    assert.equal(h.sess.workerPool.checkGate().reason, 'Manual review needed');
    const before = h.llm.requests.length;
    await h.turn('continue');
    assert.equal(h.llm.requests.length, before + 1, 'routine message goes straight to main');
    assert.equal(h.sess.workerPool.isPaused(), true);
  } finally { await h.cleanup(); }
});

test('temporary review gate blocks actions and dispatch without invalidating assignments', async () => {
  const h = await makeSession('Build a website');
  try {
    await h.turn('Build a website');
    const w = startActiveWorker(h.sess);
    await new Promise(r => setTimeout(r, 10));
    const release = h.sess.workerPool.holdForGoalReview();
    const count = w.actions();
    assert.equal(h.sess.workerPool.checkGate().allowed, false);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(w.actions(), count);
    release(); release();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(w.actions() > count);
    await h.sess.controlWorkers({action: 'stop', workerId: w.id});
  } finally { await h.cleanup(); }
});
