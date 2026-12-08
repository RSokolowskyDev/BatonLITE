import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fauxProvider, fauxAssistantMessage, type OAuthCredential, type Provider } from '@earendil-works/pi-ai';
import { AccountConnections } from '../src/accounts.ts';
import { LlmClient } from '../src/llm-client.ts';
import { providerCatalog } from '../src/providers.ts';
import { defaultConfig } from '../src/config.ts';

test('Provider allowlist gates account routes; sign-in persists and streams via the shared client', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'baton-accounts-'));
  const faux = fauxProvider({ provider: 'openai-codex', models: [{ id: 'chat-model', contextWindow: 8192 }] });
  const fake: Provider = { ...faux.provider, auth: { oauth: {
    name: 'Test sign-in',
    async login(interaction) {
      interaction.notify({ type: 'auth_url', url: 'https://example.com/login' });
      const code = await interaction.prompt({ type: 'manual_code', message: 'Paste code' });
      assert.equal(code, 'test-code');
      return { type: 'oauth', access: 'fake-access', refresh: 'fake-refresh', expires: Date.now() + 60000 };
    },
    async refresh(credential: OAuthCredential) { return credential; },
    async toAuth(credential: OAuthCredential) { return { apiKey: credential.access }; },
  } } };
  const wait = async <T>(get: () => T | undefined): Promise<T> => {
    for (let i = 0; i < 100; i++) { const value = get(); if (value !== undefined) return value; await new Promise(r => setTimeout(r, 10)); }
    assert.fail('Login did not advance');
  };
  try {
    const allowed = new Set(['openai-codex']);
    const accounts = new AccountConnections(home, allowed, [fake, fauxProvider({ provider: 'google' }).provider]);
    assert.deepEqual((await accounts.catalog()).filter(a => a.oauth || a.apiKey).map(a => a.id), ['openai-codex']);
    assert.equal(accounts.start('google', 'oauth'), undefined);
    assert.deepEqual(await accounts.profiles(), []);
    const flow = accounts.start('openai-codex', 'oauth')!;
    const prompt = await wait(() => accounts.status(flow.id)?.prompt);
    assert.equal(accounts.answer(flow.id, 'stale-id', 'wrong'), false);
    assert.equal(accounts.answer(flow.id, prompt.id, 'test-code'), true);
    await wait(() => accounts.status(flow.id)?.status === 'connected' ? true : undefined);
    assert.equal((await stat(path.join(home, 'accounts.json'))).mode & 0o777, 0o600);
    const saved = new AccountConnections(home, allowed, [fake]);
    const [profile] = await saved.profiles();
    assert.ok(profile);
    assert.doesNotMatch(JSON.stringify(providerCatalog(defaultConfig(), [profile])), /fake-access|fake-refresh/);
    faux.setResponses([fauxAssistantMessage('FINAL: connected')]);
    const llm = new LlmClient(opts => saved.stream(opts));
    const result = await llm.streamChat({ provider: profile, messages: [{ role: 'user', content: 'Hello' }], maxTokens: 64 });
    assert.equal(result.content, 'FINAL: connected');
    assert.ok(profile.accountId);
    assert.equal(await saved.rename(profile.accountId, 'Work'), true);
    assert.equal((await saved.profiles())[0]?.id, profile.id);
    assert.match((await saved.profiles())[0]?.name ?? '', /Work/);
    const second = saved.start('openai-codex', 'oauth')!;
    const secondPrompt = await wait(() => saved.status(second.id)?.prompt);
    assert.equal(saved.answer(second.id, secondPrompt.id, 'test-code'), true);
    await wait(() => saved.status(second.id)?.status === 'connected' ? true : undefined);
    assert.equal((await saved.catalog())[0]?.accounts.length, 2);
    assert.equal(new Set((await saved.profiles()).map(p => p.id)).size, 2);
    assert.equal(new Set(providerCatalog(defaultConfig(), await saved.profiles()).profiles.filter(p => p.source === 'account').map(p => p.groupId)).size, 2);
    assert.equal(await saved.disconnect(profile.accountId), true);
    assert.equal((await saved.profiles()).length, 1);
  } finally { await rm(home, { recursive: true, force: true }); }
});


test('Google subscription uses OAuth and publishes its account-specific catalog', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'baton-google-'));
  try {
    const google = {
      async login() {
        return { type: 'oauth' as const, access: 'fake-access', refresh: 'fake-refresh', expires: Date.now() - 1,
          google: { accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: 0, projectId: 'fake-project' },
          catalog: [{ id: 'gemini-example', name: 'Gemini Example' }] };
      },
      async refresh(current: Awaited<ReturnType<typeof this.login>>) {
        return { ...current, access: 'renewed', expires: Date.now() + 120000 };
      },
      async stream(current: Awaited<ReturnType<typeof this.login>>) {
        assert.equal(current.access, 'renewed');
        return { content: 'FINAL: Google test', finishReason: 'stop' as const };
      },
    };
    const accounts = new AccountConnections(home, new Set(), [], google);
    assert.equal((await accounts.catalog())[0]?.apiKey, false);
    assert.equal(accounts.start('antigravity', 'api_key'), undefined);
    const flow = accounts.start('antigravity', 'oauth')!;
    for (let i = 0; i < 100 && accounts.status(flow.id)?.status === 'pending'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(accounts.status(flow.id)?.status, 'connected');
    const [profile] = await accounts.profiles();
    assert.ok(profile);
    assert.equal(profile.model, 'gemini-example');
    assert.equal((await accounts.stream({ provider: profile, messages: [], maxTokens: 100 })).content, 'FINAL: Google test');
  } finally { await rm(home, { recursive: true, force: true }); }
});
