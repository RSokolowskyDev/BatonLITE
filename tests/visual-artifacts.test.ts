import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { artifactDocument, resolveArtifact } from '../src/visual-artifacts.ts';
import { startBatonServer } from '../src/server.ts';
import { ConversationLogger } from '../src/logger.ts';
import { chromium } from 'playwright-core';

const markup = `<h2>Example chart</h2><svg viewBox="0 0 100 20"><text>SVG label</text></svg>
<script>parent.document.body.dataset.breach = 'yes'</script>
<img src="file:///tmp/secret" onerror="alert(1)"><img src="https://example.invalid/image">
<div style="background-image:url('https://example.invalid/css');height:420px"></div>
<iframe src="/api/config"></iframe><meta http-equiv="refresh" content="0;url=/api/config">
<a href="javascript:alert(1)">Unsafe link</a><a href="https://example.invalid/approved">External link</a>
<button data-baton-message="Selected point">Select point</button>`;

test('HTML/SVG is sanitized under a default-deny CSP', () => {
  const doc = artifactDocument(markup);
  assert.match(doc.csp, /sandbox allow-scripts; default-src 'none'/);
  assert.match(doc.csp, /form-action 'none'/);
  assert.ok(doc.html.includes('<svg viewBox="0 0 100 20">'));
  assert.ok(doc.html.includes('data-baton-link="https://example.invalid/approved"'));
  assert.ok(doc.html.includes('data-baton-message="Selected point"'));
  assert.doesNotMatch(doc.html, /<iframe|http-equiv|onerror|file:|javascript:|dataset.breach|href=/i);
  assert.equal((doc.html.match(/<script /g) ?? []).length, 1);
});

test('resolveArtifact rejects malformed, mixed, and oversize inputs', async () => {
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-artifact-neg-'));
  try {
    const logger = new ConversationLogger(logRoot);
    const { dir } = await logger.createSession({ sessionId: 'sess_neg', workspace: null, goal: 'Negative tests', model: 'mock', targetContextLimit: 16384, charsPerToken: 3 });

    // Non-UUID artifact id is rejected before any filesystem access.
    await assert.rejects(resolveArtifact(dir, { artifactId: 'not-a-uuid' }), /Artifact not found/);

    // Providing artifactId together with markup is a protocol violation.
    const ref = await resolveArtifact(dir, { markup: '<p>benign</p>', title: 'Benign' });
    await assert.rejects(resolveArtifact(dir, { artifactId: ref.id, markup: '<p>extra</p>' }), /Provide either artifactId alone/);

    // Strict-schema providers send blank placeholders for omitted fields (seen live: "" and " ").
    for (const blank of ['', ' ', null]) {
      const made = await resolveArtifact(dir, { markup: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', title: 'Logo', artifactId: blank });
      assert.equal(made.title, 'Logo');
      assert.deepEqual(await resolveArtifact(dir, { artifactId: made.id, markup: '', title: ' ' }), made);
    }
    await assert.rejects(resolveArtifact(dir, { markup: '', artifactId: '' }), /non-empty/);

    // Oversize markup is rejected by size, not stored.
    await assert.rejects(resolveArtifact(dir, { markup: 'x'.repeat(300_000) }), /256 KiB/);

    // artifactId alone with no such stored artifact is not found.
    await assert.rejects(resolveArtifact(dir, { artifactId: '00000000-0000-0000-0000-000000000000' }), /Artifact not found/);
  } finally {
    await rm(logRoot, { recursive: true, force: true });
  }
});

test('stored artifacts resolve without exec_ts, remain session-scoped, and render on replay', { timeout: 25_000 }, async t => {
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-artifact-'));
  t.after(() => rm(logRoot, { recursive: true, force: true }));
  const logger = new ConversationLogger(logRoot);
  const sessionId = 'sess_artifact_test';
  const { dir } = await logger.createSession({ sessionId, workspace: null, goal: 'Artifact test', model: 'mock', targetContextLimit: 16384, charsPerToken: 3 });
  const ref = await resolveArtifact(dir, { markup, title: 'Example visual' });
  assert.deepEqual(await resolveArtifact(dir, { artifactId: ref.id }), ref);
  await assert.rejects(resolveArtifact(logRoot, { artifactId: ref.id }), /not found/);
  await assert.rejects(resolveArtifact(dir, { artifactId: '../meta.json' }), /not found/);
  await assert.rejects(resolveArtifact(dir, { markup: '💫'.repeat(70_000) }), /256 KiB/);
  await logger.appendEvent(dir, { type: 'code_exec', seq: 1, ts: new Date().toISOString(), data: { artifact: ref } });
  const server = await startBatonServer({ port: 0, logRoot });
  t.after(() => server.close());
  const response = await fetch(server.url + '/api/sessions/' + sessionId + '/artifacts/' + ref.id);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.match(await response.text(), /Example chart/);
  assert.equal((await fetch(server.url + '/api/sessions/sess_other_session/artifacts/' + ref.id)).status, 404);

  await t.test('browser controls, isolation, bridge, and approval', { skip: !process.env.BATON_CHROME }, async () => {
    const browser = await chromium.launch({ executablePath: process.env.BATON_CHROME });
    try {
      const page = await browser.newPage();
      const external: string[] = [];
      await page.context().route('https://example.invalid/**', route => {
        external.push(route.request().url());
        return route.fulfill({ body: 'Approved destination' });
      });
      await page.goto(server.url);
      await page.getByRole('button', { name: 'Artifact test' }).click({ timeout: 5000 });
      const card = page.locator('.visual-artifact');
      const frame = card.frameLocator('iframe');
      await frame.getByRole('heading', { name: 'Example chart' }).waitFor({ timeout: 5000 });
      assert.ok(await frame.locator('body').evaluate(el => el.scrollHeight > innerHeight));
      assert.equal(await frame.locator('body').evaluate(() => {
        try { void window.parent.document; return 'accessible'; } catch { return window.origin; }
      }), 'null');
      assert.equal(await frame.locator('body').evaluate(() => {
        try { return document.cookie; } catch { return 'denied'; }
      }), 'denied');
      assert.deepEqual(external, []);
      // The sandboxed iframe lives in its own process; a click issued the instant it
      // finishes loading is occasionally dropped before reaching it. Retry the real
      // click (the host rate-limits messages, so spacing retries > 300 ms).
      const feedback = card.getByText('Artifact interaction: Selected point');
      for (let attempt = 0; attempt < 5 && !(await feedback.isVisible()); attempt++) {
        await frame.getByRole('button', { name: 'Select point' }).click();
        await feedback.waitFor({ timeout: 1500 }).catch(() => undefined);
      }
      await feedback.waitFor({ timeout: 5000 });
      const before = (await card.locator('iframe').boundingBox())!.height;
      await card.getByRole('button', { name: 'Expand' }).click();
      assert.ok((await card.locator('iframe').boundingBox())!.height > before);
      await card.getByRole('button', { name: 'Minimize' }).click();
      assert.equal(await card.locator('iframe').isVisible(), false);
      await card.getByRole('button', { name: 'Show', exact: true }).click();
      await card.getByRole('button', { name: 'Close' }).click();
      assert.equal(await card.locator('iframe').count(), 0);
      await card.getByRole('button', { name: 'Restore artifact' }).click();
      let asked = false;
      page.once('dialog', async dialog => { asked = dialog.message().includes('https://example.invalid/approved'); await dialog.dismiss(); });
      await frame.getByRole('link', { name: 'External link' }).click();
      assert.equal(asked, true);
      assert.deepEqual(external, []);
      const popup = page.context().waitForEvent('page', { timeout: 5000 });
      page.once('dialog', dialog => dialog.accept());
      await frame.getByRole('link', { name: 'External link' }).click({ delay: 350 });
      const destination = await popup;
      await destination.waitForURL('https://example.invalid/approved', { timeout: 5000 });
      assert.deepEqual(external, ['https://example.invalid/approved']);

    } finally {
      await browser.close();
    }
  });
});

test('artifact rejects hostile bridge events and denied external links', { timeout: 30_000 }, async () => {
  const logRoot = await mkdtemp(path.join(os.tmpdir(), 'baton-artifact-neg-browser-'));
  try {
    const logger = new ConversationLogger(logRoot);
    const sessionId = 'sess_neg_browser';
    const { dir } = await logger.createSession({ sessionId, workspace: null, goal: 'Negative browser tests', model: 'mock', targetContextLimit: 16384, charsPerToken: 3 });
    const ref = await resolveArtifact(dir, { markup: '<button data-baton-message="OK">OK</button><a href="https://example.invalid/approved">External link</a>', title: 'Negative' });
    await logger.appendEvent(dir, { type: 'code_exec', seq: 1, ts: new Date().toISOString(), data: { artifact: ref } });
    const server = await startBatonServer({ port: 0, logRoot });
    try {
      const browser = await chromium.launch({ executablePath: process.env.BATON_CHROME });
      try {
        const page = await browser.newPage();
        const external: string[] = [];
        await page.context().route('https://example.invalid/**', route => {
          external.push(route.request().url());
          return route.fulfill({ body: 'Approved destination' });
        });
        await page.goto(server.url);
        await page.getByRole('button', { name: 'Negative' }).click({ timeout: 5000 });
        const card = page.locator('.visual-artifact');
        const frame = card.frameLocator('iframe');
        await frame.getByRole('button', { name: 'OK' }).waitFor({ timeout: 5000 });

        // Hostile bridge event: synthetic postMessage from main page (http origin, not 'null')
        // must not be treated as an artifact bridge message.
        await page.evaluate(() => {
          window.postMessage({ type: 'baton-artifact-message', value: 'hostile synthetic' }, '*');
          window.postMessage({ type: 'baton-artifact-link', value: 'https://example.invalid/approved' }, '*');
        });
        await page.waitForTimeout(400);
        assert.equal(await card.locator('.artifact-feedback').textContent(), '');
        assert.deepEqual(external, []);

        // Denying the external link confirm must not navigate.
        page.once('dialog', dialog => {
          assert.ok(dialog.message().includes('https://example.invalid/approved'));
          void dialog.dismiss();
        });
        await frame.getByRole('link', { name: 'External link' }).click();
        await page.waitForTimeout(300);
        assert.equal(page.url().split('#')[0], server.url + '/', 'denied link must not navigate the host page');
        assert.deepEqual(external, []);
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  } finally {
    await rm(logRoot, { recursive: true, force: true });
  }
});
