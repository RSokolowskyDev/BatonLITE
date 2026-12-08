import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spillIfOversized } from '../src/spill.ts';
import { ToolsRegistry } from '../src/tools-registry.ts';

test('ToolsRegistry promotes on 2nd verified use, rejects failures, and prunes LRU/TTL/broken tools', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'baton-tools-'));
  const workspace = path.join(root, 'repo');
  const sessionDir = path.join(root, 'session');

  try {
    const reg = new ToolsRegistry(workspace, sessionDir, {
      maxProjectTools: 2,
      promotionUses: 2,
      ttlDays: 14,
    });
    const baseNow = Date.now();

    // Broken script rejected
    const failed = await reg.recordVerifiedTool({
      name: 'bad_tool',
      purpose: 'broken script',
      code: 'throw new Error("boom");',
      language: 'ts',
      exitCode: 1,
      now: baseNow,
    });
    assert.equal(failed.saved, false);

    // First verified run stays session-scoped
    const first = await reg.recordVerifiedTool({
      name: 'grep_sym',
      purpose: 'find symbol refs',
      code: 'console.log("ok");',
      language: 'ts',
      exitCode: 0,
      now: baseNow - 5000,
    });
    assert.equal(first.saved, true);
    assert.equal(first.scope, 'session');

    // Second verified run promotes to project .baton/tools/
    const second = await reg.recordVerifiedTool({
      name: 'grep_sym',
      purpose: 'find symbol refs',
      code: 'console.log("ok");',
      language: 'ts',
      exitCode: 0,
      now: baseNow - 4000,
    });
    assert.equal(second.saved, true);
    assert.equal(second.scope, 'project');

    // Promote 2 more tools -> maxProjectTools=2 prunes LRU (grep_sym)
    await reg.recordVerifiedTool({ name: 't2', purpose: 'tool 2', code: 'console.log(2);', language: 'ts', exitCode: 0, pinned: false, now: baseNow - 3000 });
    await reg.recordVerifiedTool({ name: 't2', purpose: 'tool 2', code: 'console.log(2);', language: 'ts', exitCode: 0, pinned: false, now: baseNow - 2000 });
    await reg.recordVerifiedTool({ name: 't3', purpose: 'tool 3', code: 'console.log(3);', language: 'ts', exitCode: 0, pinned: false, now: baseNow - 1000 });
    await reg.recordVerifiedTool({ name: 't3', purpose: 'tool 3', code: 'console.log(3);', language: 'ts', exitCode: 0, pinned: false, now: baseNow });

    const list = await reg.listTools(undefined, baseNow);
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((t) => t.name).sort(), ['t2', 't3']);

    // TTL expiration (15 days later prunes tools unused for > 14 days)
    const prunedByTtl = await reg.pruneProjectTools(baseNow + 15 * 86_400_000);
    assert.equal(prunedByTtl, 2);

    // Re-add and verify failure prunes broken project tool
    await reg.recordVerifiedTool({ name: 't4', purpose: 'tool 4', code: 'console.log(4);', language: 'ts', exitCode: 0, now: baseNow });
    await reg.recordVerifiedTool({ name: 't4', purpose: 'tool 4', code: 'console.log(4);', language: 'ts', exitCode: 0, now: baseNow + 10 });
    const indexText = await reg.formatPromptIndex(1);
    assert.match(indexText, /^TOOLS:\nt4\|tool 4\|/);

    await reg.recordToolRunByPath('.baton/tools/t4.ts', 1, baseNow + 20);
    const afterFail = await reg.listTools(undefined, baseNow + 20);
    assert.equal(afterFail.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('spillIfOversized writes once to spill/ and returns bounded preview', async () => {
  const sessionDir = await mkdtemp(path.join(os.tmpdir(), 'baton-spill-'));
  try {
    const big = Array.from({ length: 200 }, (_, i) => `line-${i + 1}: ${'z'.repeat(40)}`).join('\n');
    const res = await spillIfOversized({
      sessionDir,
      stepId: 's5',
      text: big,
      maxInlineChars: 400,
    });
    assert.ok(res.spill);
    if (!res.spill) throw new Error('expected spill');
    assert.ok(res.inlineText.length < big.length);
    assert.match(res.inlineText, /spilled 200 lines/);
    const disk = await readFile(res.spill.spillPath, 'utf8');
    assert.equal(disk, big);
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test('spill preview never puts the entire tool result back into context for an invalid or tiny cap', async () => {
  const sessionDir = await mkdtemp(path.join(os.tmpdir(), 'baton-spill-cap-'));
  try {
    const text = 'Evidence line\n'.repeat(10_000);
    for (const [i, cap] of [NaN, 0, 1].entries()) {
      const result = await spillIfOversized({ sessionDir, stepId: `cap_${i}`, text, maxInlineChars: cap });
      assert.ok(result.spill);
      assert.ok(result.inlineText.length < 3000);
      assert.equal(await readFile(result.spill.spillPath, 'utf8'), text);
    }
  } finally { await rm(sessionDir, { recursive: true, force: true }); }
});
