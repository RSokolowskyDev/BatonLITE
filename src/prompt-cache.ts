import { randomInt } from 'node:crypto';
import type { PromptCacheSample, SessionMeta } from './types.ts';

export function assignPromptCache(mode: unknown, coin = () => randomInt(2)): NonNullable<SessionMeta['promptCache']> {
  if (mode === 'key' || mode === 'no-key') return { arm: mode, assignment: 'manual' };
  return { arm: coin() === 0 ? 'key' : 'no-key', assignment: 'random' };
}

export function summarizePromptCache(sessions: SessionMeta[]) {
  type Row = PromptCacheSample & NonNullable<SessionMeta['promptCache']> & { chats: number };
  const rows = new Map<string, Row>();
  for (const session of sessions) {
    const assignment = session.promptCache;
    if (!assignment) continue;
    for (const sample of session.promptCacheSamples ?? []) {
      const key = JSON.stringify([assignment.assignment, assignment.arm, sample.model, sample.providerId, sample.effort]);
      const row = rows.get(key);
      if (!row) { rows.set(key, { ...sample, ...assignment, chats: 1 }); continue; }
      row.chats++;
      for (const field of ['requests', 'cacheHits', 'cachedTokens', 'uncachedTokens', 'durationMs', 'firstTextMs', 'firstTextSamples'] as const) row[field] += sample[field];
    }
  }
  return [...rows.values()].sort((a, b) => b.requests - a.requests);
}
