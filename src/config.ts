import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import type { BatonConfig } from './types.ts';

export function getBatonHome(): string {
  if (process.env.BATON_HOME) return process.env.BATON_HOME;
  const local = fileURLToPath(new URL('../.baton-data', import.meta.url));
  return existsSync(path.join(local, 'config.json')) ? local : path.join(os.homedir(), '.baton');
}

export function getConfigPath(): string {
  return path.join(getBatonHome(), 'config.json');
}

export function defaultConfig(): BatonConfig {
  const home = path.resolve(getBatonHome());
  const model = path.join(home, 'supervisor-model');
  const python = path.join(home, 'supervisor-venv', 'bin', 'python');
  const mode = process.env.BATON_SUPERVISOR_MODE;
  return {
    provider: {
      baseUrl: process.env.BATON_BASE_URL || 'http://127.0.0.1:8000/v1',
      apiKey: process.env.BATON_API_KEY || '',
      model: process.env.BATON_MODEL || 'local-model',
    },
    targetContextLimit: Number(process.env.BATON_CONTEXT_LIMIT || 16384),
    maxLocalContextLimit: Number(process.env.BATON_MAX_LOCAL_CONTEXT || 32768),
    mainMaxTokens: Number(process.env.BATON_MAIN_MAX_TOKENS || 32768),
    subagentCeiling: Number(process.env.BATON_SUBAGENT_CEILING || 8192),
    ramReserveFraction: 0.18,
    dynamicMainContext: true,
    adaptiveLocalBudget: process.env.BATON_ADAPTIVE_LOCAL !== '0',
    advisoryEvidenceReview: process.env.BATON_EVIDENCE_REVIEW === '1',
    supervisorMode: mode === 'off' || mode === 'shadow' || mode === 'active' ? mode : process.env.BATON_SUPERVISOR_SHADOW === '1' ? 'shadow' : 'active',
    supervisorModelDir: process.env.BATON_SUPERVISOR_MODEL || (existsSync(path.join(model, 'onnx', 'model_qint8_arm64.onnx')) ? model : undefined),
    supervisorPython: process.env.BATON_NLI_PYTHON || (existsSync(python) ? python : undefined),
    minOutputTokens: 1024,
    runawayGuardTokens: 32768,
    safetyMargin: 512,
    compactionReserve: 1200,
    totalConcurrentContextBudget: Number(process.env.BATON_TOTAL_BUDGET || 65536),
    maxDepth: 2,
    maxIndexedTools: 6,
    maxProjectTools: 8,
    toolPromotionUses: 2,
    toolTtlDays: 14,
    maxInlineOutputChars: 2400,
    stallThreshold: 2,
    maxStepsPerTurn: Number(process.env.BATON_MAX_STEPS_PER_TURN || 24),
    executionTimeoutMs: 30_000,
    sandboxPolicy: 'workspace-write',
    allowPython: false,
    logRoot: path.join(getBatonHome(), 'logs'),
    port: Number(process.env.BATON_PORT || 0),
  };
}

export async function loadConfig(): Promise<BatonConfig> {
  const base = defaultConfig();
  const cfgPath = getConfigPath();
  try {
    const raw = await readFile(cfgPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BatonConfig>;
    return {
      ...base,
      ...parsed,
      ...(process.env.BATON_SUPERVISOR_MODE || process.env.BATON_SUPERVISOR_SHADOW === '1' ? { supervisorMode: base.supervisorMode, supervisorShadow: undefined } : {}),
      provider: { ...base.provider, ...(parsed.provider ?? {}) },
    };
  } catch {
    return base;
  }
}

export async function saveConfig(next: BatonConfig): Promise<void> {
  const cfgPath = getConfigPath();
  await mkdir(path.dirname(cfgPath), { recursive: true });
  const tmp = `${cfgPath}.tmp.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, cfgPath);
}

import { computeContextPolicy, type ContextPolicy } from './context-policy.ts';

/**
 * Builds a provider-aware ContextPolicy from the loaded BatonConfig and an
 * optional provider. Exact provider usage (when available) is primary truth;
 * otherwise falls back to the configured mainMaxTokens / subagentCeiling /
 * reserve fields with a calibrated estimator.
 */
export function buildContextPolicyFromConfig(config: BatonConfig, providerKind: 'local' | 'cloud' = 'cloud', modelMaxContext?: number): ContextPolicy {
  return computeContextPolicy({
    provider: { kind: providerKind, baseUrl: config.provider.baseUrl, apiKey: config.provider.apiKey, model: config.provider.model },
    modelMaxContext,
    mainMaxTokens: config.mainMaxTokens,
    subagentCeiling: config.subagentCeiling,
    minOutputTokens: config.minOutputTokens,
    runawayGuard: config.runawayGuardTokens,
    compactionReserve: config.compactionReserve,
    safetyMargin: config.safetyMargin,
    totalConcurrentBudget: config.totalConcurrentContextBudget,
    maxCap: config.maxLocalContextLimit ?? 32768,
  });
}
