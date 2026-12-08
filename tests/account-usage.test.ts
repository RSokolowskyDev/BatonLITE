import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAccountUsage, AccountUsageReader } from '../src/account-usage.ts';

test('parseAccountUsage: openai-codex maps primary window to session and secondary to weekly', () => {
  const data = {
    rate_limit: {
      primary_window: { limit_window_seconds: 3600, used_percent: 35.5, reset_at: 1700000000 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 62.1, reset_at: 1700007200 },
    },
  };
  const windows = parseAccountUsage('openai-codex', data);
  assert.equal(windows.length, 2);
  const session = windows.find(w => w.kind === 'session');
  const weekly = windows.find(w => w.kind === 'weekly');
  assert.ok(session);
  assert.ok(weekly);
  assert.equal(session.label, 'Session allowance');
  assert.equal(session.usedPercent, 35.5);
  assert.equal(session.resetsAt, 1700000000000);
  assert.equal(weekly.label, 'Weekly allowance');
  assert.equal(weekly.usedPercent, 62.1);
  assert.equal(weekly.resetsAt, 1700007200000);
});

test('parseAccountUsage: openai-codex ignores non-numeric used_percent', () => {
  const data = {
    rate_limit: {
      primary_window: { limit_window_seconds: 3600, used_percent: 'high', reset_at: 1700000000 },
    },
  };
  const windows = parseAccountUsage('openai-codex', data);
  assert.equal(windows.length, 0);
});

test('parseAccountUsage: anthropic maps five_hour to session and seven_day to weekly', () => {
  const data = {
    five_hour: { utilization: 40, resets_at: '2024-01-15T10:00:00Z' },
    seven_day: { utilization: 75, resets_at: 1705320000 },
  };
  const windows = parseAccountUsage('anthropic', data);
  assert.equal(windows.length, 2);
  const session = windows.find(w => w.kind === 'session');
  const weekly = windows.find(w => w.kind === 'weekly');
  assert.ok(session);
  assert.ok(weekly);
  assert.equal(session.label, '5-hour allowance');
  assert.equal(session.usedPercent, 40);
  assert.ok(Number.isFinite(session.resetsAt));
  assert.equal(weekly.label, 'Weekly allowance');
  assert.equal(weekly.usedPercent, 75);
  assert.equal(weekly.resetsAt, 1705320000000);
});

test('parseAccountUsage: clamps usedPercent to 0-100', () => {
  const data = {
    rate_limit: {
      primary_window: { limit_window_seconds: 3600, used_percent: -10, reset_at: 1700000000 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 150, reset_at: 1700007200 },
    },
  };
  const windows = parseAccountUsage('openai-codex', data);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].usedPercent, 0);
  assert.equal(windows[1].usedPercent, 100);
});

test('parseAccountUsage: returns empty for unsupported provider', () => {
  const windows = parseAccountUsage('unknown', {});
  assert.equal(windows.length, 0);
});

test('AccountUsageReader: cache isolation per account key', async () => {
  let callCount = 0;
  const reader = new AccountUsageReader(async () => {
    callCount++;
    return new Response(JSON.stringify({
      rate_limit: {
        primary_window: { limit_window_seconds: 3600, used_percent: 25, reset_at: 1700000000 },
        secondary_window: { limit_window_seconds: 604800, used_percent: 50, reset_at: 1700007200 },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const cred = { access: 'token-1', accountId: 'acc-1' };
  const result1 = await reader.read('key-1', 'openai-codex', cred);
  const result2 = await reader.read('key-1', 'openai-codex', cred);
  assert.equal(callCount, 1, 'Second read should use cache');

  const result3 = await reader.read('key-2', 'openai-codex', cred);
  assert.equal(callCount, 2, 'Different key should fetch again');

  const result4 = await reader.read('key-1', 'openai-codex', { access: 'token-2', accountId: 'acc-2' });
  assert.equal(callCount, 3, 'Different credential should fetch again');
});

test('AccountUsageReader: no secrets in output', async () => {
  const reader = new AccountUsageReader(async () => new Response(JSON.stringify({
    rate_limit: {
      primary_window: { limit_window_seconds: 3600, used_percent: 10, reset_at: 1700000000 },
    },
  }), { status: 200 }));

  const cred = { access: 'super-secret-token', accountId: 'acc-1' };
  const result = await reader.read('test-key', 'openai-codex', cred);
  const json = JSON.stringify(result);
  assert.ok(!json.includes('super-secret-token'), 'Access token must not appear in output');
  assert.ok(!json.includes('acc-1'), 'Account ID must not appear in output');
});

test('AccountUsageReader: returns unavailable for unsupported provider', async () => {
  const reader = new AccountUsageReader();
  const result = await reader.read('key', 'unsupported', { access: 'token' });
  assert.equal(result.status, 'unavailable');
  assert.ok(result.message.includes('does not expose'));
});

test('AccountUsageReader: returns stale on fetch failure with cached data', async () => {
  let fail = false;
  const reader = new AccountUsageReader(async () => {
    if (fail) throw new Error('network');
    return new Response(JSON.stringify({
      rate_limit: {
        primary_window: { limit_window_seconds: 3600, used_percent: 30, reset_at: 1700000000 },
      },
    }), { status: 200 });
  });

  const cred = { access: 'token' };
  const first = await reader.read('key', 'openai-codex', cred);
  assert.equal(first.status, 'ok');
  fail = true;
  first.observedAt = Date.now() - 61000;
  const second = await reader.read('key', 'openai-codex', cred);
  assert.equal(second.status, 'stale');
  assert.ok(second.message.includes('Refresh failed'));
});

test('AccountUsageReader: pending deduplication', async () => {
  let started = 0;
  let resolved = 0;
  const reader = new AccountUsageReader(async () => {
    started++;
    await new Promise(r => setTimeout(r, 50));
    resolved++;
    return new Response(JSON.stringify({
      rate_limit: { primary_window: { limit_window_seconds: 3600, used_percent: 10, reset_at: 1700000000 } },
    }), { status: 200 });
  });

  const cred = { access: 'token' };
  const [r1, r2, r3] = await Promise.all([
    reader.read('key', 'openai-codex', cred),
    reader.read('key', 'openai-codex', cred),
    reader.read('key', 'openai-codex', cred),
  ]);
  assert.equal(started, 1, 'Only one fetch should start');
  assert.equal(resolved, 1);
  assert.equal(r1.status, 'ok');
  assert.equal(r2.status, 'ok');
  assert.equal(r3.status, 'ok');
});
