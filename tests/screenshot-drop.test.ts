import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startBatonServer } from '../src/server.ts';
import { BatonState } from '../src/baton-state.ts';
import { readdir } from 'node:fs/promises';
import { parseChatImages } from '../src/chat-images.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jEioAAAAASUVORK5CYII=';

test('screenshot intake rejects unsupported or forged image data', () => {
  assert.throws(() => parseChatImages([{ mimeType: 'image/svg+xml', data: png }]));
  assert.throws(() => parseChatImages([{ mimeType: 'image/png', data: 'YWJj' }]));
  assert.throws(() => parseChatImages(new Array(4).fill({ mimeType: 'image/png', data: png })));
});

test('whole-page screenshot drop stays in chat, reaches the model, and replays', { skip: !process.env.BATON_CHROME }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-screenshot-'));
  let wire: any;
  const mock = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    wire = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Screenshot received.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const app = await startBatonServer({ port: 0, logRoot: root, provider: { baseUrl: `http://127.0.0.1:${(mock.address() as { port: number }).port}/v1`, model: 'vision-test', apiKey: '' } });
  try {
    const browser = await chromium.launch({ executablePath: process.env.BATON_CHROME });
    try {
      const page = await browser.newPage();
      await page.goto(app.url);
      const makeData = () => page.evaluateHandle(encoded => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], 'Screenshot.png', { type: 'image/png' }));
        return transfer;
      }, png);
      let data = await makeData();
      const transcript = page.locator('#stream-log');
      await transcript.dispatchEvent('dragenter', { dataTransfer: data });
      await page.locator('#image-drop-overlay').waitFor();
      await transcript.dispatchEvent('drop', { dataTransfer: data });
      await page.locator('#draft-images img').waitFor();
      assert.ok(page.url().startsWith(app.url));
      assert.equal(wire, undefined, 'draft does not send anything');
      await page.getByRole('button', { name: 'Remove screenshot 1' }).click();
      await page.locator('#draft-images').waitFor({ state: 'hidden' });
      await transcript.dispatchEvent('drop', { dataTransfer: data });
      await page.locator('#draft-images img').waitFor();
      // Start with an existing chat and force a stale in-memory checkpoint before send.
      const response = await page.request.post(app.url + '/api/sessions', { data: { workspace: null, originalRequest: 'Existing chat' } });
      assert.equal(response.status(), 201);
      const { meta } = await response.json();
      const entries = await readdir(root, { recursive: true });
      const relative = entries.find(file => file.endsWith(meta.sessionId));
      assert.ok(relative);
      const disk = (await BatonState.load(path.join(root, relative)))!;
      disk.recordHistoryRef({ label: 'Other writer', kind: 'event', pointer: 'events.jsonl#1' });
      await disk.save();
      // Use the existing session instead of falling back to a brand-new one.
      await page.goto(app.url + '/#' + meta.sessionId);
      await page.reload();
      await page.waitForFunction(() => document.getElementById('active-goal')?.textContent === 'Fulfill the original user request.', undefined, { timeout: 5000 });
      data = await makeData();
      await transcript.dispatchEvent('drop', { dataTransfer: data });
      await page.locator('#draft-images img').waitFor();
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.getByText('checkpoint changed while saving', { exact: false }).waitFor();
      assert.equal(wire, undefined);
      await page.locator('#stop').waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await page.getByText('Screenshot received.', { exact: false }).first().waitFor({ timeout: 5000 });
      assert.ok(wire.messages.some(m => Array.isArray(m.content) && m.content.some(part => part.image_url?.url === 'data:image/png;base64,' + png)));
      const list = await (await fetch(app.url + '/api/sessions')).json() as { sessionId: string }[];
      await page.goto(app.url + '/#' + list[0]!.sessionId);
      await page.reload();
      await page.locator('.msg.user img').last().waitFor();
    } finally { await browser.close(); }
  } finally { await app.close(); await new Promise<void>(resolve => { mock.closeAllConnections(); mock.close(() => resolve()); }); await rm(root, { recursive: true, force: true }); }
});
