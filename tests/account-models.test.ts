import assert from 'node:assert/strict';
import test from 'node:test';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { codexModels, codexThinking } from '../src/account-models.ts';

test('Codex model discovery uses each connection credential and keeps discovered reasoning metadata', async t => {
  const provider = openaiCodexProvider();
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (new URL(url).hostname === 'registry.npmjs.org') {
      assert.equal(new Headers(options.headers).has('authorization'), false);
      return Response.json({ version: '0.174.0' });
    }
    assert.equal(new URL(url).hostname, 'chatgpt.com');
    assert.equal(new URL(url).searchParams.get('client_version'), '0.174.0');
    const headers = new Headers(options.headers);
    const id = headers.get('chatgpt-account-id');
    assert.equal(headers.get('authorization'), `Bearer access-${id}`);
    calls.push(id!);
    return Response.json({ models: [{ slug: `model-${id}`, display_name: `Model ${id}`, context_window: 32000,
      supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }], default_reasoning_level: 'high' }] });
  });
  const credential = (accountId: string) => ({ type: 'oauth' as const, access: `access-${accountId}`, refresh: 'unused', expires: Date.now() + 60000, accountId });
  const [school, work] = await Promise.all(['school', 'work'].map(id => codexModels(provider, credential(id))));
  assert.deepEqual(school!.map(model => model.id), ['model-school']);
  assert.deepEqual(work!.map(model => model.id), ['model-work']);
  assert.deepEqual(codexThinking(school![0]!), { reasoningEfforts: ['medium', 'high'], reasoningEffort: 'high' });
  assert.equal(school![0]!.contextWindow, 32000);
  await codexModels(provider, credential('school'));
  assert.deepEqual(calls.sort(), ['school', 'work']);
  await codexModels(provider, credential('school'), true);
  assert.deepEqual(calls.sort(), ['school', 'school', 'work']);
});

test('failed live discovery falls back to the provider catalog', async t => {
  const provider = openaiCodexProvider();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  const models = await codexModels(provider, { type: 'oauth', access: 'expired-access', refresh: 'unused', expires: 0, accountId: 'expired' });
  assert.deepEqual(models.map(model => model.id), provider.getModels().map(model => model.id));
});
