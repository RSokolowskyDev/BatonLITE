import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeContextPolicy,
  checkRequestFits,
  computeMaxOutputTokens,
  boundRawTail,
  resolveMainCeiling,
} from '../src/context-policy.ts';
import { buildContextPolicyFromConfig } from '../src/config.ts';
import type { BatonConfig } from '../src/types.ts';

function baseConfig(): BatonConfig {
  return {
    provider: { baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'local-model' },
    targetContextLimit: 16384,
    mainMaxTokens: 32768,
    subagentCeiling: 8192,
    minOutputTokens: 1024,
    runawayGuardTokens: 32768,
    safetyMargin: 512,
    compactionReserve: 1200,
    totalConcurrentContextBudget: 32768,
    maxDepth: 2,
    maxIndexedTools: 6,
    maxProjectTools: 8,
    toolPromotionUses: 2,
    toolTtlDays: 14,
    maxInlineOutputChars: 2400,
    stallThreshold: 2,
    executionTimeoutMs: 30_000,
    sandboxPolicy: 'workspace-write',
    allowPython: false,
    logRoot: '/tmp/baton-logs',
    port: 0,
  };
}

test('computeContextPolicy local coding model defaults to 32K main within 16K-32K', () => {
  const policy = computeContextPolicy({
    provider: { kind: 'local', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'qwen-coder-32b' },
    modelMaxContext: 131072,
  });
  assert.ok(policy.mainMaxTokens >= 16384 && policy.mainMaxTokens <= 32768);
  assert.equal(policy.mainMaxTokens, 32768);
  assert.equal(policy.providerKind, 'local');
  assert.equal(policy.evidenceSource, 'default');
  assert.ok(policy.reason.includes('local'));
});

test('computeContextPolicy surfaces a provider ceiling below the main minimum', () => {
  const policy = computeContextPolicy({
    provider: { kind: 'cloud', baseUrl: 'https://api.example.com/v1', apiKey: 'x', model: 'cloud-model' },
    modelMaxContext: 8192,
    maxCap: 32768,
  });
  // Cloud provider limit below the 16K floor -> still reports the feasible ceiling.
  assert.equal(policy.mainMaxTokens, 8192);
  assert.equal(policy.providerKind, 'cloud');
  assert.equal(policy.evidenceSource, 'provider');
});

test('computeContextPolicy uses exact provider usage as primary truth', () => {
  const policy = computeContextPolicy({
    provider: { kind: 'local', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'model' },
    usage: { promptTokens: 20000, completionTokens: 500 },
  });
  assert.equal(policy.evidenceSource, 'usage');
  assert.ok(policy.mainMaxTokens >= 16384);
});

test('computeContextPolicy supports arbitrary subagent ceiling (e.g. 7370)', () => {
  const policy = computeContextPolicy({
    provider: { kind: 'local', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'model' },
    subagentCeiling: 7370,
    totalConcurrentBudget: 32768,
  });
  // Keep the explicit arbitrary ceiling, without rounding it to a block.
  assert.equal(policy.subagentCeiling, 7370);
  assert.ok(policy.reason.includes('worker=7370'));
});

test('checkRequestFits returns fits=true when input + output + reserves fit', () => {
  const policy = {
    providerKind: 'cloud',
    mainMaxTokens: 16384,
    totalConcurrentBudget: 32768,
    subagentCeiling: 8192,
    minOutputTokens: 1024,
    runawayGuard: 32768,
    compactionReserve: 1200,
    safetyMargin: 512,
    charsPerToken: 3.0,
    blockAlign: 512,
    evidenceSource: 'estimate',
    reason: 'test',
  };
  const result = checkRequestFits({ policy, estimatedInputTokens: 12000, outputTokens: 1024 });
  assert.equal(result.fits, true);
  // output (1024) is the reply allowance being checked; no separate reserve is added.
  assert.equal(result.committedTokens, 12000 + 1024 + 1200 + 512);
  assert.ok(result.headroomTokens >= 0);
});

test('checkRequestFits returns fits=false when reserves overflow target', () => {
  const policy = {
    providerKind: 'cloud',
    mainMaxTokens: 2048,
    totalConcurrentBudget: 32768,
    subagentCeiling: 8192,
    minOutputTokens: 1024,
    runawayGuard: 32768,
    compactionReserve: 1200,
    safetyMargin: 512,
    charsPerToken: 3.0,
    blockAlign: 512,
    evidenceSource: 'estimate',
    reason: 'test',
  };
  const result = checkRequestFits({ policy, estimatedInputTokens: 1000, outputTokens: 512 });
  assert.equal(result.fits, false);
  assert.ok(result.reason?.includes('does not fit'));
  assert.ok(result.reason?.includes('committed='));
});

test('computeMaxOutputTokens clamps output within remaining headroom', () => {
  const policy = {
    providerKind: 'cloud',
    mainMaxTokens: 16384,
    totalConcurrentBudget: 32768,
    subagentCeiling: 8192,
    minOutputTokens: 1024,
    runawayGuard: 32768,
    compactionReserve: 1200,
    safetyMargin: 512,
    charsPerToken: 3.0,
    blockAlign: 512,
    evidenceSource: 'estimate',
    reason: 'test',
  };
  const maxOut = computeMaxOutputTokens({ policy, estimatedInputTokens: 12000 });
  // No fixed per-reply cap: all remaining room (16384 - 12000 - 1200 - 512).
  assert.equal(maxOut, 2672);
  // Only the runaway guard bounds it from above.
  assert.equal(computeMaxOutputTokens({ policy: { ...policy, runawayGuard: 2000 }, estimatedInputTokens: 12000 }), 2000);
  // No room -> 0 (caller compacts/expands/escalates), never a fake 64-token floor.
  assert.equal(computeMaxOutputTokens({ policy, estimatedInputTokens: 16000 }), 0);
});

test('boundRawTail keeps newest complete units within char budget', () => {
  const units = ['AAAA', 'BBBB', 'CCCC', 'DDDD'];
  const result = boundRawTail(units, { maxChars: 10, minUnits: 1 });
  assert.equal(result.kept.join(''), 'CCCCDDDD');
  assert.equal(result.droppedUnits, 2);
  assert.equal(result.keptChars, 8);
  assert.ok(result.budgetChars <= 10);
});

test('boundRawTail keeps at least minUnits even when over budget', () => {
  const units = ['AAAA', 'BBBB', 'CCCC'];
  const result = boundRawTail(units, { maxChars: 4, minUnits: 1 });
  assert.equal(result.kept.length, 1);
  assert.equal(result.droppedUnits, 2);
});

test('buildContextPolicyFromConfig builds policy from BatonConfig', () => {
  const config = baseConfig();
  const policy = buildContextPolicyFromConfig(config, 'local', 131072);
  assert.equal(policy.providerKind, 'local');
  assert.equal(policy.mainMaxTokens, 32768);
  assert.equal(policy.subagentCeiling, 8192);
  assert.equal(policy.minOutputTokens, 1024);
  assert.equal(policy.runawayGuard, 32768);
  assert.equal(policy.compactionReserve, 1200);
  assert.equal(policy.safetyMargin, 512);
});


test('resolveMainCeiling cloud honors configured/provider limits only (ignores loaded/localCap/recommended)', () => {
  // Cloud with a huge loaded context length and a low local cap / recommendation:
  // the explicit cloud provider must not be capped by those local inputs.
  const cloud = resolveMainCeiling({
    configured: 24576,
    provider: { kind: 'cloud', contextLimit: 32768, modelMaxContext: 131072 },
    loaded: { contextLength: 131072 },
    localCap: 8192,
    recommended: 16384,
  });
  assert.equal(cloud.tokens, 24576);
  assert.equal(cloud.source, 'configured');
  assert.equal(cloud.feasible, true);

  // Cloud hard cap honored: provider contextLimit below configured wins.
  const capped = resolveMainCeiling({
    configured: 65536,
    provider: { kind: 'cloud', contextLimit: 16384 },
  });
  assert.equal(capped.tokens, 16384);
  assert.equal(capped.source, 'provider');
  assert.equal(capped.feasible, true);

  // Cloud default: nothing configured/provider -> 32768 default.
  const def = resolveMainCeiling({
    provider: { kind: 'cloud' },
  });
  assert.equal(def.tokens, 32768);
  assert.equal(def.source, 'default');
  assert.equal(def.feasible, true);

  // Local unchanged: localCap still caps a local provider.
  const local = resolveMainCeiling({
    configured: 32768,
    provider: { kind: 'local', contextLimit: 131072, modelMaxContext: 131072 },
    loaded: { contextLength: 131072 },
    localCap: 16384,
  });
  assert.equal(local.tokens, 16384);
  assert.equal(local.source, 'localCap');
});

