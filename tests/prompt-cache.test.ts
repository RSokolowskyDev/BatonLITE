import test from 'node:test';
import assert from 'node:assert/strict';
import { assignPromptCache, summarizePromptCache } from '../src/prompt-cache.ts';
import type { SessionMeta } from '../src/types.ts';

test('cache study assigns both random arms, and manual overrides do not toss a coin', () => {
  assert.deepEqual(assignPromptCache('random', () => 0), { arm: 'key', assignment: 'random' });
  assert.deepEqual(assignPromptCache(undefined, () => 1), { arm: 'no-key', assignment: 'random' });
  assert.deepEqual(assignPromptCache('no-key', () => { throw Error('unexpected'); }), { arm: 'no-key', assignment: 'manual' });
});

test('comparison keeps manual and random samples separate and aggregates chat counts', () => {
  const make = (arm: 'key' | 'no-key', assignment: 'manual' | 'random', providerId = 'work') => ({
    promptCache: { arm, assignment }, promptCacheSamples: [{ model: 'codex', providerId, effort: 'medium', requests: 2, cacheHits: 1, cachedTokens: 100, uncachedTokens: 200, durationMs: 300, firstTextMs: 30, firstTextSamples: 1 }],
  }) as SessionMeta;
  const rows = summarizePromptCache([make('key','random'), make('key','random'), make('no-key','random'), make('key','manual'), make('key','random','school')]);
  assert.equal(rows.length, 4);
  assert.deepEqual([rows[0].chats, rows[0].requests, rows[0].cachedTokens, rows[0].firstTextSamples], [2, 4, 200, 2]);
});
