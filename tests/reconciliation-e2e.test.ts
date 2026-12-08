import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentSession } from '../src/agent-loop.ts';
import { defaultConfig } from '../src/config.ts';
import { LlmClient } from '../src/llm-client.ts';
import { ConversationLogger } from '../src/logger.ts';
import { TaskLedger } from '../src/progress-ledger.ts';
import { SandboxRunner } from '../src/sandbox.ts';
import { startBatonServer } from '../src/server.ts';
import { ResourcePoolScheduler } from '../src/subagents.ts';

function createMockLlmServer(handler: (body: Record<string, unknown>, callIndex: number) => {
  chunks: string[];
  toolCalls?: Array<{ id?: string; name: string; arguments: Record<string, unknown> }>;
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}) {
  let calls = 0;
  const requests: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(buf).toString('utf8')) as Record<string, unknown>;
    requests.push(body);
    calls += 1;
    const reply = handler(body, calls);

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const chunk of reply.chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
    }
    if (reply.toolCalls?.length) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: reply.toolCalls.map((tc, idx) => ({
              index: idx,
              id: tc.id ?? `call_mock_${calls}_${idx}`,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          },
        }],
      })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: reply.finishReason ?? (reply.toolCalls?.length ? 'tool_calls' : 'stop') }],
      usage: reply.usage ?? { prompt_tokens: 200, completion_tokens: 40 },
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  return {
    requests,
    start: () => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}/v1`);
    })),
    stop: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

for (const mode of ['general', 'scout', 'edit']) test(`default-config main delegates to ${mode} within shared budget`, async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-log-'));
  await writeFile(path.join(workspace, 'note.txt'), 'secret=alpha\n', 'utf8');

  const scout = mode === 'scout';
  let sawScout = false;
  await writeFile(path.join(workspace, 'other.txt'), 'alpha');
  const llmMock = createMockLlmServer((body, callIndex) => {
    const msgs = body.messages as Array<{ role: string; content: string }>;
    const joined = msgs.map((m) => m.content).join('\n');
    if (callIndex === 1) {
      return {
        chunks: [],
        toolCalls: [{
          name: 'exec_ts',
          arguments: {
            code: `const res = await baton.spawn({ task: 'Inspect note.txt', files: [{ path: 'note.txt' }], ${mode !== "general" ? `mode: '${mode}'` : 'contextLimit: 6144'} }); console.log(res.status + ':' + res.summary);`,
          },
        }],
      };
    }
    if (joined.includes('Scoped task (do not execute the parent task): Inspect note.txt')) {
      if (mode === 'edit' && callIndex <= 3) {
        assert.deepEqual((body.tools as Array<{function:{name:string}}>).map(t => t.function.name).sort(), ['edit', 'read']);
        return { chunks: [], toolCalls: [{ name: 'edit', arguments: { path: callIndex === 2 ? 'other.txt' : 'note.txt', oldText: 'alpha', newText: 'beta' } }] };
      }
      if (scout) {
        assert.match(joined, /You are a read-only codebase scout/);
        assert.deepEqual((body.tools as Array<{function:{name:string}}>).map(t => t.function.name), ['read']);
        sawScout = true;
      }
      assert.ok(joined.includes('historyRefs'), 'subagent handoff includes structured historyRefs');
      return { chunks: ['FINAL: Found note.txt content.'] };
    }
    return { chunks: ['FINAL: Subagent completed inspection.'] };
  });

  const baseUrl = await llmMock.start();
  const base = defaultConfig();
  const config = {
    ...base,
    provider: { baseUrl, apiKey: '', model: 'mock-model' },
    logRoot,
  };
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const sessionId = 'sess_rec_default';
  const { dir, meta } = await logger.createSession({
    sessionId,
    workspace,
    goal: 'Inspect note.txt via subagent',
    model: 'mock-model',
    targetContextLimit: config.mainMaxTokens!,
    charsPerToken: 3.0,
  });

  const sess = new AgentSession({
    sessionId,
    sessionDir: dir,
    meta,
    ledger: new TaskLedger(meta.goal),
    config,
    llm: new LlmClient(),
    logger,
    sandbox: new SandboxRunner(),
    scheduler,
    emitUi: () => {},
  });

  try {
    const res = await sess.runTurn('Delegate reading note.txt to a subagent.', config, {
      id: 'primary',
      name: 'Primary',
      kind: 'cloud',
      ...config.provider,
    });
    assert.equal(res.status, 'done');
    assert.match(res.text, /Subagent completed/);
    assert.equal(sawScout, scout);
    assert.equal(await readFile(path.join(workspace, 'note.txt'), 'utf8'), mode === 'edit' ? 'secret=beta\n' : 'secret=alpha\n');
    assert.equal(await readFile(path.join(workspace, 'other.txt'), 'utf8'), 'alpha');
    assert.equal(scheduler.getStatus().usedBudget, 0, 'all main + subagent budget released after turn');
  } finally {
    await llmMock.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(logRoot, { recursive: true, force: true });
  }
});

test('insufficient shared budget produces explicit safe paused outcome without 30s deadlock', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-cap-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-cap-log-'));
  await writeFile(path.join(workspace, 'note.txt'), 'hello\n', 'utf8');

  const llmMock = createMockLlmServer((_body, callIndex) => {
    const msgs = _body.messages as Array<{role: string; content: string}>;
    if (msgs.some(m => m.role === 'system' && /dedicated goal reviewer/.test(m.content))) {
      return { chunks: [JSON.stringify({kind: 'continuation', reason: 'Continue restored task'})] };
    }
    if (callIndex === 1) {
      return {
        chunks: [],
        toolCalls: [{
          name: 'exec_ts',
          arguments: {
            code: `const res = await baton.spawn({ task: 'Inspect note.txt', files: [{ path: 'note.txt' }], contextLimit: 4096 }); console.log(res.status + '|' + res.summary);`,
          },
        }],
      };
    }
    return { chunks: ['FINAL: Subagent was deferred safely.'] };
  });

  const baseUrl = await llmMock.start();
  const base = defaultConfig();
  const config = {
    ...base,
    provider: { baseUrl, apiKey: '', model: 'mock-model' },
    mainMaxTokens: 32768,
    totalConcurrentContextBudget: 16384, // main needs its 16384 minimum, leaving 0 for workers
    logRoot,
  };
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const releaseOtherWork = scheduler.tryAcquire(config.totalConcurrentContextBudget)!;
  const sessionId = 'sess_rec_cap';
  const { dir, meta } = await logger.createSession({
    sessionId,
    workspace,
    goal: 'Test insufficient capacity',
    model: 'mock-model',
    targetContextLimit: 32768,
    charsPerToken: 3.0,
  });

  const sess = new AgentSession({
    sessionId,
    sessionDir: dir,
    meta,
    ledger: new TaskLedger(meta.goal),
    config,
    llm: new LlmClient(),
    logger,
    sandbox: new SandboxRunner(),
    scheduler,
    emitUi: () => {},
  });

  const startedAt = Date.now();
  try {
    const res = await sess.runTurn('Try spawning a subagent with no spare pool budget.', config, {
      id: 'primary',
      name: 'Primary',
      kind: 'cloud',
      ...config.provider,
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 'done');
    assert.ok(elapsed < 5000, `expected immediate safe deferral without 30s hang, took ${elapsed}ms`);
    const secondReq = JSON.stringify(llmMock.requests.at(-1));
    assert.match(secondReq, /paused\|Shared context budget is currently full/);
  } finally {
    releaseOtherWork();
    await llmMock.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(logRoot, { recursive: true, force: true });
  }
});

test('baton checkpoint restore syncs ledger and recent turns into next main prompt', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-rst-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-rst-log-'));

  const llmMock = createMockLlmServer((_body, callIndex) => {
    const msgs = _body.messages as Array<{role: string; content: string}>;
    if (msgs.some(m => m.role === 'system' && /dedicated goal reviewer/.test(m.content))) {
      return { chunks: [JSON.stringify({kind: 'continuation', reason: 'Continue restored task'})] };
    }
    if (callIndex === 1) return { chunks: ['FINAL: Step 1 done.'] };
    return { chunks: ['FINAL: Step 2 after restore.'] };
  });
  const baseUrl = await llmMock.start();
  const base = defaultConfig();
  const config = { ...base, provider: { baseUrl, apiKey: '', model: 'mock-model' }, logRoot };
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const sessionId = 'sess_rec_rst';
  const { dir, meta } = await logger.createSession({
    sessionId,
    workspace,
    goal: 'Initial goal',
    model: 'mock-model',
    targetContextLimit: 32768,
    charsPerToken: 3.0,
  });

  const sess = new AgentSession({
    sessionId,
    sessionDir: dir,
    meta,
    ledger: new TaskLedger(meta.goal),
    config,
    llm: new LlmClient(),
    logger,
    sandbox: new SandboxRunner(),
    scheduler,
    emitUi: () => {},
  });

  try {
    await sess.runTurn('Original request text', config, { id: 'primary', name: 'Primary', kind: 'cloud', ...config.provider });
    const rev1 = 1;
    // Mutate ledger in-memory and sync to create a newer checkpoint
    sess.ledger.setPlan([{ id: 'p1', step: 'Stale later step' }]);
    sess.baton!.syncLedger({ baseRevision: sess.baton!.getRevision(), items: [{ id: 'p1', text: 'Stale later step', status: 'in-progress', owner: 'main' }] });
    await sess.baton!.save();

    const ok = await sess.restoreBaton(rev1, sess.baton!.getRevision());
    assert.equal(ok, true);
    // In-memory ledger must reflect restored revision 1, not 'Stale later step'
    assert.ok(!sess.ledger.formatRaw().includes('Stale later step'));

    await sess.runTurn('Continue after restore', config, { id: 'primary', name: 'Primary', kind: 'cloud', ...config.provider });
    const postRestorePrompt = JSON.stringify(llmMock.requests.at(-1));
    assert.ok(!postRestorePrompt.includes('Stale later step'), 'restored checkpoint should not be overwritten by stale in-memory ledger');
    assert.ok(postRestorePrompt.includes('Original request text'));
    assert.ok(postRestorePrompt.includes('History refs:'));
  } finally {
    await llmMock.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(logRoot, { recursive: true, force: true });
  }
});

test('normal chat handles ambiguous, material goal change, and minor correction appropriately', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-chat-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-chat-log-'));

  const llmMock = createMockLlmServer((_body, _callIndex) => {
    const msgs = _body.messages as Array<{ role: string; content: string }>;
    const isReviewer = msgs.some(m => m.role === 'system' && /dedicated goal reviewer/.test(m.content));
    if (isReviewer) {
      const lastUser = msgs.filter(m => m.role === 'user').pop()?.content || '';
      const mm = /NEW USER MESSAGE:\s*([\s\S]*)/.exec(lastUser);
      const newMsg = ((mm ? mm[1] : lastUser) || '').toLowerCase();
      if (/new goal|cli tool/.test(newMsg)) {
        return { chunks: [JSON.stringify({ kind: 'material_change', reason: 'explicit new goal', newGoal: 'Build a CLI tool instead' })] };
      }
      if (/maybe|change the goal|keep both/.test(newMsg)) {
        return { chunks: [JSON.stringify({ kind: 'ambiguous', reason: 'unclear intent', clarification: 'Do you want to change the canonical goal, or keep the current one?' })] };
      }
      if (/correction|port 3001/.test(newMsg)) {
        return { chunks: [JSON.stringify({ kind: 'minor_correction', reason: 'port correction' })] };
      }
      return { chunks: [JSON.stringify({ kind: 'continuation', reason: 'routine' })] };
    }
    return { chunks: ['FINAL: Acknowledged.'] };
  });
  const baseUrl = await llmMock.start();
  const base = defaultConfig();
  const config = { ...base, provider: { baseUrl, apiKey: '', model: 'mock-model' }, logRoot };
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const sessionId = 'sess_rec_chat';
  const { dir, meta } = await logger.createSession({
    sessionId,
    workspace,
    goal: 'Build API server',
    model: 'mock-model',
    targetContextLimit: 32768,
    charsPerToken: 3.0,
  });

  const sess = new AgentSession({
    sessionId,
    sessionDir: dir,
    meta,
    ledger: new TaskLedger(meta.goal),
    config,
    llm: new LlmClient(),
    logger,
    sandbox: new SandboxRunner(),
    scheduler,
    emitUi: () => {},
  });

  const provider = { id: 'primary', name: 'Primary', kind: 'cloud' as const, ...config.provider };
  const workerEvents: Array<{ type: string; workerId: string }> = [];
  sess.workerPool.onWorkerEvent((ev) => workerEvents.push({ type: ev.type, workerId: ev.workerId }));

  try {
    await sess.runTurn('Build the API server on port 3000.', config, provider);
    assert.equal(sess.workerPool.isPaused(), false);

    // 1. Minor correction: should NOT pause the pool, should route via harness
    const corrRes = await sess.runTurn('Correction: use port 3001 instead of 3000.', config, provider);
    assert.equal(corrRes.status, 'done');
    assert.equal(sess.workerPool.isPaused(), false);
    assert.ok(workerEvents.some((e) => e.type === 'uncertainty' || e.type === 'progress'));

    // 2. Ambiguous follow-up: the reviewer is consulted once and must emit a specific question
    const callsBeforeAmbiguous = llmMock.requests.length;
    const ambRes = await sess.runTurn('Wait, maybe we should change the goal or keep both?', config, provider);
    assert.equal(ambRes.status, 'paused');
    assert.equal(sess.workerPool.isPaused(), true);
    assert.equal(llmMock.requests.length, callsBeforeAmbiguous + 1, 'goal reviewer was consulted once');
    assert.match(ambRes.text, /change the canonical goal|keep the current one/, 'reviewer emitted a specific clarification question');

    // Resume pool after clarification
    await sess.controlWorkers({ action: 'resolve', reason: 'Keep current goal' });
    assert.equal(sess.workerPool.isPaused(), false);

    // 3. Material goal change: MUST pause pool and update canonical goal
    const matRes = await sess.runTurn('New goal: Build a CLI tool instead', config, provider);
    assert.equal(matRes.status, 'done');
    assert.equal(sess.workerPool.isPaused(), true);
    assert.equal(sess.baton!.getGoal(), 'Build a CLI tool instead');
  } finally {
    await llmMock.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(logRoot, { recursive: true, force: true });
  }
});

test('running worker can be stopped and redirected safely via controlWorkers and API', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-ctrl-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-rec-ctrl-log-'));
  await writeFile(path.join(workspace, 'a.txt'), 'a\n', 'utf8');

  const llmMock = createMockLlmServer(() => ({ chunks: ['FINAL: Initial turn done.'] }));
  const baseUrl = await llmMock.start();
  const base = defaultConfig();
  const config = { ...base, provider: { baseUrl, apiKey: '', model: 'mock-model' }, logRoot };
  const server = await startBatonServer({ port: 0, logRoot, config });

  try {
    const createRes = await fetch(`${server.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'Worker control test' }),
    });
    const created = await createRes.json() as { meta: { sessionId: string } };
    const sid = created.meta.sessionId;
    const msgRes = await fetch(`${server.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Start session', providerId: 'primary' }),
    });
    assert.equal(msgRes.status, 202);
    // Wait for first turn to finish so baton exists
    await new Promise((r) => setTimeout(r, 120));

    // Add a worker via API, then stop it via API
    const addRes = await fetch(`${server.url}/api/sessions/${sid}/workers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', task: 'Read a.txt', files: [{ path: 'a.txt' }] }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json() as { workers: Array<{ id: string; status: string }> };
    const workerId = added.workers[0]!.id;

    const stopRes = await fetch(`${server.url}/api/sessions/${sid}/workers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop', workerId }),
    });
    assert.equal(stopRes.status, 200);
    const stopped = await stopRes.json() as { workers: Array<{ id: string; status: string }> };
    assert.equal(stopped.workers[0]!.status, 'stopped');

    const redirRes = await fetch(`${server.url}/api/sessions/${sid}/workers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'redirect', workerId, task: 'Redirected task on a.txt' }),
    });
    assert.equal(redirRes.status, 200);
    const redir = await redirRes.json() as { workers: Array<{ id: string; task: string }> };
    assert.equal(redir.workers[0]!.task, 'Redirected task on a.txt');
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    await server.close();
    await llmMock.stop();
    await rm(workspace, { recursive: true, force: true });
    await rm(logRoot, { recursive: true, force: true });
  }
});
