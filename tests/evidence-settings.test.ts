import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { defaultConfig, loadConfig } from '../src/config.ts';
import { configuredClaimChecker, evidenceReviewSettings, findClefConnection } from '../src/evidence-check.ts';
import { startBatonServer } from '../src/server.ts';

const cloudflare = { baseUrl: 'https://api.cloudflare.com/client/v4/accounts/example/ai/v1/', apiKey: 'synthetic-test-secret', model: 'example' };

test('Clef requires an actual Workers AI endpoint and stored key', () => {
  const config = { ...defaultConfig(), supervisorMode: 'active' as const, provider: cloudflare };
  assert.deepEqual(findClefConnection(config), { accountBase: cloudflare.baseUrl.replace(/\/ai\/v1\/$/, ''), apiKey: cloudflare.apiKey });
  assert.ok(configuredClaimChecker(config));
  assert.equal(configuredClaimChecker({ ...config, claimChecker: 'none' }), undefined);
  assert.equal(evidenceReviewSettings({ ...config, supervisorShadow: true }).evidenceReviewEnabled, false);
  assert.equal(evidenceReviewSettings({ ...config, evidenceCheck: false }).evidenceReviewEnabled, false);
  for (const baseUrl of ['https://example.com/' + cloudflare.baseUrl, cloudflare.baseUrl + 'wrong', cloudflare.baseUrl.replace('https:', 'http:')]) {
    assert.equal(findClefConnection({ ...config, provider: { ...cloudflare, baseUrl } }), undefined);
  }
  assert.equal(configuredClaimChecker({ ...config, provider: { ...cloudflare, apiKey: '' } }), undefined);
});

test('config API exposes and persists evidence modes without exposing the key', async () => {
  const app = await startBatonServer({ port: 0, provider: cloudflare, supervisorMode: 'active' });
  const settings = `${app.url}/api/config`;
  const patch = (claimChecker: unknown) => fetch(settings, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claimChecker }),
  });
  try {
    const health = await fetch(`${app.url}/api/health`).then(res => res.json());
    assert.equal(health.appRoot, fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, ''));
    const text = await fetch(settings).then(res => res.text());
    assert.ok(!text.includes(cloudflare.apiKey));
    const config = JSON.parse(text);
    assert.equal(config.claimChecker, 'clef-flash');
    assert.equal(config.clefConfigured, true);
    assert.equal(config.evidenceReviewEnabled, true);
    for (const mode of ['clef', 'none', 'clef-flash', 'none']) {
      const res = await patch(mode);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).claimChecker, mode);
      assert.equal((await loadConfig()).claimChecker, mode);
      assert.equal((await fetch(settings).then(r => r.json())).claimChecker, mode);
    }
    for (const bad of ['wrong', null, true]) {
      const res = await patch(bad);
      assert.equal(res.status, 400);
      assert.equal((await loadConfig()).claimChecker, 'none');
    }
  } finally {
    await app.close();
  }
});
