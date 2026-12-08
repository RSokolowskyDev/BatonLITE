import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentSession } from '../src/agent-loop.ts';
import { defaultConfig } from '../src/config.ts';
import { estimateLocalContextLimit, inspectLmStudioModel } from '../src/lm-studio.ts';
import { LlmClient } from '../src/llm-client.ts';
import { ConversationLogger } from '../src/logger.ts';

import { SandboxRunner, searchWorkspaceFile, stripModelReasoningTags } from '../src/sandbox.ts';
import { StallDetector, TaskLedger } from '../src/progress-ledger.ts';
import { startBatonServer } from '../src/server.ts';
import { ResourcePoolScheduler } from '../src/subagents.ts';
import { WorkerPool } from '../src/worker-pool.ts';
import { computeContextPolicy } from '../src/context-policy.ts';
import { TokenBudgeter } from '../src/token-budget.ts';
import { ToolsRegistry } from '../src/tools-registry.ts';

test('estimateLocalContextLimit adapts to model size and 18% RAM reserve with 32K cap', () => {
  const gb = 1024 ** 3;
  // 24GB MacBook running a ~27B Q4 (~17.5GB) model -> tighter window (6K-16K), never 32K+
  const bigModel = estimateLocalContextLimit({
    totalRamBytes: 24 * gb,
    availableRamBytes: 18 * gb,
    modelSizeBytes: 17.5 * gb,
    paramsBillion: 27,
    architecture: 'qwen3.6',
    modelMaxContext: 262144,
    maxCap: 32768,
    ramReserveFraction: 0.18,
  });
  assert.ok(bigModel.recommendedContext >= 6144 && bigModel.recommendedContext <= 16384);

  // 36GB MacBook running an 8B Q4 (~5GB) model -> hits 32K efficiency cap
  const smallModel = estimateLocalContextLimit({
    totalRamBytes: 36 * gb,
    availableRamBytes: 28 * gb,
    modelSizeBytes: 5 * gb,
    paramsBillion: 8,
    architecture: 'llama',
    modelMaxContext: 131072,
    maxCap: 32768,
    ramReserveFraction: 0.18,
  });
  assert.equal(smallModel.recommendedContext, 32768);
});

test('ResourcePoolScheduler.tryReserveExtra elastically expands and releases budget', async () => {
  const pool = new ResourcePoolScheduler(10240);
  const relBase = await pool.acquire(4608);
  const relExtra = pool.tryReserveExtra(2048);
  assert.ok(relExtra);
  assert.equal(pool.getStatus().usedBudget, 6656);
  assert.equal(pool.tryReserveExtra(4096), null);
  relExtra();
  assert.equal(pool.getStatus().usedBudget, 4608);
  relBase();
  assert.equal(pool.getStatus().usedBudget, 0);
});

test('SandboxRunner exposes baton.readWindow and baton.batchFile inside workspace', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-readwin-'));
  const sessionDir = path.join(root, 'sess');
  await mkdir(sessionDir, { recursive: true });
  const lines = Array.from({ length: 40 }, (_, i) => `line_${i + 1}`);
  await writeFile(path.join(root, 'big.txt'), lines.join('\n'), 'utf8');

  try {
    const runner = new SandboxRunner();
    const res = await runner.execute({
      workspace: root,
      sessionDir,
      stepId: 's1',
      language: 'ts',
      code: `const w = await baton.readWindow("big.txt", 10, 12);\nconst s = await baton.search("big.txt", /line_1\\d/);\nconst b = await baton.batchFile("big.txt", 200);\nconsole.log(JSON.stringify({ content: w.content, total: w.totalLines, batches: b.length, hits: s.matchCount }));`,
      policy: 'workspace-write',
      timeoutMs: 5000,
      allowPython: true,
      bridge: {
        onPlan: async () => undefined,
        onDone: async () => undefined,
        onSpawn: async () => { throw new Error('unused'); },
        onListTools: async () => [],
        onSaveTool: async () => ({ saved: false }),
        onFinish: async () => undefined,
        onRequestApproval: async () => false,
      },
    });
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout.trim()) as { content: string; total: number; batches: number; hits: number };
    assert.equal(parsed.content, 'line_10\nline_11\nline_12');
    assert.equal(parsed.total, 40);
    assert.ok(parsed.batches >= 1);
    assert.ok(parsed.hits >= 1);

    // Named destructured imports from 'baton' bind cleanly to the pre-injected baton global
    const namedImportRes = await runner.execute({
      workspace: root,
      sessionDir,
      stepId: 's2',
      language: 'ts',
      code: `import { readWindow, search as findInFile } from 'baton';\nconst s = await findInFile("big.txt", "line_2");\nconst w = await readWindow("big.txt", s.matches[0].startLine, s.matches[0].endLine);\nconsole.log(JSON.stringify({ lines: w.content.split("\\n").length, hits: s.matchCount, hasLine2: w.content.includes("line_2") }));`,
      policy: 'workspace-write',
      timeoutMs: 5000,
      allowPython: false,
      bridge: {
        onPlan: async () => undefined,
        onDone: async () => undefined,
        onSpawn: async () => { throw new Error('unused'); },
        onListTools: async () => [],
        onSaveTool: async () => ({ saved: false }),
        onFinish: async () => undefined,
        onRequestApproval: async () => false,
      },
    });
    assert.equal(namedImportRes.exitCode, 0, namedImportRes.stderr);
    const namedParsed = JSON.parse(namedImportRes.stdout.trim()) as { lines: number; hits: number; hasLine2: boolean };
    assert.ok(namedParsed.lines >= 1);
    assert.ok(namedParsed.hits >= 1);
    assert.equal(namedParsed.hasLine2, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Server supports PATCH /api/config, POST /api/providers/test, DELETE /api/providers/:id, and logs budget_outcome', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-ui-api-'));
  const prevHome = process.env.BATON_HOME;
  process.env.BATON_HOME = path.join(root, 'home');
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });

  const mock = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen-test-8b' }] }));
      return;
    }
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 12 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = (mock.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const baton = await startBatonServer({
    port: 0,
    logRoot: path.join(root, 'logs'),
    provider: { baseUrl, apiKey: '', model: 'qwen-test-8b' },
  });

  try {
    const patch = await fetch(`${baton.url}/api/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandboxPolicy: 'workspace-read' }),
    });
    assert.equal(patch.status, 200);
    assert.equal((await patch.json()).sandboxPolicy, 'workspace-read');

    const testRes = await fetch(`${baton.url}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test', kind: 'local', baseUrl, model: 'qwen-test-8b' }),
    });
    const testJson = (await testRes.json()) as { ok: boolean; modelsFound: string[] };
    assert.equal(testJson.ok, true);
    assert.deepEqual(testJson.modelsFound, ['qwen-test-8b']);

    const add = await (await fetch(`${baton.url}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Extra', kind: 'local', baseUrl, model: 'qwen-test-8b' }),
    })).json() as { id: string; profiles: Array<{ id: string }> };
    assert.ok(add.profiles.some((p) => p.id === add.id));

    const del = await fetch(`${baton.url}/api/providers/${add.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).profiles.some((p: { id: string }) => p.id === add.id), false);

    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'verify budget_outcome' }),
    })).json() as { meta: { sessionId: string } };
    const sid = created.meta.sessionId;
    await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'say ok' }),
    });

    let state: { running: boolean; events: Array<{ type: string; data: Record<string, unknown> }> } = { running: true, events: [] };
    for (let i = 0; i < 60; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json() as typeof state;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(state.events.some((e) => e.type === 'budget_outcome' && e.data.status === 'done'));
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    if (prevHome === undefined) delete process.env.BATON_HOME;
    else process.env.BATON_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('AgentSession requires workspace execution before FINAL', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-tool-guard-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'secret.txt'), 'line1\nVALUE=42\nline3\n', 'utf8');

  let calls = 0;
  const mock = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (calls === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: guessed 0' }, finish_reason: 'stop' }] })}\n\n`);
    } else if (calls === 2) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_read_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'secret.txt', offset: 1, limit: 10 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: VALUE=42' }, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = (mock.address() as { port: number }).port;
  const baton = await startBatonServer({
    port: 0,
    logRoot: path.join(root, 'logs'),
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'mock-8b' },
  });

  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'check secret.txt' }),
    })).json() as { meta: { sessionId: string } };
    const sid = created.meta.sessionId;
    await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Read secret.txt and tell me the value.' }),
    });
    let state: { running: boolean; events: Array<{ type: string; data: Record<string, unknown> }> } = { running: true, events: [] };
    for (let i = 0; i < 60; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json() as typeof state;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(state.events.some((e) => e.type === 'code_exec'));
    assert.equal(state.events.find((e) => e.type === 'final')?.data.text, 'VALUE=42');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('searchWorkspaceFile supports multi-line phrases + headPreview and AgentSession rejects zero-evidence FINAL', async () => {
  assert.equal(stripModelReasoningTags('<|channel>thought\n<channel|>FINAL: D'), 'FINAL: D');
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-search-head-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  const docPath = path.join(workspace, 'doc.txt');
  await writeFile(docPath, '1. Overview Header\nShould we read\nHeart of Darkness?\nActual secret: 99\n');

  const wrapped = await searchWorkspaceFile(docPath, 'doc.txt', 'read Heart of Darkness');
  assert.equal(wrapped.matchCount, 1);
  assert.equal(wrapped.matches[0]?.lineNumber, 2);

  const missed = await searchWorkspaceFile(docPath, 'doc.txt', 'unmatched_token_xyz');
  assert.equal(missed.matchCount, 0);
  assert.ok(missed.headPreview?.includes('Overview Header'));

  const longPrePath = path.join(workspace, 'long.txt');
  await writeFile(longPrePath, `${'A'.repeat(1200)}\nTARGET_CENTER_LINE_TOKEN\n${'B'.repeat(400)}\n`);
  const centered = await searchWorkspaceFile(longPrePath, 'long.txt', 'TARGET_CENTER_LINE_TOKEN', 1);
  assert.equal(centered.matchCount, 1);
  assert.ok(centered.matches[0]?.excerpt.includes('TARGET_CENTER_LINE_TOKEN'));

  const spillDir = path.join(root, 'spill');
  await mkdir(spillDir, { recursive: true });
  const spillFile = path.join(spillDir, 's1.log');
  await writeFile(spillFile, 'SPILLED_TOKEN_XYZ\n');

  const runner = new SandboxRunner();
  let approvalCalled = false;
  const cjsRes = await runner.execute({
    workspace,
    sessionDir: root,
    stepId: 'cjs1',
    language: 'ts',
    code: `const fs = require("fs");\nconsole.log(fs.readFileSync("doc.txt", "utf8").split("\\n")[0]);\nconsole.log(fs.readFileSync(${JSON.stringify(spillFile)}, "utf8").trim());`,
    policy: 'workspace-write',
    timeoutMs: 5000,
    allowPython: false,
    bridge: {
      onPlan: async () => {},
      onDone: async () => {},
      onSpawn: async () => ({ workerId: 'w', status: 'done', summary: '', filesChanged: [], tokensUsed: 0, tierAllocated: 0 }),
      onListTools: async () => [],
      onSaveTool: async () => ({ promoted: false, activeTools: [] }),
      onFinish: async () => {},
      onRequestApproval: async () => {
        approvalCalled = true;
        return false;
      },
      onReadWindow: async () => ({ path: 'doc.txt', startLine: 1, endLine: 1, totalLines: 1, content: '', truncated: false }),
      onSearch: async () => ({ path: 'doc.txt', totalLines: 1, matchCount: 0, matches: [] }),
      onBatchFile: async () => [],
    },
  });
  assert.equal(approvalCalled, false);
  assert.equal(cjsRes.exitCode, 0);
  assert.match(cjsRes.stdout, /1\. Overview Header/);
  assert.match(cjsRes.stdout, /SPILLED_TOKEN_XYZ/);

  let turn = 0;
  const mock = http.createServer((_req, res) => {
    turn += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (turn === 1) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_zero_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo "Keyword not found in direct search"' }) } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      })}\n\n`);
    } else if (turn === 3) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'call_read_doc', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'doc.txt', offset: 1, limit: 10 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      })}\n\n`);
    } else {
      const reply = turn === 2 ? '<|channel>thought\n<channel|>FINAL: wrong_guess' : '<|channel>thought\n<channel|>FINAL: secret_99';
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = (mock.address() as { port: number }).port;
  const baton = await startBatonServer({
    port: 0,
    dataDir: path.join(root, 'data'),
    logRoot: path.join(root, 'logs'),
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'mock-8b' },
  });

  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'read doc.txt' }),
    })).json() as { meta: { sessionId: string } };
    const sid = created.meta.sessionId;
    await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Read doc.txt and report actual secret.' }),
    });
    let state: { running: boolean; events: Array<{ type: string; data: Record<string, unknown> }> } = { running: true, events: [] };
    for (let i = 0; i < 60; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json() as typeof state;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(turn, 4);
    assert.equal(state.events.find((e) => e.type === 'final')?.data.text, 'secret_99');
    assert.ok(!state.events.some((e) => e.type === 'assistant_message' && String(e.data.content).includes('<|channel>')));
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test('TokenBudgeter.computeStepObservationCaps scales with remaining headroom and baton.runTool executes + promotes tools', async () => {
  const budgeter = new TokenBudgeter(3.0);
  const policy = { targetContextLimit: 16384, minOutputTokens: 1024, safetyMargin: 512, compactionReserve: 1200 };
  const early = budgeter.computeStepObservationCaps(700, policy, 2400);
  const late = budgeter.computeStepObservationCaps(13000, policy, 2400);
  assert.ok(early.maxInlineChars > 10_000);
  assert.ok(early.readWindowChars > 10_000);
  assert.ok(early.searchBudgetChars >= 8000);
  assert.equal(late.maxInlineChars, 2400);
  assert.equal(late.readWindowChars, 3800);

  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-runtool-'));
  const ws = path.join(root, 'ws');
  const sess = path.join(root, 'sess');
  await mkdir(ws, { recursive: true });
  await mkdir(sess, { recursive: true });
  await writeFile(path.join(ws, 'doc.txt'), 'Overview line\nsecret=1\n');
  const registry = new ToolsRegistry(ws, sess, { maxProjectTools: 8, promotionUses: 2, ttlDays: 14 });
  const saved = await registry.recordVerifiedTool({
    name: 'sum_nums',
    purpose: 'Sum numeric array',
    code: 'export default function(input: { nums: number[] }) { return input.nums.reduce((a, b) => a + b, 0); }',
    language: 'ts',
    exitCode: 0,
  });
  assert.equal(saved.scope, 'session');

  const runner = new SandboxRunner();
  const res = await runner.execute({
    workspace: ws,
    sessionDir: sess,
    stepId: 'rt1',
    language: 'ts',
    code: 'const { baton } = await import("baton");\nconst s = await baton.search("doc.txt", ["Overview", "secret"]);\nconst out = await baton.runTool("sum_nums", { nums: [10, 20, 12] });\nconsole.log(JSON.stringify({ matches: s.matchCount, out }));',
    policy: 'workspace-write',
    timeoutMs: 5000,
    allowPython: false,
    bridge: {
      onPlan: async () => {},
      onDone: async () => {},
      onSpawn: async () => ({ workerId: 'w', status: 'done', summary: '', filesChanged: [], tokensUsed: 0, tierAllocated: 0 }),
      onListTools: async () => registry.listTools(),
      onSaveTool: async (opts) => registry.recordVerifiedTool({ ...opts, exitCode: 0 }),
      onRunTool: async ({ name, input }) => registry.runSavedTool(name, input, 5000),
      onFinish: async () => {},
      onRequestApproval: async () => false,
    },
  });
  try {
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.stdout.trim());
    assert.ok(parsed.matches >= 1);
    assert.equal(parsed.out.output, 42);
    const listed = await registry.listTools();
    assert.equal(listed[0]?.scope, 'project');
    assert.equal(listed[0]?.uses, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Hardware capacity does not credit unmeasured paging gains; task estimates use a separate ceiling', async () => {
  const gb = 1024 ** 3;
  // Algorithm 1: Resource ceiling for 14.6GB 26B-A4B MLX on 24GB Mac with oMLX paged KV
  const hardware = {
    totalRamBytes: 24 * gb,
    availableRamBytes: 14 * gb,
    modelSizeBytes: 14.6 * gb,
    paramsBillion: 26,
    architecture: 'gemma4',
    pagedKv: true,
    maxCap: 32768,
    ramReserveFraction: 0.18,
  };
  const omlxCap = estimateLocalContextLimit(hardware);
  assert.equal(omlxCap.ramBudgetBytes, estimateLocalContextLimit({...hardware, pagedKv:false}).ramBudgetBytes);
  assert.ok(omlxCap.recommendedContext > 0 && omlxCap.recommendedContext <= hardware.maxCap);
  assert.equal(omlxCap.recommendedContext % 512, 0);

  // Algorithm 2: Task-specific context estimation (standard vs tool-authoring vs large artifact)
  const budgeter = new TokenBudgeter(3.2);
  const common = {
    prefillTokens: 700,
    minOutputTokens: 1024,
    safetyMargin: 512,
    compactionReserve: 1200,
    hardwareCeiling: 32768, // exercise distinct task estimates under a feasible 32K ceiling
  };
  const quickTask = budgeter.estimateTaskContext({
    ...common,
    userMessage: 'Summarize README.md',
    workspaceFileCount: 1,
    workspaceTotalBytes: 2000,
    largestFileBytes: 2000,
  });
  const toolTask = budgeter.estimateTaskContext({
    ...common,
    userMessage: 'Write a reusable parser tool with baton.saveTool and call it on logs.',
    workspaceFileCount: 3,
    workspaceTotalBytes: 18_000,
    largestFileBytes: 12_000,
  });
  const bigDocTask = budgeter.estimateTaskContext({
    ...common,
    userMessage: 'Search doc.txt for the court reform policy and answer.',
    workspaceFileCount: 1,
    workspaceTotalBytes: 165_000,
    largestFileBytes: 165_000,
  });
  const bigDocScriptTask = budgeter.estimateTaskContext({
    ...common,
    userMessage: 'Question: What is the policy?\nWrite a short ```ts script to read doc.txt and extract the answer.\nWait for output.',
    workspaceFileCount: 1,
    workspaceTotalBytes: 165_000,
    largestFileBytes: 165_000,
  });
  assert.equal(quickTask.taskProfile, 'standard');
  assert.equal(toolTask.taskProfile, 'tool_authoring');
  assert.equal(bigDocTask.taskProfile, 'large_artifact');
  assert.equal(bigDocScriptTask.taskProfile, 'large_artifact');
  assert.ok(toolTask.allocatedContext > quickTask.allocatedContext);
  assert.ok(bigDocTask.allocatedContext >= toolTask.allocatedContext);
  assert.ok(toolTask.reservedSubagentBudget >= 4096);
  assert.equal(toolTask.allocatedContext % 512, 0);
  assert.equal(bigDocTask.allocatedContext % 512, 0);

  // Repeated identical stdout without file writes triggers stage 1 recovery
  const stallDetector = new StallDetector(2);
  assert.equal(stallDetector.observeStep({ taskId: 't1', exitCode: 0, outputSignature: 'II. Line 74', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(stallDetector.observeStep({ taskId: 't1', exitCode: 0, outputSignature: 'II. Line 74', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(stallDetector.observeStep({ taskId: 't1', exitCode: 0, outputSignature: 'II. Line 74', filesChangedCount: 0, taskCompleted: false }), 'none');
  assert.equal(stallDetector.observeStep({ taskId: 't1', exitCode: 0, outputSignature: 'II. Line 74', filesChangedCount: 0, taskCompleted: false }), 'stage_1_guide_and_reset');

  // OpenAI /v1/models local probe (oMLX-style endpoint via BATON_PROBE_LOCAL_MODELS=1)
  const prevProbe = process.env.BATON_PROBE_LOCAL_MODELS;
  process.env.BATON_PROBE_LOCAL_MODELS = '1';
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gemma-4-26b-a4b-qat', max_model_len: 24576 }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const inspected = await inspectLmStudioModel({
      id: 'omlx',
      name: 'oMLX',
      kind: 'local',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: '',
      model: 'gemma-4-26b-a4b-qat',
    });
    assert.ok(inspected.metadata?.key.toLowerCase().includes('gemma-4-26b'));
    assert.equal(inspected.metadata?.maxContextLength, 24576);
    assert.ok(inspected.recommendation && inspected.recommendation.recommendedContext > 0 && inspected.recommendation.recommendedContext <= 24576);
  } finally {
    if (prevProbe === undefined) delete process.env.BATON_PROBE_LOCAL_MODELS;
    else process.env.BATON_PROBE_LOCAL_MODELS = prevProbe;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});


function mockLlm(handler: (body: Record<string, unknown>, call: number) => { chunks: string[]; finishReason?: string; usage?: { prompt_tokens: number; completion_tokens: number } }) {
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    JSON.parse(Buffer.concat(buf).toString('utf8'));
    const r = handler({}, ++calls);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const c of r.chunks) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}

`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: r.finishReason ?? 'stop' }], usage: r.usage ?? { prompt_tokens: 50, completion_tokens: 10 } })}

`);
    res.write('data: [DONE]\n\n'); res.end();
  });
  return {
    start: () => new Promise<string>((ok) => server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))),
    stop: () => new Promise<void>((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}

test('saturated shared pool does not block cloud main; cloud turn keeps 32768 and releases registration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-cloud-pool-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  const logRoot = path.join(root, 'logs');
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(65536);
  // Saturate the pool except a small reserve.
  const release = scheduler.tryAcquire(65536 - 1024);
  assert.ok(release);
  const usedBefore = scheduler.getStatus().usedBudget;

  const llm = mockLlm(() => ({ chunks: ['FINAL: cloud ok'] }));
  const config = { ...defaultConfig(), provider: { baseUrl: await llm.start(), apiKey: '', model: 'cloud-model' }, logRoot,
    totalConcurrentContextBudget: 65536, mainMaxTokens: 32768, targetContextLimit: 32768, dynamicMainContext: false };
  const { dir, meta } = await logger.createSession({ sessionId: 'sess-cloud-pool', workspace, goal: 'cloud turn', model: 'cloud-model', targetContextLimit: 32768, charsPerToken: 3 });
  const workerPool = new WorkerPool({ totalBudget: 65536, workerReserve: 0, maxConcurrentWorkers: 4, mainReserve: 0, weightPerWorker: 1 }, scheduler);
  const sess = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(meta.goal), config, llm: new LlmClient(), logger, sandbox: new SandboxRunner(), scheduler, workerPool, emitUi: () => {} });
  try {
    const res = await sess.runTurn('Say ok.', config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    const ctx = sess.latestContext;
    assert.ok(ctx);
    assert.equal(ctx.contextLimit, 32768, 'cloud main keeps 32768 ceiling');
    assert.equal(sess.workerPool.isMainRegistered(), false, 'main unregistered after cloud turn (no leak)');
    assert.equal(scheduler.getStatus().usedBudget, usedBefore, 'pool reservation unchanged by cloud turn');
  } finally {
    release?.();
    await llm.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('cloud estimator/compaction tracks 32768 ceiling and compacts at reserved threshold', () => {
  const policy = computeContextPolicy({
    provider: { kind: 'cloud', baseUrl: 'https://api.example.com/v1', apiKey: 'x', model: 'cloud-model' },
    modelMaxContext: 131072,
    maxCap: 32768,
  });
  assert.equal(policy.providerKind, 'cloud');
  assert.equal(policy.mainMaxTokens, 32768, 'cloud default ceiling is 32768');

  const budgeter = new TokenBudgeter(3.0);
  const budgetPolicy = { targetContextLimit: 32768, minOutputTokens: 1024, safetyMargin: 512, compactionReserve: 1200 };
  // An input that leaves less than minOutputTokens room (after reserves) needs compaction.
  const oversized = 'x'.repeat((32768 - 1024 - 512 - 1200 + 1) * 3);
  assert.ok(budgeter.needsCompaction([{ role: 'user', content: oversized }], budgetPolicy), 'cloud compacts at safety/output-reserved threshold');
  const fits = 'x'.repeat(100);
  assert.ok(!budgeter.needsCompaction([{ role: 'user', content: fits }], budgetPolicy), 'small cloud input does not compact');
});


test('long original request is distilled before the main cloud turn', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-cloud-pool-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  const logRoot = path.join(root, 'logs');
  const logger = new ConversationLogger(logRoot);
  const scheduler = new ResourcePoolScheduler(65536);
  // Saturate the pool except a small reserve.
  const release = scheduler.tryAcquire(65536 - 1024);
  assert.ok(release);
  const usedBefore = scheduler.getStatus().usedBudget;

  const llm = mockLlm((_body, call) => ({ chunks: [call === 1 ? JSON.stringify({goal:'Prepare the assignment submission',brief:'DELIVERABLE: PR link and one truthful sentence. CONSTRAINTS: December 2.'}) : 'FINAL: cloud ok'] }));
  const config = { ...defaultConfig(), provider: { baseUrl: await llm.start(), apiKey: '', model: 'cloud-model' }, logRoot,
    totalConcurrentContextBudget: 65536, mainMaxTokens: 32768, targetContextLimit: 32768, dynamicMainContext: false };
  const { dir, meta } = await logger.createSession({ sessionId: 'sess-cloud-pool', workspace, goal: 'cloud turn', model: 'cloud-model', targetContextLimit: 32768, charsPerToken: 3 });
  const workerPool = new WorkerPool({ totalBudget: 65536, workerReserve: 0, maxConcurrentWorkers: 4, mainReserve: 0, weightPerWorker: 1 }, scheduler);
  const sess = new AgentSession({ sessionId: meta.sessionId, sessionDir: dir, meta, ledger: new TaskLedger(meta.goal), config, llm: new LlmClient(), logger, sandbox: new SandboxRunner(), scheduler, workerPool, emitUi: () => {} });
  try {
    const original = 'Help with my assignment. ' + 'Website navigation and repeated rubric. '.repeat(100);
    const res = await sess.runTurn(original, config, { id: 'primary', name: 'P', kind: 'cloud', ...config.provider });
    assert.equal(res.status, 'done');
    assert.equal(sess.meta.distilledRequest?.goal, 'Prepare the assignment submission');
    assert.equal(sess.baton?.getOriginalRequest(), original);
    assert.equal(sess.baton?.getGoalVersion(), 1);
    const ctx = sess.latestContext;
    assert.ok(ctx);
    assert.equal(ctx.contextLimit, 32768, 'cloud main keeps 32768 ceiling');
    assert.equal(sess.workerPool.isMainRegistered(), false, 'main unregistered after cloud turn (no leak)');
    assert.equal(scheduler.getStatus().usedBudget, usedBefore, 'pool reservation unchanged by cloud turn');
  } finally {
    release?.();
    await llm.stop();
    await rm(root, { recursive: true, force: true });
  }
});
