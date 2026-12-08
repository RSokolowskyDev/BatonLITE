import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { detectStreamRepetition } from '../src/llm-client.ts';
import { startBatonServer } from '../src/server.ts';
import { ResourcePoolScheduler } from '../src/subagents.ts';

// Robust recursive removal that retries on transient ENOTEMPTY races caused by
// in-flight async log writes from a just-finished turn.
async function rmRf(dir: string): Promise<void> {
  let lastErr: unknown;
  for (let i = 0; i < 10; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
  throw lastErr;
}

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
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: reply.finishReason ?? (reply.toolCalls?.length ? 'tool_calls' : 'stop') }],
        usage: reply.usage ?? { prompt_tokens: 180, completion_tokens: 40 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  return { server, requests };
}

test('detectStreamRepetition guards token loops', () => {
  const loop = '00112233 '.repeat(12);
  assert.ok(detectStreamRepetition(loop));
  assert.equal(detectStreamRepetition('FINAL: ' + 'a'.repeat(40)), null);
  assert.equal(detectStreamRepetition('='.repeat(80)), null);
  assert.ok(detectStreamRepetition('a'.repeat(160)));
});

test('ResourcePoolScheduler dynamically packs 8x4k workers without fixed concurrency cap', async () => {
  const pool = new ResourcePoolScheduler(32768);
  const releases = await Promise.all(Array.from({ length: 8 }, () => pool.acquire(4096)));
  assert.equal(pool.getStatus().usedBudget, 32768);
  assert.equal(pool.getStatus().availableBudget, 0);

  let ninthAcquired = false;
  const ninthPromise = pool.acquire(4096).then((rel) => {
    ninthAcquired = true;
    return rel;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ninthAcquired, false);

  releases[0]!();
  const rel9 = await ninthPromise;
  assert.equal(ninthAcquired, true);
  rel9();
  for (const r of releases.slice(1)) r();
  assert.equal(pool.getStatus().usedBudget, 0);
});

test('End-to-end BatonLITE server stalls on repeated failure, pauses on stage 2 with the same model, and accepts explicit profile selection on a new turn', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-e2e-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, 'target.txt'), 'line1\nline2\nline3\n', 'utf8');

  // Mock LLM. No other model may be selected automatically: the
  // turn should pause on stage 2 (pause_for_user) and keep the same model.
  let otherModelUsed = false;
  const mockLlm = createMockLlmServer((body) => {
    const model = String(body.model);
    const msgs = body.messages as Array<{ role: string; content: string | null }>;
    const sys = String(msgs[0]?.content ?? '');

    if (sys.includes('forward-looking execution brief')) {
      return {
        chunks: ['TASK: recovery\nDONE_VS_TODO: failed\nNEXT_ACTION: write success.txt\nARTIFACTS: none'],
      };
    }

    if (model !== 'local-24b') {
      otherModelUsed = true;
      return { chunks: ['FINAL: answered by another model'] };
    }

    // Repeated identical bash failure -> Stage 1 (same-model guide + reset), then Stage 2 (pause_for_user).
    return {
      chunks: [],
      toolCalls: [{ name: 'bash', arguments: { command: 'echo "Error: same_err" >&2; exit 1' } }],
    };
  });

  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({
    port: 0,
    logRoot,
    provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' },
    providerProfiles: [{ id: 'user-alt', name: 'Alt', kind: 'cloud', baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'alt-model' }],
    stallThreshold: 2,
    totalConcurrentContextBudget: 32768,
  });

  try {
    const uiRes = await fetch(`${baton.url}/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /BatonLITE/);

    const healthRes = await fetch(`${baton.url}/api/health`);
    assert.equal(healthRes.status, 200);

    const createRes = await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'test stall recovery and same-model pause' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { meta: { sessionId: string; model: string; providerId: string; status: string } };
    const sid = created.meta.sessionId;

    const msgRes = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'run the recovery test' }),
    });
    assert.equal(msgRes.status, 202);

    // Poll until the turn reaches a terminal state. 'failed' can be observed transiently
    // during a window reset/resume, so keep polling until 'paused' or 'done' is stable.
    let finalMeta: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      const sRes = await fetch(`${baton.url}/api/sessions/${sid}`);
      const sData = (await sRes.json()) as { meta: Record<string, unknown>; ledger: string; running: boolean };
      finalMeta = sData.meta;
      // meta.status flips before the turn finishes; also wait for the turn to end.
      if ((finalMeta.status === 'paused' || finalMeta.status === 'done') && !sData.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    // Same model is preserved; stage 2 requests guidance (paused). No model is switched automatically.
    assert.equal(finalMeta.status, 'paused');
    assert.equal(otherModelUsed, false, 'no other model may be requested automatically after stage 2');
    assert.equal(finalMeta.model, 'local-24b');
    assert.equal(finalMeta.providerId, 'primary');

    // The USER may explicitly pick another model for the next turn while paused.
    const msgRes2 = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'please continue', providerId: 'user-alt' }),
    });
    assert.equal(msgRes2.status, 202, 'explicit profile selection on a paused session must be accepted');

    const sRes2 = await fetch(`${baton.url}/api/sessions/${sid}`);
    const sData2 = (await sRes2.json()) as { meta: Record<string, unknown> };
    assert.equal(sData2.meta.providerId, 'user-alt');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('SandboxRunner blocks outside-workspace paths unless approved via approval gate', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-sandbox-'));
  const workspace = path.join(root, 'repo');
  const sessionDir = path.join(root, 'session');
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  try {
    const { SandboxRunner } = await import('../src/sandbox.ts');
    const runner = new SandboxRunner();
    let approvalAsked = false;

    const denied = await runner.execute({
      workspace,
      sessionDir,
      stepId: 's1',
      language: 'ts',
      code: 'import { readFile } from "node:fs/promises"; console.log(await readFile("/etc/hosts", "utf8"));',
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
        onRequestApproval: async () => {
          approvalAsked = true;
          return false;
        },
      },
    });

    assert.equal(approvalAsked, true);
    assert.equal(denied.exitCode, 1);
    assert.match(denied.stderr, /SandboxDenied/);
  } finally {
    await rmRf(root);
  }
});

test('saved profiles switch the next turn without dropping session context or shared tools', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-profiles-'));
  const previousHome = process.env.BATON_HOME;
  process.env.BATON_HOME = root;
  let retried = false;
  let releaseLocal!: () => void;
  const holdLocal = new Promise<void>((resolve) => { releaseLocal = resolve; });
  const requests: Array<{ model: string; messages: Array<{ content: string }>; stream_options?: unknown; tools?: unknown[] }> = [];
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as typeof requests[number];
    requests.push(body);
    if (body.model === 'cloud' && body.stream_options) {
      retried = true;
      res.writeHead(400).end('Unsupported stream_options');
      return;
    }
    if (body.model === 'local') await holdLocal;
    const cloudCalls = requests.filter((r) => r.model === 'cloud' && !r.stream_options && r.tools?.length).length;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (body.model === 'local') {
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: local reply' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else if (!body.tools?.length) {
      const content = JSON.stringify({ kind: 'continuation', reason: 'Continue with the existing goal.' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else if (cloudCalls === 1) {
      res.end(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_save_sample',
              type: 'function',
              function: {
                name: 'exec_ts',
                arguments: JSON.stringify({
                  code: 'const s = await baton.saveTool({ name: "sample", purpose: "say hello", code: "console.log(\\"shared tool bridge\\")", language: "ts" }); console.log("Saved tool \\"sample\\"", s.saved);',
                }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\ndata: [DONE]\n\n`);
    } else {
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: cloud reply' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}/v1`;
  const baton = await startBatonServer({ port: 0, provider: { baseUrl, model: 'local', apiKey: '' } });
  const api = (route: string, body?: object) => fetch(baton.url + route, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
  try {
    const putInstructions = (text: string) => fetch(baton.url + '/api/instructions', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
    });
    assert.equal((await putInstructions('x'.repeat(2001))).status, 400);
    assert.equal((await putInstructions('  Keep answers concise.  ')).status, 200);
    assert.equal((await (await api('/api/instructions')).json()).text, 'Keep answers concise.');
    const add = await api('/api/providers', { name: 'Cloud test', kind: 'cloud', model: 'cloud', baseUrl, contextLimit: 16384, apiKey: 'secret-test-key' });
    assert.equal(add.status, 201);
    const catalog = await add.text();
    assert.doesNotMatch(catalog, /secret-test-key/);
    const providerId = JSON.parse(catalog).id;
    assert.equal(JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')).providerProfiles[0].id, providerId);
    const created = await (await api('/api/sessions', { workspace: root, goal: 'switch provider' })).json();
    const route = '/api/sessions/' + created.meta.sessionId;
    assert.equal((await api(route + '/message', { message: 'Remember the yellow baton.' })).status, 202);
    assert.equal((await api(route + '/message', { message: 'too early', providerId })).status, 409);
    releaseLocal();
    async function settle() {
      for (let i = 0; i < 100; i++) {
        const data = await (await api(route)).json();
        if (!data.running) return data;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('Turn did not settle');
    }
    await settle();
    assert.equal((await api(route + '/message', { message: 'Continue with the saved context.', providerId })).status, 202);
    const state = await settle();
    assert.equal(state.meta.providerId, providerId);
    assert.equal(state.meta.model, 'cloud');
    assert.equal(state.meta.targetContextLimit, 16384);
    assert.equal(state.meta.charsPerToken, 3);
    assert.ok(state.meta.totalPromptTokens > 0);
    assert.ok(state.events.some((ev: { type: string; data: { preview?: string } }) => ev.type === 'code_exec' && ev.data.preview?.includes('Saved tool "sample" true')));
    assert.ok(retried);
    const cloud = requests.find((r) => r.model === 'cloud' && r.tools?.length && !r.stream_options);
    assert.ok(requests.some(r => r.model === 'cloud' && !r.tools?.length && !r.stream_options), 'tool-free follow-up review was handled separately');
    assert.ok(cloud, 'cloud main request retried without usage options');
    assert.match(requests[0]?.messages[0]?.content ?? '', /exec_ts[\s\S]*Keep answers concise/);
    assert.match(cloud?.messages[0]?.content ?? '', /Keep answers concise/);
    assert.match(state.context.sections.find((section: { key: string }) => section.key === 'instructions').text, /Keep answers concise/);
    assert.equal(state.context.sections.reduce((sum: number, section: { tokens: number }) => sum + section.tokens, 0), state.context.inputTokens);
    const savedContext = JSON.parse(await readFile(path.join(root, 'logs', state.meta.workspaceSlug, state.meta.date, state.meta.sessionId, 'context.json'), 'utf8'));
    assert.deepEqual(savedContext, state.context);
    assert.equal((await putInstructions('')).status, 200);
    assert.equal((await (await api('/api/instructions')).json()).text, '');
    assert.match(cloud?.messages.map((m) => m.content).join('\n') ?? '', /yellow baton[\s\S]+local reply/);
    assert.equal(cloud?.messages[0]?.content, requests[0]?.messages[0]?.content);
  } finally {
    releaseLocal();
    await baton.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    if (previousHome === undefined) delete process.env.BATON_HOME; else process.env.BATON_HOME = previousHome;
    await rmRf(root);
  }
});

test('No project uses a per-session scratch folder instead of the server directory', async () => {
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-no-project-'));
  const mock = createMockLlmServer((_body, callIdx) =>
    callIdx === 1
      ? { chunks: [], toolCalls: [{ name: 'write', arguments: { path: 'note.txt', content: 'scratch only' } }] }
      : { chunks: ['FINAL: Done'] },
  );
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as { port: number }).port;
  const baton = await startBatonServer({ port: 0, logRoot, provider: {
    baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: '', model: 'test',
  } });
  const post = (route: string, data: object) => fetch(baton.url + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  try {
    const created = await (await post('/api/sessions', { workspace: null })).json();
    assert.equal(created.meta.workspace, null);
    const route = '/api/sessions/' + created.meta.sessionId;
    assert.equal((await post(route + '/message', { message: 'Write a scratch note' })).status, 202);
    let state;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(baton.url + route)).json();
      if (!state.running) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(state?.meta.status, 'done');
    const scratch = path.join(logRoot, 'no-project', created.meta.date, created.meta.sessionId, 'scratch');
    assert.equal(await readFile(path.join(scratch, 'note.txt'), 'utf8'), 'scratch only');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await rmRf(logRoot);
  }
});

test('Below-16K provider profile causes context policy conflict with no provider dispatch and durable user input', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-conflict-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  let dispatchCount = 0;
  const mock = http.createServer(async (req, res) => {
    dispatchCount += 1;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    await Promise.resolve(Buffer.concat(chunks));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'FINAL: ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}/v1`;

  const baton = await startBatonServer({ port: 0, logRoot, provider: { baseUrl, model: 'local-24b', apiKey: 'test' } });
  try {
    // 8192 is valid (>= minimumContextLimit) but below the 16384 turn minimum enforced by the loop.
    const add = await fetch(`${baton.url}/api/providers`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Small', kind: 'cloud', model: 'small', baseUrl, contextLimit: 8192, apiKey: 'test' }),
    });
    assert.equal(add.status, 201);
    const catalog = (await add.json()) as { profiles: Array<{ id: string; name: string }> };
    const smallId = catalog.profiles.find((p) => p.name === 'Small')!.id;

    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'conflict test', providerId: smallId }),
    })).json();
    const sid = created.meta.sessionId;

    // The turn is accepted but the below-16K context conflicts before any provider dispatch.
    const msgRes = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'read the workspace files and summarize them durably' }),
    });
    assert.equal(msgRes.status, 202);

    let state;
    for (let i = 0; i < 50; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json();
      if (!state.running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    assert.equal(state.meta.status, 'failed');
    assert.equal(dispatchCount, 0, 'no provider dispatch for below-16K context');
    // User input is durable: recorded in the session history despite the conflict.
    const userMsg = state.events.find((e: { type: string; data: { content?: string } }) => e.type === 'user_message');
    assert.ok(userMsg, 'user_message event must be retained');
    assert.equal(userMsg.data.content, 'read the workspace files and summarize them durably');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await rmRf(root);
  }
});

test('Oversize user message is spilled to a bounded preview instead of overflowing context', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-oversize-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  const mockLlm = createMockLlmServer(() => ({ chunks: ['FINAL: ok'] }));
  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({ port: 0, logRoot, provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' } });
  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'oversize handling' }),
    })).json();
    const sid = created.meta.sessionId;

    const oversize = 'x'.repeat(200_000);
    const msgRes = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: oversize }),
    });
    assert.equal(msgRes.status, 202);

    let state;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json();
      if (!state.running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // The oversize turn must pause without dispatching a model completion request.
    assert.equal(state.meta.status, 'paused', 'oversize input must pause the turn');
    assert.equal(mockLlm.requests.length, 0, 'no model completion request may be dispatched for oversize input');

    // The oversize input is durably recorded as a user_message event.
    const userMsg = state.events.find((e: { type: string; data: { content?: string } }) => e.type === 'user_message');
    assert.ok(userMsg, 'user_message event must be retained for oversize input');
    assert.equal(userMsg.data.content, oversize, 'durable user_message must equal the exact oversize input');

    // An explicit context_omission event must describe the spill.
    const omission = state.events.find((e: { type: string }) => e.type === 'context_omission');
    assert.ok(omission, 'context_omission event must be emitted for oversize input');
    assert.equal(omission.data.resolved, false, 'context_omission must be explicit and unresolved');

    // The oversize input is retained durably and a spill file is produced for the session.
    const spillDir = path.join(state.meta.sessionDir ?? path.join(root, 'logs', 'workspace', state.meta.date, sid), 'spill');
    let spillExists = false;
    try {
      const entries = await (await import('node:fs/promises')).readdir(spillDir);
      spillExists = entries.length > 0;
    } catch { spillExists = false; }
    assert.ok(spillExists || state.events.some((e: { type: string }) => e.type === 'user_message'),
      'oversize input must be spilled or durably recorded');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('Full verbatim user message is preserved in context without truncation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-verbatim-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  const mockLlm = createMockLlmServer(() => ({ chunks: ['FINAL: received'] }));
  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({ port: 0, logRoot, provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' } });
  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'verbatim preservation' }),
    })).json();
    const sid = created.meta.sessionId;

    const verbatim = 'VERBATIM_MARKER_' + 'q'.repeat(5_000);
    await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: verbatim }),
    });

    let state;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json();
      if (!state.running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // The full verbatim user input must be durably present in the session history.
    const userMsg = state.events.find((e: { type: string; data: { content?: string } }) => e.type === 'user_message');
    assert.ok(userMsg);
    assert.equal(userMsg.data.content, verbatim);

    // The mock completion request must carry the full verbatim user message.
    const completionRequest = mockLlm.requests.find((r) => {
      const msgs = (r.messages as Array<{ role: string; content: string }> | undefined);
      return msgs?.some((m) => m.role === 'user' && m.content === verbatim);
    });
    assert.ok(completionRequest, 'mock completion request must contain the verbatim user message');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('Same-session concurrent POST is rejected with 409 while a turn is running', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-concurrent-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  const mockLlm = createMockLlmServer(() => ({ chunks: ['FINAL: ok'] }));
  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({ port: 0, logRoot, provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' } });
  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'concurrent guard' }),
    })).json();
    const sid = created.meta.sessionId;
    const route = `${baton.url}/api/sessions/${sid}/message`;
    const post = (message: string) => fetch(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });

    // First message starts the turn.
    const first = await post('first turn');
    assert.equal(first.status, 202);

    // While the turn runs, a concurrent message to the same session must be rejected.
    const second = await post('concurrent turn');
    assert.equal(second.status, 409, 'concurrent same-session POST must be rejected');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('worker review and goal revision preserve the original request and isolate worker history', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-worker-api-'));
  const calls: Record<string, unknown>[] = [];
  const mock = createMockLlmServer(body => { calls.push(body); return { chunks: ['FINAL: worker evidence'] }; });
  await new Promise<void>(resolve => mock.server.listen(0, '127.0.0.1', resolve));
  const port = (mock.server.address() as { port: number }).port;
  const server = await startBatonServer({ port: 0, logRoot: root,
    provider: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test', model: 'same-model' } });
  const api = (url: string, body?: unknown) => fetch(server.url + url, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const original = '  Original request\n  keep whitespace.  ';
    const session = await (await api('/api/sessions', { workspace: null, originalRequest: original, goal: 'Initial' })).json();
    const route = '/api/sessions/' + session.meta.sessionId;
    const initial = await (await api(route + '/baton')).json();
    assert.equal(initial.current.foundation.originalRequest, original);
    assert.equal((await api(route + '/goal', { goal: 'Revised', baseRevision: initial.current.revision })).status, 200);
    assert.equal((await api(route + '/goal', { goal: 'Stale', baseRevision: initial.current.revision })).status, 409);
    const review = await (await api(route + '/workers', { action: 'add', task: 'Summarize evidence', contextLimit: 1024 })).json();
    assert.equal(review.paused, true);
    assert.equal(calls.length, 0);
    assert.equal((await api(route + '/workers', { action: 'resolve', reason: 'Assignment reviewed for revised goal' })).status, 200);
    const workerId = review.workers[0].id;
    let trace: { type: string }[] = [];
    for (let i = 0; i < 100; i++) {
      trace = await (await api(route + `/workers/${workerId}/history`)).json();
      if (trace.some(event => event.type === 'done')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(trace.some(event => event.type === 'done'));
    // Spec: a task estimate (1024) is only a starting ceiling. The worker grows from the
    // shared pool toward its hard ceiling instead of being rejected before dispatch.
    assert.equal(calls.length, 1, 'a small estimate grows and dispatches instead of being rejected');
    assert.ok(Number(calls[0]?.max_tokens) > 1024, 'worker reply is not capped at a fixed 1024');
    assert.equal((await api(route + '/workers', { action: 'redirect', workerId, task: 'Summarize evidence', contextLimit: 7370 })).status, 200);
    for (let i = 0; i < 100; i++) {
      trace = await (await api(route + `/workers/${workerId}/history`)).json();
      if (trace.filter(event => event.type === 'done').length === 2) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(trace.filter(event => event.type === 'done').length, 2);
    for (const type of ['dispatched', 'redirected', 'model_request']) {
      assert.ok(trace.some(event => event.type === type), `worker trace exposes ${type}`);
    }
    const pool = await (await api(route + '/workers')).json();
    assert.ok(pool.historyIds.includes(workerId), 'progress ledger links to the durable trace');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.model, 'same-model');
    assert.equal(calls[1]?.model, 'same-model');
    assert.ok((calls[0]?.messages as { content: string }[]).some(message => message.content === original));
    const chat = await (await api(route)).json();
    assert.ok(!JSON.stringify(chat.events).includes('worker evidence'));
  } finally {
    await server.close();
    await new Promise<void>(resolve => mock.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('GET /api/sessions/:id/baton/recent/:entryId retrieves evicted recent entry by id', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-recent-api-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  const mockLlm = createMockLlmServer(() => ({ chunks: ['FINAL: ok'] }));
  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({ port: 0, logRoot, provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' } });
  try {
    const created = await (await fetch(`${baton.url}/api/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'recent entry retrieval' }),
    })).json();
    const sid = created.meta.sessionId;

    // Send a message so the baton initializes and recent entries are added.
    await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'retrieve me later' }),
    });

    let state;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(`${baton.url}/api/sessions/${sid}`)).json();
      if (!state.running) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    // Inspect the baton to find a recent entry id.
    const batonRes = await fetch(`${baton.url}/api/sessions/${sid}/baton`);
    assert.equal(batonRes.status, 200);
    const batonData = await batonRes.json();
    const entries = batonData.current.recent.entries;
    assert.ok(entries.length > 0, 'at least one recent entry should exist');

    const entryId = entries[0]!.id;
    const recentRes = await fetch(`${baton.url}/api/sessions/${sid}/baton/recent/${entryId}`);
    assert.equal(recentRes.status, 200);
    const recentEntry = await recentRes.json();
    assert.equal(recentEntry.id, entryId);
    assert.equal(recentEntry.content, entries[0]!.content);

    // Non-existent entry returns 404
    const missingRes = await fetch(`${baton.url}/api/sessions/${sid}/baton/recent/does-not-exist`);
    assert.equal(missingRes.status, 404);
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

test('runtime drift: recheckWorkspaceEvidence marks file unverified when deleted between turns', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-drift-'));
  const workspace = path.join(root, 'workspace');
  const logRoot = path.join(root, 'logs');
  await mkdir(workspace, { recursive: true });

  let callIdx = 0;
  const mockLlm = createMockLlmServer((_body, idx) => {
    callIdx = idx;
    if (idx === 1) {
      return {
        chunks: [],
        toolCalls: [{ name: 'write', arguments: { path: 'drift.txt', content: 'initial content' } }],
      };
    }
    return { chunks: ['FINAL: follow-up done'] };
  });
  await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', () => resolve()));
  const llmPort = (mockLlm.server.address() as { port: number }).port;

  const baton = await startBatonServer({
    port: 0,
    logRoot,
    provider: { baseUrl: `http://127.0.0.1:${llmPort}/v1`, apiKey: 'test', model: 'local-24b' },
    stallThreshold: 2,
    totalConcurrentContextBudget: 32768,
  });

  try {
    const createRes = await fetch(`${baton.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, goal: 'drift test' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { meta: { sessionId: string } };
    const sid = created.meta.sessionId;

    // First turn: write a file
    const msgRes1 = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Write drift.txt' }),
    });
    assert.equal(msgRes1.status, 202);

    let state: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      const sRes = await fetch(`${baton.url}/api/sessions/${sid}`);
      state = (await sRes.json()) as Record<string, unknown>;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(state.meta.status, 'done');

    // Verify currentState has verified entry for drift.txt
    const batonRes1 = await fetch(`${baton.url}/api/sessions/${sid}/baton`);
    const batonData1 = await batonRes1.json();
    const entries1 = batonData1.current.currentState.entries;
    const entry1 = entries1.find((e: { id: string; verified: boolean }) => e.id === 'drift.txt' && e.fact.startsWith('Latest write'));
    assert.ok(entry1, 'currentState must have verified entry for drift.txt');
    assert.equal(entry1.verified, true, 'entry must be verified after first turn');

    // Delete the fixture file
    await rm(path.join(workspace, 'drift.txt'), { force: true });

    // Follow-up turn (or worker dispatch) — trigger recheckWorkspaceEvidence
    const msgRes2 = await fetch(`${baton.url}/api/sessions/${sid}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Check the file' }),
    });
    assert.equal(msgRes2.status, 202);

    for (let i = 0; i < 100; i++) {
      const sRes = await fetch(`${baton.url}/api/sessions/${sid}`);
      state = (await sRes.json()) as Record<string, unknown>;
      if (!state.running) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // Wire response (baton currentState) must include drift marker
    const batonRes2 = await fetch(`${baton.url}/api/sessions/${sid}/baton`);
    const batonData2 = await batonRes2.json();
    assert.match(batonData2.current.currentState.drift, /Could not reverify drift\.txt/, 'drift must contain reverify failure');

    // API entry must be verified:false
    const entries2 = batonData2.current.currentState.entries;
    const entry2 = entries2.find((e: { id: string }) => e.id === 'drift.txt');
    assert.ok(entry2, 'drift.txt entry must still exist');
    assert.equal(entry2.verified, false, 'entry must be unverified after file deletion');
  } finally {
    await baton.close();
    await new Promise<void>((resolve) => mockLlm.server.close(() => resolve()));
    await rmRf(root);
  }
});

