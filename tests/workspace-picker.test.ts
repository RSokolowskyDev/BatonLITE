import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startBatonServer } from '../src/server.ts';

test('Browse picks a folder directly; cancelling preserves the current workspace', { skip: !process.env.BATON_CHROME }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-picker-'));
  const app = await startBatonServer({ port: 0, logRoot: root });
  try {
    const browser = await chromium.launch({ executablePath: process.env.BATON_CHROME });
    try {
      const page = await browser.newPage();
      const chosen = path.join(root, 'Project with spaces');
      let result: string | null = chosen;
      await page.route('**/api/workspace/choose', route => route.fulfill({ json: { path: result } }));
      await page.goto(app.url);
      await page.locator('#workspace-button').click();
      await page.getByRole('button', { name: 'Browse…' }).click();
      await page.locator('#workspace-dialog').waitFor({ state: 'hidden' });
      assert.match(await page.locator('#workspace-button').innerText(), /Project with spaces/);
      result = null;
      await page.locator('#workspace-button').click();
      await page.getByRole('button', { name: 'Browse…' }).click();
      await page.locator('#workspace-picker-status').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#workspace-dialog').isVisible(), true);
      assert.match(await page.locator('#workspace-button').innerText(), /Project with spaces/);
      await page.route('**/api/workspace/validate', route => route.fulfill({ json: { path: chosen } }));
      assert.equal(await page.locator('#workspace-dialog input').count(), 0);
      await page.locator('#workspace-folders').getByRole('button', { name: /Project with spaces/ }).click();
      await page.locator('#workspace-dialog').waitFor({ state: 'hidden' });
    } finally { await browser.close(); }
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});


test('workspace drop validates directory paths and explains hidden Finder paths', { skip: !process.env.BATON_CHROME }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-drop-'));
  const folder = await mkdtemp(path.join(root, 'Project with spaces '));
  const app = await startBatonServer({ port: 0, logRoot: root });
  try {
    const browser = await chromium.launch({ executablePath: process.env.BATON_CHROME });
    try {
      const page = await browser.newPage();
      await page.goto(app.url);
      await page.locator('#workspace-button').click();
      const drop = async (value: string | null) => {
        const transfer = await page.evaluateHandle(pathname => {
          const data = new DataTransfer();
          if (pathname) data.setData('text/uri-list', 'file://' + pathname.split('/').map(encodeURIComponent).join('/'));
          else data.items.add(new File([], 'Folder'));
          return data;
        }, value);
        const zone = page.locator('#workspace-drop-zone');
        await zone.dispatchEvent('dragenter', { dataTransfer: transfer });
        assert.match((await zone.getAttribute('class')) ?? '', /drag-active/);
        await zone.dispatchEvent('drop', { dataTransfer: transfer });
        await transfer.dispose();
      };
      await drop(null);
      await page.getByText('The browser did not share the folder path.', { exact: false }).waitFor();
      await drop(path.join(root, 'missing'));
      await page.getByText('That path is not an accessible folder.').waitFor();
      await drop(folder);
      await page.locator('#workspace-dialog').waitFor({ state: 'hidden' });
      assert.match(await page.locator('#workspace-button').innerText(), /Project with spaces/);
    } finally { await browser.close(); }
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
