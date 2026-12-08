import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LlmClient } from '../src/llm-client.ts';
import { ConversationLogger } from '../src/logger.ts';
import { AGENT_TOOLS, executeAgentTool, parseTextToolCalls } from '../src/pi-tools.ts';
import { SandboxRunner } from '../src/sandbox.ts';
import { startBatonServer } from '../src/server.ts';
import { ResourcePoolScheduler, runDynamicSubagent } from '../src/subagents.ts';
import { TokenBudgeter } from '../src/token-budget.ts';
import { ToolsRegistry } from '../src/tools-registry.ts';
import { defaultConfig } from '../src/config.ts';

test('AGENT_TOOLS exposes strictly the 4 Pi tools, exec_ts, and render_artifact', () => {
  assert.deepEqual(
    AGENT_TOOLS.map((t) => t.name),
    ['read', 'write', 'edit', 'bash', 'exec_ts', 'render_artifact'],
  );
});

test('parseTextToolCalls parses XML-tagged and JSON-fenced fallback tool calls', () => {
  const xmlCalls = parseTextToolCalls('<tool_call>{"name":"read","arguments":{"path":"a.txt","offset":1,"limit":20}}</tool_call>');
  assert.equal(xmlCalls?.length, 1);
  assert.equal(xmlCalls?.[0]?.name, 'read');
  assert.deepEqual(xmlCalls?.[0]?.arguments, { path: 'a.txt', offset: 1, limit: 20 });

  const jsonCalls = parseTextToolCalls('```json\n{"name":"bash","arguments":{"command":"ls"}}\n```');
  assert.equal(jsonCalls?.length, 1);
  assert.equal(jsonCalls?.[0]?.name, 'bash');

  assert.equal(parseTextToolCalls('{"name":"unknown_tool","arguments":{}}'), null);
});

test('executeAgentTool handles read, write, edit, bash, sandbox gates, and save_tool promotion via bash', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-pitools-'));
  const workspace = path.join(root, 'ws');
  const sessionDir = path.join(root, 'sess');
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await writeFile(path.join(workspace, 'app.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');

  const tools = new ToolsRegistry(workspace, sessionDir, { maxProjectTools: 8, promotionUses: 2, ttlDays: 14 });

  try {
    // 1. read
    const readRes = await executeAgentTool({
      toolCall: { id: 'c1', name: 'read', arguments: { path: 'app.ts', offset: 1, limit: 10 } },
      workspace,
      sessionDir,
      policy: 'workspace-write',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => false,
    });
    assert.equal(readRes.exitCode, 0);
    assert.match(readRes.output, /const a = 1;/);

    // 2. edit unique + error on missing/ambiguous
    const missingEdit = await executeAgentTool({
      toolCall: { id: 'c2', name: 'edit', arguments: { path: 'app.ts', oldText: 'not_here', newText: 'x' } },
      workspace,
      sessionDir,
      policy: 'workspace-write',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => false,
    });
    assert.equal(missingEdit.exitCode, 1);
    assert.match(missingEdit.output, /oldText not found/);

    const okEdit = await executeAgentTool({
      toolCall: { id: 'c3', name: 'edit', arguments: { path: 'app.ts', oldText: 'const b = 2;', newText: 'const b = 42;' } },
      workspace,
      sessionDir,
      policy: 'workspace-write',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => false,
    });
    assert.equal(okEdit.exitCode, 0);
    assert.deepEqual(okEdit.filesChanged, ['app.ts']);
    assert.equal(await readFile(path.join(workspace, 'app.ts'), 'utf8'), 'const a = 1;\nconst b = 42;\n');

    // 3. sandbox gate blocks outside read & write when denied
    let approvalPrompted = false;
    const deniedRead = await executeAgentTool({
      toolCall: { id: 'c4', name: 'read', arguments: { path: '/etc/hosts' } },
      workspace,
      sessionDir,
      policy: 'workspace-write',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => {
        approvalPrompted = true;
        return false;
      },
    });
    assert.equal(approvalPrompted, true);
    assert.equal(deniedRead.exitCode, 1);
    assert.match(deniedRead.output, /SandboxDenied/);

    const deniedMutatingBash = await executeAgentTool({
      toolCall: { id: 'c5', name: 'bash', arguments: { command: 'rm -f app.ts' } },
      workspace,
      sessionDir,
      policy: 'workspace-read',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => false,
    });
    assert.equal(deniedMutatingBash.exitCode, 1);
    assert.match(deniedMutatingBash.output, /SandboxDenied/);

    // 4. exec_ts writes, runs, and promotes a TS tool via baton.saveTool + baton.runTool
    const savedRes = await executeAgentTool({
      toolCall: {
        id: 'c6',
        name: 'exec_ts',
        arguments: {
          code: [
            'const saved = await baton.saveTool({',
            '  name: "add_args",',
            '  purpose: "Add two integer args",',
            '  code: "export default function run(input: number[]) { return Number(input[0] || 0) + Number(input[1] || 0); }",',
            '  language: "ts",',
            '});',
            'const firstRun = await baton.runTool("add_args", [19, 23]);',
            'console.log(JSON.stringify({ saved: saved.saved, out: firstRun.output }));',
          ].join('\n'),
        },
      },
      workspace,
      sessionDir,
      policy: 'workspace-write',
      allowPython: true,
      timeoutMs: 5000,
      readWindowChars: 4000,
      tools,
      onRequestApproval: async () => false,
    });
    assert.equal(savedRes.exitCode, 0);
    assert.match(savedRes.output, /"saved":true/);
    assert.match(savedRes.output, /"out":42/);

    const promotedList = await tools.listTools();
    assert.equal(promotedList[0]?.scope, 'project');
    assert.equal(promotedList[0]?.uses, 2);
    const indexText = await tools.formatPromptIndex(6);
    assert.match(indexText, /add_args\|Add two integer args\|\.baton\/tools\/add_args\.ts/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('AgentSession sends strictly 6 tools on wire, runs exec_ts + tool promotion, and supports text fallback', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-pisess-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'data.txt'), 'alpha\nbeta\ngamma\n', 'utf8');

  const wireRequests: Array<Record<string, unknown>> = [];
  let callNum = 0;
  let artifactId: string | undefined;
  const mock = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    if (!Array.isArray(body.tools) || !body.tools.length) {
      const content = JSON.stringify({ kind: 'continuation', reason: 'Redisplay the existing artifact.' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    wireRequests.push(body);
    callNum += 1;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (callNum === 1) {
      // Text fallback <tool_call> test
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: { content: '<tool_call>{"name":"read","arguments":{"path":"data.txt","offset":1,"limit":5}}</tool_call>' }, finish_reason: 'stop' }],
      })}\n\n`);
    } else if (callNum === 2) {
      // Native tool_call for exec_ts saving and running a reusable TS tool
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_exec_ts_1',
              type: 'function',
              function: {
                name: 'exec_ts',
                arguments: JSON.stringify({
                  code: [
                    'await baton.saveTool({',
                    '  name: "count_lines",',
                    '  purpose: "Count lines in a file",',
                    '  code: "import fs from \\"node:fs\\";\\nconsole.log(fs.readFileSync(process.argv[2], \\"utf8\\").trim().split(\\"\\\\n\\").length);",',
                    '  language: "ts",',
                    '});',
                    'const r = await baton.runTool("count_lines", ["data.txt"]);',
                    'console.log("LINES=" + r.stdout.trim());',
                  ].join('\n'),
                }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else if (callNum === 3) {
      // Native tool_call for exec_ts calling the promoted tool
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_exec_ts_2',
              type: 'function',
              function: {
                name: 'exec_ts',
                arguments: JSON.stringify({
                  code: 'const r = await baton.runTool("count_lines", ["data.txt"]); console.log(r.stdout.trim());',
                }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else if (callNum === 4 || callNum === 6) {
      const args = callNum === 4 ? { markup: '<b>Three lines</b>', title: 'Line count' } : { artifactId };
      const call = '<tool_call>' + JSON.stringify({ name: 'render_artifact', arguments: args }) + '</tool_call>';
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: call }, finish_reason: 'stop' }] }) + '\n\n');
    } else {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'FINAL: 3 lines' }, finish_reason: 'stop' }] }) + '\n\n');
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const port = (mock.address() as { port: number }).port;
  const baton = await startBatonServer({
    port: 0,
    logRoot: path.join(root, 'logs'),
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'local-9b' },
  });

  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'count lines' }),
    })).json() as { meta: { sessionId: string } };

    await fetch(`${baton.url}/api/sessions/${created.meta.sessionId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Count lines in data.txt using a reusable tool.' }),
    });

    let state: { running: boolean; meta: { status: string }; events: Array<{ type: string; data: Record<string, unknown> }> } = {
      running: true,
      meta: { status: 'active' },
      events: [],
    };
    for (let i = 0; i < 60; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${created.meta.sessionId}`)).json() as typeof state;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(state.meta.status, 'done');
    assert.equal(state.events.find((e) => e.type === 'final')?.data.text, '3 lines');
    const artifacts = () => state.events.filter(e => e.type === 'code_exec' && e.data.artifact);
    assert.equal(artifacts().length, 1);
    const ref = artifacts()[0]?.data.artifact as { id: string };
    artifactId = ref.id;
    const artifactResponse = await fetch(baton.url + '/api/sessions/' + created.meta.sessionId + '/artifacts/' + ref.id);
    assert.equal(artifactResponse.status, 200);
    assert.match(await artifactResponse.text(), /<b>Three lines<\/b>/);
    const again = await fetch(baton.url + '/api/sessions/' + created.meta.sessionId + '/message', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Show the same visual again.' }),
    });
    assert.equal(again.status, 202);
    for (let i = 0; i < 60; i++) {
      state = await (await fetch(baton.url + '/api/sessions/' + created.meta.sessionId)).json() as typeof state;
      if (!state.running) break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(artifacts().length, 2);
    assert.deepEqual(artifacts()[1]?.data.artifact, ref);

    // Verify strictly the 4 Pi tools + exec_ts + render_artifact were passed on the wire
    const sentTools = (wireRequests[0]?.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    assert.deepEqual(sentTools, ['read', 'write', 'edit', 'bash', 'exec_ts', 'render_artifact']);

    // Verify TOOLS: index appeared in step 3 after exec_ts saved count_lines
    const step3User = (wireRequests[2]?.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'user')?.content ?? '';
    assert.match(step3User, /count_lines\|Count lines in a file\|/);
  } finally {
    await baton.close();
    await new Promise<void>((r) => mock.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});

test('runDynamicSubagent executes Pi read and edit tools within ResourcePoolScheduler', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-subpi-'));
  const workspace = path.join(root, 'ws');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'note.txt'), 'status=pending\n', 'utf8');

  let step = 0;
  const mock = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    step += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (step === 1) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'sub_edit_1', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: 'note.txt', oldText: 'status=pending', newText: 'status=done' }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: updated note.txt' }, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const port = (mock.address() as { port: number }).port;

  try {
    const logger = new ConversationLogger(logRoot);
    const { dir: sessionDir } = await logger.createSession({
      sessionId: 'subtest',
      workspace,
      goal: 'subagent test',
      model: 'mock-8b',
      targetContextLimit: 8192,
      charsPerToken: 3.0,
    });
    const outcome = await runDynamicSubagent({
      workerId: 'w_1',
      request: { task: 'Mark note.txt done', files: [{ path: 'note.txt', startLine: 1, endLine: 5 }] },
      workspace,
      sessionDir,
      config: {
        ...defaultConfig(),
        logRoot,
        provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'mock-8b' },
      },
      llm: new LlmClient(),
      budgeter: new TokenBudgeter(3.0),
      scheduler: new ResourcePoolScheduler(16384),
      sandbox: new SandboxRunner(),
      logger,
      tools: new ToolsRegistry(workspace, sessionDir),
      onRequestApproval: async () => false,
    });
    assert.equal(outcome.status, 'done');
    assert.deepEqual(outcome.filesChanged, ['note.txt']);
    assert.equal(await readFile(path.join(workspace, 'note.txt'), 'utf8'), 'status=done\n');
  } finally {
    await new Promise<void>((r) => mock.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});

test('AgentSession context_budget_threshold preserves atomic sliding recent turns alongside pinned SSSM', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-sliding-'));
  const workspace = path.join(root, 'ws');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'a.txt'), 'alpha '.repeat(350) + '\n', 'utf8');
  await writeFile(path.join(workspace, 'b.txt'), 'beta '.repeat(350) + '\n', 'utf8');
  await writeFile(path.join(workspace, 'c.txt'), 'gamma '.repeat(350) + '\n', 'utf8');

  const wireMessages: Array<Array<{ role: string; content: string; tool_calls?: unknown[] }>> = [];
  let callNum = 0;
  const mock = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content: string; tool_calls?: unknown[] }>;
    };
    if (body.messages[0]?.content.includes('Distill the user')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'invalid summary' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    const isCompactionCall = body.messages[0]?.content.includes('forward-looking execution brief');
    if (!isCompactionCall) {
      wireMessages.push(body.messages);
    }
    callNum += 1;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (isCompactionCall) {
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: { content: 'TASK: inspect files\nDONE_VS_TODO: read a.txt\nNEXT_ACTION: finish\nARTIFACTS: a.txt' }, finish_reason: 'stop' }],
      })}\n\n`);
    } else if (wireMessages.length === 1) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'a.txt', offset: 1, limit: 20 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else if (wireMessages.length === 2) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'b.txt', offset: 1, limit: 20 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else if (wireMessages.length === 3) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{ index: 0, id: 'c3', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'c.txt', offset: 1, limit: 20 }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: inspected all' }, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const port = (mock.address() as { port: number }).port;
  const baton = await startBatonServer({
    port: 0,
    logRoot: path.join(root, 'logs'),
    dynamicMainContext: false,
    mainMaxTokens: 16384,
    minOutputTokens: 320,
    runawayGuardTokens: 32768,
    safetyMargin: 200,
    compactionReserve: 300,
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'local-compact' },
  });

  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'read a, b, c' }),
    })).json() as { meta: { sessionId: string } };

    await fetch(`${baton.url}/api/sessions/${created.meta.sessionId}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Read a.txt, b.txt, c.txt.\n' + ' keep this original verbatim'.repeat(1300) }),
    });

    let state: { running: boolean; meta: { status: string }; events: Array<{ type: string; data: Record<string, unknown> }> } = {
      running: true,
      meta: { status: 'active' },
      events: [],
    };
    for (let i = 0; i < 80; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${created.meta.sessionId}`)).json() as typeof state;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(state.meta.status, 'done');
    const resetEv = state.events.find((e) => e.type === 'window_reset' && e.data.reason === 'context_budget_threshold');
    assert.ok(resetEv, 'Expected context_budget_threshold window_reset');
    assert.ok(Number(resetEv.data.preservedTailMessages) >= 2, 'Expected atomic assistant+tool tail to be preserved');

    // Verify no orphaned tool message in the post-reset prompt
    const postResetMsgs = wireMessages[wireMessages.length - 1] ?? [];
    for (let i = 0; i < postResetMsgs.length; i++) {
      if (postResetMsgs[i]!.role === 'tool') {
        assert.equal(postResetMsgs[i - 1]?.role, 'assistant');
        assert.ok(postResetMsgs[i - 1]?.tool_calls?.length);
      }
    }
  } finally {
    await baton.close();
    await new Promise<void>((r) => mock.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
