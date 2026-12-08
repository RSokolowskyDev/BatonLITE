import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

async function connectTab(url: string) {
  const req = http.get(`${url}/api/events`);
  const [res] = await once(req, 'response') as [http.IncomingMessage];
  assert.equal(res.statusCode, 200);
  res.resume();
  return () => req.destroy();
}

test('the last BatonLITE tab starts a reload grace period, then exits even with a pending model warmup', { timeout: 10_000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'baton-tab-test-'));
  let warmStarted!: () => void;
  const warming = new Promise<void>(resolve => { warmStarted = resolve; });
  const backend = http.createServer(() => warmStarted());
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const port = (backend.address() as { port: number }).port;
  const child = spawn(process.execPath, ['src/server.ts'], {
    env: { ...process.env, BATON_HOME: home, BATON_PORT: '0', BATON_EXIT_WHEN_IDLE: '1',
      BATON_MANAGE_LOCAL_RUNTIMES: '0', BATON_IDLE_GRACE_MS: '500',
      BATON_BASE_URL: `http://127.0.0.1:${port}/v1` },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  try {
    let url = '';
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      url += chunk.toString();
      const match = url.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { url = match[1]!; break; }
    }
    const closeFirst = await connectTab(url);
    const closeSecond = await connectTab(url);
    closeFirst();
    await delay(700);
    assert.equal(child.exitCode, null, 'one connected tab keeps the server alive');
    closeSecond();
    const closeReloaded = await connectTab(url);
    await delay(700);
    assert.equal(child.exitCode, null, 'reconnecting during the grace period cancels shutdown');

    const warm = fetch(`${url}/api/providers/primary/warm`, { method: 'POST' }).catch(() => undefined);
    await warming;
    closeReloaded();
    assert.deepEqual(await exited, [0, null], 'a pending warmup does not prevent clean exit');
    await warm;
  } finally {
    child.kill('SIGKILL');
    await exited;
    backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
