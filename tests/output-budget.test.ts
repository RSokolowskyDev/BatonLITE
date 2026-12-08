// Spec (evolve-dynamic-context-management): no fixed per-reply cap. A reply may use
// all remaining room under the agent's ceiling; a cut-off reply is kept and continued;
// a subagent that needs more grows from the shared pool, then compacts, then escalates.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import { TokenBudgeter } from '../src/token-budget.ts';
import { AGENT_TOOLS } from '../src/pi-tools.ts';
import { ToolsRegistry } from '../src/tools-registry.ts';
import { ResourcePoolScheduler, runDynamicSubagent } from '../src/subagents.ts';

type Reply = { chunks: string[]; toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>; finishReason?: string };

function mockLlm(handler: (body: Record<string, unknown>, call: number) => Reply) {
  let calls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(buf).toString('utf8')) as Record<string, unknown>;
    bodies.push(body);
    const r = handler(body, ++calls);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const c of r.chunks) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
    if (r.toolCalls?.length) res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: r.toolCalls.map((t, i) => ({ index: i, id: `c${calls}_${i}`, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments) } })) } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: r.finishReason ?? (r.toolCalls?.length ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 300, completion_tokens: 50 } })}\n\n`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  return {
    bodies,
    start: () => new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))),
    stop: () => new Promise<void>((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

async function session(baseUrl: string, overrides: Record<string, unknown> = {}) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'baton-out-ws-'));
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-out-log-'));
  await writeFile(path.join(workspace, 'note.txt'), 'hello\n', 'utf8');
  const config = { ...defaultConfig(), provider: { baseUrl, apiKey: '', model: 'mock-model' }, logRoot, dynamicMainContext: false, ...overrides };
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const { dir, meta } = await logger.createSession({ sessionId: `sess_out_${Math.random().toString(36).slice(2, 7)}`, workspace, goal: String(overrides.testGoal ?? 'output budget'), model: 'mock-model', targetContextLimit: config.mainMaxTokens!, charsPerToken: 3 });
  const sess = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(meta.goal), config, llm: new LlmClient(), logger, sandbox: new SandboxRunner(), scheduler, emitUi: () => {} });
  const cleanup = async () => { await rm(workspace, { recursive: true, force: true }); await rm(logRoot, { recursive: true, force: true }); };
  return { sess, config, scheduler, dir, cleanup };
}

test('main reply is not capped at a fixed 1024: max_tokens equals remaining room', async () => {
  const llm = mockLlm(() => ({ chunks: ['FINAL: ok'] }));
  const { sess, config, cleanup } = await session(await llm.start());
  try {
    const res = await sess.runTurn('Say ok.', config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    const maxTokens = Number(llm.bodies[0]!.max_tokens);
    assert.ok(maxTokens > 4096, `expected remaining room (>4096), got ${maxTokens}`);
    const context = sess.latestContext;
    assert.ok(context);
    assert.equal(maxTokens, Math.min(config.runawayGuardTokens,
      context.contextLimit - context.inputTokens - context.compactionReserve - context.safetyMargin));
  } finally { await llm.stop(); await cleanup(); }
});

test('main cut-off reply is kept and continued, not discarded', async () => {
  const llm = mockLlm((_b, call) => call === 1 ? { chunks: ['<html><body>part one'], finishReason: 'length' } : { chunks: ['FINAL: finished'] });
  const { sess, config, cleanup } = await session(await llm.start());
  try {
    const res = await sess.runTurn('Write a page.', config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    const second = JSON.stringify(llm.bodies[1]!.messages);
    assert.ok(second.includes('part one'), 'partial reply is carried into the next request');
    assert.ok(/Continue exactly where it stopped/.test(second), 'model is asked to continue from where it stopped');
  } finally { await llm.stop(); await cleanup(); }
});

test('subagent cut-off grows its budget from the shared pool and continues', async () => {
  let workerCalls = 0;
  const llm = mockLlm((body, call) => {
    const joined = JSON.stringify(body.messages);
    if (joined.includes('Scoped task (do not execute the parent task)')) {
      workerCalls += 1;
      return workerCalls === 1 ? { chunks: ['partial worker output'], finishReason: 'length' } : { chunks: ['FINAL: worker done'] };
    }
    if (call === 1) return { chunks: [], toolCalls: [{ name: 'exec_ts', arguments: { code: "const r = await baton.spawn({ task: 'Inspect note.txt', files: [{ path: 'note.txt' }], contextLimit: 6144 }); console.log(r.status + '|' + r.summary + '|' + r.tierAllocated + '|' + r.expansions);" } }] };
    return { chunks: ['FINAL: main done'] };
  });
  const { sess, config, scheduler, cleanup } = await session(await llm.start());
  try {
    const res = await sess.runTurn('Delegate to a subagent.', config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    assert.equal(workerCalls, 2, 'worker continued after being cut off');
    const workerBodies = llm.bodies.filter(b => JSON.stringify(b.messages).includes('Scoped task'));
    assert.ok(JSON.stringify(workerBodies[1]!.messages).includes('partial worker output'), 'partial reply kept');
    assert.ok(Number(workerBodies[0]!.max_tokens) > 1024, 'worker reply not capped at 1024');
    assert.ok(Number(workerBodies[1]!.max_tokens) > Number(workerBodies[0]!.max_tokens), 'budget grew after cut-off');
    assert.equal(scheduler.getStatus().usedBudget, 0, 'all budget released');
  } finally { await llm.stop(); await cleanup(); }
});


for (const repeats of [false, true]) test(repeats
  ? 'subagent returns partial after repeated stream loops'
  : 'subagent runs past eight tool steps and returns its final answer', async () => {
  const llm = mockLlm((_body, call) => repeats
    ? { chunks: ['00112233 '.repeat(12)] }
    : call <= 10
      ? { chunks: [], toolCalls: [{ name: 'read', arguments: { path: 'note.txt', offset: call, limit: 1 } }] }
      : { chunks: ['FINAL: Worker finished.'] });
  const { config, scheduler, dir, cleanup } = await session(await llm.start());
  try {
    const logger = new ConversationLogger(config.logRoot);
    await writeFile(path.join(dir, 'note.txt'), Array.from({ length: 10 }, (_, i) => `Evidence ${i + 1}\n`).join(''));
    const outcome = await runDynamicSubagent({
      workerId: 'test-worker', request: { task: 'Read the note', contextLimit: 8192 }, workspace: dir, sessionDir: dir,
      config, llm: new LlmClient(), logger, scheduler, budgeter: new TokenBudgeter(3),
      sandbox: new SandboxRunner(), tools: new ToolsRegistry(dir, dir), onRequestApproval: async () => false,
    });
    assert.equal(outcome.status, repeats ? 'partial' : 'done');
    assert.equal(outcome.summary, repeats ? 'Worker response repeatedly hit token repetition loops.' : 'Worker finished.');
    assert.equal(outcome.steps, repeats ? 3 : 11);
    assert.equal(scheduler.getStatus().usedBudget, 0);
  } finally { await llm.stop(); await cleanup(); }
});

test('a length-truncated final answer or tool batch is retried without executing side effects', async () => {
  const llm = mockLlm((_b, call) => call === 1 ? {
    chunks: ['FINAL: partial answer'], finishReason: 'length',
    toolCalls: [{ name: 'write', arguments: { path: 'note.txt', content: 'unexpected change' } }],
  } : { chunks: ['FINAL: finished'] });
  const { sess, config, dir, cleanup } = await session(await llm.start());
  try {
    const res = await sess.runTurn('Say ok.', config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    assert.match(res.text, /finished/);
    assert.equal(llm.bodies.length, 2);
    assert.match(JSON.stringify(llm.bodies[1]!.messages), /partial answer/);
    assert.doesNotMatch(await readFile(path.join(dir, 'events.jsonl'), 'utf8'), /"type":"code_exec"/);
  } finally { await llm.stop(); await cleanup(); }
});

test('a running worker compacts then returns partial when a full shared pool cannot grant more room', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-full-worker-'));
  const scheduler = new ResourcePoolScheduler(32768);
  const releaseOther = scheduler.tryAcquire(32768 - 4096);
  assert.ok(releaseOther);
  const llm = mockLlm(() => ({
    chunks: ['FINAL: incomplete', Array.from({ length: 1200 }, (_, i) => i.toString(36)).join(' ')],
    finishReason: 'length',
    toolCalls: [{ name: 'write', arguments: { path: 'should-not-exist.txt', content: 'unexpected change' } }],
  }));
  try {
    const config = { ...defaultConfig(), provider: { baseUrl: await llm.start(), apiKey: '', model: 'mock-model' } };
    const logger = new ConversationLogger(root);
    const { dir } = await logger.createSession({ sessionId: 'sess_full_worker', workspace: root, goal: 'budget test', model: 'mock-model', targetContextLimit: 32768, charsPerToken: 3 });
    const budgeter = new TokenBudgeter(3);
    // Disable mock usage calibration so the input sits just inside its allocation.
    budgeter.recordUsage = () => {};
    const task = 'Check evidence';
    const system = 'Test instructions';
    const original = 'original evidence '.repeat(350);
    const estimate = (text: string) => budgeter.estimateMessagesTokens([
      { role: 'system', content: system }, { role: 'user', content: text },
      { role: 'user', content: `Scoped task (do not execute the parent task): ${task}\n` },
    ], AGENT_TOOLS);
    const target = 4096 - config.minOutputTokens - config.compactionReserve - config.safetyMargin - 10;
    const input = estimate('') > target ? '' : original.repeat(4).slice(0, (target - estimate('')) * 3);
    assert.ok(estimate(input) <= target + 2 && estimate(input) >= target - 2);
    const outcome = await runDynamicSubagent({ workerId: 'full-worker', request: { task, contextLimit: 4096 }, workspace: root, sessionDir: dir,
      config, llm: new LlmClient(), logger, scheduler, budgeter, sandbox: new SandboxRunner(), tools: new ToolsRegistry(root, dir),
      onRequestApproval: async () => false, foundation: { systemInstructions: system, originalRequest: input, canonicalGoal: { text: task, version: 1 } } });
    assert.equal(outcome.status, 'partial');
    assert.match(outcome.summary, /no room left.*compacting/);
    assert.equal(outcome.compactions, 1);
    assert.equal(outcome.expansions, 0);
    assert.deepEqual(outcome.filesChanged, []);
    await assert.rejects(readFile(path.join(root, 'should-not-exist.txt')), { code: 'ENOENT' });
    assert.equal(llm.bodies.length, 1, 'must not dispatch an over-budget retry');
    assert.equal(scheduler.getStatus().usedBudget, 32768 - 4096, 'worker released only its own allocation');
  } finally { releaseOther(); await llm.stop(); await rm(root, { recursive: true, force: true }); }
});

for (const large of [false,true]) test(`adaptive oMLX ${large ? 'large first request grows' : 'short request starts at 12K'} without engine reload`, async () => {
  const held:number[]=[];
  const llm=mockLlm(()=>{held.push(scheduler.getStatus().usedBudget);return {chunks:['FINAL: ok']};});
  const {sess,config,scheduler,cleanup}=await session(await llm.start(),{dynamicMainContext:true});
  try {
    const result=await sess.runTurn(large ? 'Compare these notes: '+ 'abcd '.repeat(10500) : 'Say ok.',config,{...config.provider, model:'test-oq3e',kind:'local',id:'omlx-test',name:'test'});
    assert.equal(result.status,'done');
    assert.ok(held.length >= (large ? 2 : 1)); // distillation and generation for long original
    for (const grant of held) assert.ok(grant >= 12288 && grant <= 32768);
    if(large) assert.ok(held[0]! > 12288); else assert.equal(held[0],12288);
    assert.equal(scheduler.getStatus().usedBudget,0);
  } finally {await llm.stop();await cleanup();}
});

test('adaptive turn pauses without dispatch under contention and retries after release', async()=>{
  const llm=mockLlm(()=>({chunks:['FINAL: ok']}));
  const {sess,config,scheduler,cleanup}=await session(await llm.start(),{dynamicMainContext:true});
  const profile={...config.provider,kind:'local' as const,id:'omlx-test',model:'test-oq3e',name:'test'};
  let release=scheduler.tryAcquire(config.totalConcurrentContextBudget)!;
  try {
    assert.equal((await sess.runTurn('Say ok.',config,profile)).status,'paused');
    assert.equal(llm.bodies.length,0);
    release();
    assert.equal((await sess.runTurn('Continue.',config,profile)).status,'done');
    assert.equal(scheduler.getStatus().usedBudget,0);
  } finally {release();await llm.stop();await cleanup();}
});

test('a raised step ceiling lets a main turn run past 24 tool steps with one progress review and delivery nudge', async () => {
  let reviews = 0;
  let steps = 0;
  const llm = mockLlm(body => {
    const messages = JSON.stringify(body.messages);
    if (messages.includes('Assess progress toward the stated deliverable')) {
      reviews++;
      assert.equal(body.tools, undefined);
      return { chunks: [JSON.stringify({ verdict: 'ready_to_answer', reason: 'Relevant evidence gathered.', next: 'Present the plan.' })] };
    }
    steps++;
    if (steps === 9) assert.match(messages, /Progress checkpoint: try to deliver the requested result now/);
    if (steps <= 26) return { chunks: [], toolCalls: [{ name: 'bash', arguments: { command: `printf 'Distinct evidence for step ${steps}\\n'` } }] };
    return { chunks: ['FINAL: Here is the plan.'] };
  });
  const { sess, config, dir, cleanup } = await session(await llm.start(), { supervisorMode: 'shadow', maxStepsPerTurn: 40 });
  try {
    const result = await sess.runTurn('Prepare a read-only plan.', config, { ...config.provider, kind: 'cloud', id: 'primary', name: 'Mock' });
    assert.equal(result.status, 'done');
    assert.equal(steps, 27, '26 tool steps plus the final response');
    assert.equal(reviews, 1);
    assert.match(await readFile(path.join(dir, 'events.jsonl'), 'utf8'), /"type":"task_progress_review"/);
  } finally { await llm.stop(); await cleanup(); }
});

test('live shadow records a failed tool checkpoint without changing the main prompt', async () => {
  const llm = mockLlm((_body, call) => call === 1
    ? { chunks: [], toolCalls: [{ name: 'bash', arguments: { command: "printf 'replay check failed'; exit 1" } }] }
    : { chunks: ['FINAL: Check finished.'] });
  const { sess, config, dir, cleanup } = await session(await llm.start(), { supervisorShadow: true, supervisorModelDir: undefined, testGoal: 'Verify the replay behavior' });
  try {
    const result = await sess.runTurn('Verify the replay behavior.', config, { ...config.provider, kind: 'cloud', id: 'primary', name: 'Mock' });
    assert.equal(result.status, 'done');
    assert.equal(llm.bodies.length, 2);
    assert.doesNotMatch(JSON.stringify(llm.bodies[1]?.messages), /judge-not-configured|supervisor-shadow/);
    const target = path.join(dir, 'supervisor-shadow.jsonl');
    let raw = '';
    for (let i = 0; !raw.trim() && i < 100; i++) {
      raw = await readFile(target, 'utf8').catch(() => '');
      if (!raw.trim()) await new Promise(r => setTimeout(r, 5));
    }
    const shadow = JSON.parse(raw.trim());
    assert.equal(shadow.signal, 'tool-failure');
    assert.equal(shadow.fallback, 'judge-not-configured');
    const seq = Number(shadow.checkpointId.split('#')[1]);
    const events = (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.ok(events.some(e => e.seq === seq && e.type === 'code_exec' && e.data.exitCode === 1));
  } finally { await llm.stop(); await cleanup(); }
});

for (const kind of ['cloud', 'local'] as const) test(`active supervisor guides a ${kind} turn using a local scorer`, async () => {
  const llm = mockLlm((_body, call) => call === 1
    ? { chunks: [], toolCalls: [{ name: 'bash', arguments: { command: "printf 'replay behavior failed'; exit 1" } }] }
    : { chunks: ['FINAL: Check finished.'] });
  const { sess, config, dir, cleanup } = await session(await llm.start(), { supervisorMode: 'active', requiredItemsCheck: false, evidenceCheck: false, testGoal: 'Verify the replay behavior' });
  try {
    const worker = path.join(dir, 'mock-python');
    await writeFile(worker, `#!/bin/sh\nIFS= read -r input\nprintf '%s\\n' '[{"label":"contradiction","confidence":0.99}]'\n`);
    await chmod(worker, 0o700);
    const result = await sess.runTurn('Verify the replay behavior.', { ...config, supervisorModelDir: dir, supervisorPython: worker }, { ...config.provider, kind, id: 'primary', name: 'Mock' });
    assert.equal(result.status, 'done');
    assert.equal(llm.bodies.length, 2);
    assert.doesNotMatch(JSON.stringify(llm.bodies[0]?.messages), /Task supervisor:/);
    assert.match(JSON.stringify(llm.bodies[1]?.messages), /Task supervisor: evidence may contradict/);
    const row = JSON.parse((await readFile(path.join(dir, 'supervisor-shadow.jsonl'), 'utf8')).trim());
    assert.equal(row.mode, 'active');
    assert.equal(row.facts.advice, 'continue');
    assert.equal(row.result.advice, 'investigate');
  } finally { await llm.stop(); await cleanup(); }
});
