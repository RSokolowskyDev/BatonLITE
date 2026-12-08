import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { probeLocalModel } from '../src/local-runtimes.ts';
import { startBatonServer } from '../src/server.ts';

async function fixture(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { baseUrl: 'http://127.0.0.1:' + port + '/v1', close: () => new Promise<void>(resolve => {
    server.close(() => resolve()); server.closeAllConnections();
  }) };
}

test('startup and catalog reads leave oMLX alone until a specific model is warmed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'baton-omlx-discovery-'));
  const previousDir = process.env.BATON_OMLX_MODEL_DIR;
  const previousUrl = process.env.BATON_OMLX_URL;
  const events: string[] = [];
  const backend = await fixture((_req, res) => {
    events.push('contacted oMLX');
    res.end(JSON.stringify({ data: [{ id: 'unexpected-model' }] }));
  });
  process.env.BATON_OMLX_MODEL_DIR = dir;
  process.env.BATON_OMLX_URL = backend.baseUrl;
  let app: Awaited<ReturnType<typeof startBatonServer>> | undefined;
  try {
    app = await startBatonServer({ port: 0 }, {
      hasOutgoingLocalRuntimes: () => false,
      ensureRuntimeFor: async () => { events.push('start'); return true; },
      releaseOutgoingLocalRuntimes: async () => {},
      probeLocalModel: async provider => { events.push(`load:${provider.model}`); return { ready: true, modelLoaded: true }; },
    });
    const url = app.url;
    const catalog = async () => (await (await fetch(`${url}/api/config`)).json()).profiles;
    assert.equal((await catalog()).some(p => p.id.startsWith('omlx-')), false, 'an empty model directory does not trigger a runtime probe');
    await mkdir(path.join(dir, 'test-model'));
    await writeFile(path.join(dir, 'test-model', 'config.json'), '{}');
    assert.ok((await catalog()).some(p => p.id === 'omlx-test-model'));
    assert.deepEqual(events, []);
    const warm = await fetch(`${url}/api/providers/omlx-test-model/warm`, { method: 'POST' });
    assert.deepEqual(await warm.json(), { ready: true, modelLoaded: true });
    assert.deepEqual(events, ['start', 'load:test-model']);
  } finally {
    if (previousDir === undefined) delete process.env.BATON_OMLX_MODEL_DIR; else process.env.BATON_OMLX_MODEL_DIR = previousDir;
    if (previousUrl === undefined) delete process.env.BATON_OMLX_URL; else process.env.BATON_OMLX_URL = previousUrl;
    await app?.close();
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('warm waits for actual inference and shares simultaneous requests for the same model', async () => {
  let calls = 0;
  let request: any;
  const backend = await fixture(async (req, res) => {
    calls++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    request = { url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) };
    await new Promise(resolve => setTimeout(resolve, 75));
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  const app = await startBatonServer({ port: 0, provider: { baseUrl: backend.baseUrl, apiKey: 'local-test', model: 'gemma-test' } });
  try {
    const warm = () => fetch(app.url + '/api/providers/primary/warm', { method: 'POST' });
    const responses = await Promise.all([warm(), warm()]);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ready: true, modelLoaded: true });
    }
    assert.equal(calls, 1);
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.auth, 'Bearer local-test');
    assert.equal(request.body.model, 'gemma-test');
    assert.equal(request.body.max_tokens, 1);
  } finally { await app.close(); await backend.close(); }
});

test('warm reports insufficient model memory, permits retry, and bounds a slow response', async () => {
  let calls = 0;
  const backend = await fixture((_req, res) => {
    if (++calls === 1) { res.writeHead(507); res.end(JSON.stringify({ detail: 'Model exceeds memory limit' })); }
    if (calls === 2) res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  const profile = { id: 'retry', name: 'Retry', kind: 'local' as const, baseUrl: backend.baseUrl, apiKey: '', model: 'large-test' };
  const app = await startBatonServer({ port: 0, provider: profile });
  try {
    const warm = () => fetch(app.url + '/api/providers/primary/warm', { method: 'POST' });
    const first = await warm();
    assert.equal(first.status, 503);
    assert.match((await first.json()).error, /Model exceeds memory limit.*smaller model/);
    const retry = await warm();
    assert.deepEqual(await retry.json(), { ready: true, modelLoaded: true });
    const timeout = await probeLocalModel(profile, 50);
    assert.equal(timeout.ready, false);
    assert.ok('error' in timeout);
    assert.match(timeout.error, /Timed out.*still be loading/);
  } finally { await app.close(); await backend.close(); }
});


test('switching releases outgoing runtimes before warming and also releases on cloud selection', async () => {
  const events: string[] = [];
  const app = await startBatonServer({ port: 0, provider: { baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'local-test' }, providerProfiles: [
    { id: 'lm', name: 'LM Studio', kind: 'local', baseUrl: 'http://127.0.0.1:1234/v1', apiKey: '', model: 'lm-test' },
    { id: 'cloud', name: 'Cloud', kind: 'cloud', baseUrl: 'https://example.com/v1', apiKey: '', model: 'cloud-test' },
  ] }, {
    hasOutgoingLocalRuntimes: () => true,
    releaseOutgoingLocalRuntimes: async url => { events.push('release:' + new URL(url).hostname + ':' + new URL(url).port); },
    ensureRuntimeFor: async url => { events.push('start:' + new URL(url).port); return true; },
    probeLocalModel: async provider => { events.push('warm:' + provider.model); return { ready: true, modelLoaded: true }; },
  });
  try {
    const warm = (id: string) => fetch(app.url + '/api/providers/' + id + '/warm', { method: 'POST' });
    assert.deepEqual(await (await warm('lm')).json(), { ready: true, modelLoaded: true });
    assert.deepEqual(await (await warm('cloud')).json(), { ready: true, modelLoaded: false });
    assert.deepEqual(events, ['release:127.0.0.1:1234', 'start:1234', 'warm:lm-test', 'release:example.com:']);
  } finally { await app.close(); }
});


test('switching waits for an active response before releasing the old runtime', async () => {
  let signalStarted!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let released = false;
  const backend = await fixture(async (_req, res) => {
    signalStarted();
    await gate;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'FINAL: finished' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const app = await startBatonServer({ port: 0, provider: { baseUrl: backend.baseUrl, apiKey: '', model: 'local-test' }, providerProfiles: [
    { id: 'cloud', name: 'Cloud', kind: 'cloud', baseUrl: 'https://example.com/v1', apiKey: '', model: 'cloud-test' },
  ] }, {
    hasOutgoingLocalRuntimes: () => !released,
    releaseOutgoingLocalRuntimes: async () => { released = true; },
    ensureRuntimeFor: async () => true,
    probeLocalModel,
  });
  const post = (route: string, body?: object) => fetch(app.url + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    const session = await (await post('/api/sessions', { workspace: null })).json();
    assert.equal((await post('/api/sessions/' + session.meta.sessionId + '/message', { message: 'Say finished.' })).status, 202);
    await started;
    const switching = post('/api/providers/cloud/warm');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(released, false);
    finish();
    assert.equal((await switching).status, 200);
    assert.equal(released, true);
  } finally { finish(); await app.close(); await backend.close(); }
});

test('private oMLX reuses the selected model and confirms an outgoing model unloaded', async () => {
  const events: string[] = [];
  let selected = 'one';
  const backend = await fixture((req, res) => {
    events.push(`${req.method} ${req.url}`);
    if (req.url === '/v1/models/status') return res.end(JSON.stringify({ models: ['one', 'two'].map(id => ({ id, loaded: id === selected })) }));
    if (req.url === '/v1/models/one/unload' && req.method === 'POST') { selected = ''; return res.end('{}'); }
    res.writeHead(404).end();
  });
  try {
    const { enforceSingleOmlxModel } = await import('../src/local-runtimes.ts');
    const profile = { kind: 'local' as const, id: 'test', name: 'Test', baseUrl: backend.baseUrl, apiKey: '', model: 'one' };
    assert.equal(await enforceSingleOmlxModel(profile), true);
    assert.deepEqual(events, ['GET /v1/models/status']);
    assert.equal(await enforceSingleOmlxModel({ ...profile, model: 'two' }), false);
    assert.deepEqual(events.slice(1), ['GET /v1/models/status', 'POST /v1/models/one/unload', 'GET /v1/models/status']);
  } finally { await backend.close(); }
});

test('private oMLX refuses the handoff if the previous model stays loaded', async () => {
  const backend = await fixture((req, res) => {
    if (req.url === '/v1/models/status') return res.end(JSON.stringify({ models: [{ id: 'one', loaded: true }] }));
    if (req.url === '/v1/models/one/unload') return res.end('{}');
    res.writeHead(404).end();
  });
  try {
    const { enforceSingleOmlxModel } = await import('../src/local-runtimes.ts');
    await assert.rejects(enforceSingleOmlxModel({ kind: 'local', id: 'test', name: 'Test', baseUrl: backend.baseUrl, apiKey: '', model: 'two' }), /has not unloaded/);
  } finally { await backend.close(); }
});

test('private oMLX inherits model memory tuning, not unrelated settings', async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { seedPrivateOmlxModelSettings } = await import('../src/local-runtimes.ts');
  const dir = await mkdtemp(join(tmpdir(), 'baton-omlx-settings-'));
  try {
    const source = join(dir, 'global.json');
    const dest = join(dir, 'private.json');
    const tuning = { qwen4_ple_ssd_offload: true, moe_expert_offload_enabled: true, moe_expert_offload_resident_fraction: 0.7, max_context_window: 32768 };
    await writeFile(source, JSON.stringify({ version: 3, models: { qwen: { ...tuning, is_pinned: true, is_default: true, trust_remote_code: true }, other: { moe_expert_offload_resident_fraction: -1, max_context_window: '32k' } } }));
    assert.equal(seedPrivateOmlxModelSettings(source, dest), true);
    assert.deepEqual(JSON.parse(await readFile(dest, 'utf8')), { version: 3, models: { qwen: tuning } });
    assert.equal(seedPrivateOmlxModelSettings(join(dir, 'missing'), dest), false);
    assert.equal(seedPrivateOmlxModelSettings(source, dest), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('private oMLX replaces the live estimate with a fixed RAM-based guard', async () => {

  const { privateOmlxMemoryArgs } = await import('../src/local-runtimes.ts');

  assert.deepEqual(privateOmlxMemoryArgs(24 * 2 ** 30), ['--memory-guard-gb', '21']);

  assert.deepEqual(privateOmlxMemoryArgs(16 * 2 ** 30), ['--memory-guard-gb', '13']);

});
