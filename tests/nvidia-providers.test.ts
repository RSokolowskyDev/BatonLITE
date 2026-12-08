import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../src/config.ts';
import { LlmClient } from '../src/llm-client.ts';
import { isNvidiaHostedEndpoint, parseProfile, testNvidiaChat } from '../src/providers.ts';

const baseUrl = 'https://integrate.api.nvidia.com/v1';
const profile = { id: 'nvidia-test', name: 'NVIDIA', kind: 'cloud' as const, baseUrl,
  model: 'nvidia/model', apiKey: 'test-key', groupId: 'nvidia', modelLabel: 'Model' };

test('hosted NVIDIA chat check targets the exact endpoint and does not match other providers', () => {
  assert.equal(isNvidiaHostedEndpoint(baseUrl + '/'), true);
  assert.equal(isNvidiaHostedEndpoint('https://openrouter.ai/api/v1'), false);
  assert.equal(isNvidiaHostedEndpoint('https://integrate.api.nvidia.com.example.org/v1'), false);
});

test('NVIDIA check requires streamed text from the selected model using the supplied key', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, `${baseUrl}/chat/completions`);
    assert.equal(init.headers.Authorization, 'Bearer test-key');
    const body = JSON.parse(init.body);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply with just OK.' }]);
    assert.equal(body.model, profile.model);
    assert.equal(body.stream, true);
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  assert.deepEqual(await testNvidiaChat(profile, new LlmClient()), { ok: true, testedModel: profile.model });
  assert.equal(fetchMock.mock.callCount(), 1);
  fetchMock.mock.mockImplementation(async () => new Response('data: [DONE]\n\n'));
  assert.match((await testNvidiaChat(profile, new LlmClient())).error ?? '', /no text/);
  for (const [status, expected] of [[404, /not available/], [410, /not available/], [429, /throttling/], [503, /capacity/]] as const) {
    fetchMock.mock.mockImplementation(async () => new Response('private provider detail', { status }));
    const result = await testNvidiaChat(profile, new LlmClient());
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', expected);
    assert.doesNotMatch(result.error ?? '', /private/);
  }
});

test('editing a grouped profile keeps the group but not a stale label', () => {
  const config = defaultConfig();
  const body = { name: profile.name, baseUrl, model: profile.model, kind: profile.kind };
  const edited = parseProfile(body, profile.id, config, profile);
  assert.equal(edited.groupId, profile.groupId);
  assert.equal(edited.modelLabel, profile.modelLabel);
  assert.equal(edited.apiKey, profile.apiKey);
  const renamed = parseProfile({ ...body, model: 'nvidia/other' }, profile.id, config, profile);
  assert.equal(renamed.groupId, profile.groupId);
  assert.equal(renamed.modelLabel, undefined);
  const moved = parseProfile({ ...body, baseUrl: 'https://example.org/v1' }, profile.id, config, profile);
  assert.equal(moved.groupId, undefined);
  assert.equal(moved.apiKey, '');
});
