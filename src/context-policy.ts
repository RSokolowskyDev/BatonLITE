import type { ProviderConfig } from './types.ts';

/** Default character-per-token calibration used when no measured usage is available. */
export const DEFAULT_CHARS_PER_TOKEN = 3.0;
/** Minimum / maximum calibrated chars-per-token bounds. */
export const MIN_CHARS_PER_TOKEN = 1.8;
export const MAX_CHARS_PER_TOKEN = 5.0;
/** Default per-message overhead token estimate. */
export const PER_MESSAGE_OVERHEAD_TOKENS = 8;

/** Default main-agent max context ceiling (coding models, 16K–32K range). */
export const DEFAULT_MAIN_MAX_TOKENS = 32768;
/** Minimum main-agent context ceiling required to run under this policy. */
export const MIN_MAIN_MAX_TOKENS = 16384;
/** Default aggregate concurrent context budget across main + all workers (room for a 32K main plus workers). */
export const DEFAULT_TOTAL_CONCURRENT_BUDGET = 65536;
/** Default subagent/worker arbitrary ceiling when none is configured. */
export const DEFAULT_SUBAGENT_CEILING = 8192;
/**
 * Minimum room a reply needs before the harness compacts (or expands a worker
 * budget) first. A planning floor, NOT a per-reply cap: each reply may use all
 * remaining room under the agent's ceiling.
 */
export const DEFAULT_MIN_OUTPUT_TOKENS = 1024;
/** High safety ceiling against runaway generation only; never the normal per-reply limit. */
export const DEFAULT_RUNAWAY_GUARD_TOKENS = 32768;
/** Default compaction reserve so compaction/reset calls never overflow. */
export const DEFAULT_COMPACTION_RESERVE = 1200;
/** Default safety margin subtracted from the target limit. */
export const DEFAULT_SAFETY_MARGIN = 512;

/**
 * Resolution of the main-agent context ceiling. `tokens` is reported exactly
 * as derived (never floored up). `feasible` is false when the derived ceiling
 * is below the 16K policy minimum — the caller/root decides whether to decline
 * the run rather than silently inflating the window.
 */
export interface CeilingResolution {
  tokens: number;
  source: 'configured' | 'loaded' | 'provider' | 'localCap' | 'recommended' | 'default';
  feasible: boolean;
  reason: string;
}

/**
 * Consolidated main-agent context ceiling resolver (root-wireable).
 *
 * Use the tightest applicable limit, including optional heuristic recommendations. The ceiling is reported exactly as derived; a value
 * below 16K is reported with feasible=false rather than silently floored up.
 */
export function resolveMainCeiling(params: {
  configured?: number;
  provider?: { kind?: 'local' | 'cloud'; contextLimit?: number; modelMaxContext?: number };
  loaded?: { contextLength?: number };
  localCap?: number;
  recommended?: number;
}): CeilingResolution {
  // An explicit cloud provider honors only configured/provider limits; loaded
  // model context length, local cap, and heuristic recommendations never apply
  // to a cloud turn (they describe local execution and would wrongly cap cloud).
  const isCloud = params.provider?.kind === 'cloud';
  const limits: Array<[number | undefined, CeilingResolution['source']]> = [
    [DEFAULT_MAIN_MAX_TOKENS, 'default'], [params.configured, 'configured'],
    [params.provider?.contextLimit, 'provider'], [params.provider?.modelMaxContext, 'provider'],
    ...(isCloud ? [] : [[params.loaded?.contextLength, 'loaded'], [params.localCap, 'localCap'], [params.recommended, 'recommended']]),
  ];
  let tokens = DEFAULT_MAIN_MAX_TOKENS;
  let source: CeilingResolution['source'] = 'default';
  for (const [value, origin] of limits) if (value !== undefined && Number.isFinite(value) && value > 0 && value < tokens) {
    tokens = Math.floor(value);
    source = origin;
  }
  const feasible = tokens >= MIN_MAIN_MAX_TOKENS;
  return { tokens, source, feasible, reason: `${source}=${tokens}${feasible ? '' : ' (below 16384-token minimum)'}` };
}

/**
 * Provider-aware context budgeting policy.
 *
 * Computes the effective main-agent context ceiling (via resolveMainCeiling),
 * subagent/worker ceilings (arbitrary values preserved exactly), output and
 * compaction reserves, and total concurrent budget from provider telemetry.
 */
export interface ContextPolicy {
  providerKind: 'local' | 'cloud';
  modelMaxContext?: number;
  mainMaxTokens: number;
  mainCeilingSource: CeilingResolution;
  totalConcurrentBudget: number;
  subagentCeiling: number;
  minOutputTokens: number;
  runawayGuard: number;
  compactionReserve: number;
  safetyMargin: number;
  charsPerToken: number;
  evidenceSource: 'usage' | 'estimate' | 'provider-limit';
  reason: string;
}

/** Input parameters for computing a provider-aware context policy. */
export interface ContextPolicyParams {
  provider: ProviderConfig;
  modelMaxContext?: number;
  usage?: { promptTokens?: number; completionTokens?: number };
  charsPerToken?: number;
  mainMaxTokens?: number;
  totalConcurrentBudget?: number;
  subagentCeiling?: number;
  minOutputTokens?: number;
  runawayGuard?: number;
  compactionReserve?: number;
  safetyMargin?: number;
  maxCap?: number;
}

/** Result of an independent request fit check. */
export interface RequestFitResult {
  fits: boolean;
  estimatedInputTokens: number;
  outputTokens: number;
  committedTokens: number;
  headroomTokens: number;
  reason?: string;
}

export function computeContextPolicy(params: ContextPolicyParams): ContextPolicy {
  const {
    provider,
    modelMaxContext,
    usage,
    charsPerToken,
    mainMaxTokens: overrideMain,
    totalConcurrentBudget: overrideTotal,
    subagentCeiling: overrideSubagent,
    minOutputTokens: overrideOutput,
    runawayGuard: overrideGuard,
    compactionReserve: overrideCompaction,
    safetyMargin: overrideSafety,
    maxCap = DEFAULT_MAIN_MAX_TOKENS,
  } = params;

  const isLocal = provider.kind === 'local';

  // --- Main max context ceiling via consolidated resolver ---------------------
  const ceiling = resolveMainCeiling({
    configured: overrideMain,
    provider: { kind: provider.kind, contextLimit: provider.contextLimit, modelMaxContext },
    loaded: undefined,
    localCap: undefined,
    recommended: undefined,
  });

  // Cap at maxCap without inflating a sub-16K ceiling.
  let mainMaxTokens = ceiling.tokens;
  if (Number.isFinite(maxCap)) mainMaxTokens = Math.min(mainMaxTokens, Math.floor(maxCap));
  const mainMaxTokensAligned = Math.max(1, Math.floor(mainMaxTokens)); // exact, no block alignment
  const mainFeasible = ceiling.feasible && mainMaxTokensAligned >= MIN_MAIN_MAX_TOKENS;

  // --- Aggregate concurrent budget (no artificial 4096 minimum) --------------
  const totalConcurrentBudget = overrideTotal && Number.isFinite(overrideTotal)
    ? Math.max(1, Math.floor(overrideTotal))
    : Math.max(mainMaxTokensAligned, DEFAULT_TOTAL_CONCURRENT_BUDGET);

  // --- Per-worker arbitrary subagent ceiling (exact value preserved) ---------
  const subagentCeiling = overrideSubagent && Number.isFinite(overrideSubagent)
    ? Math.max(1, Math.floor(overrideSubagent))
    : Math.min(DEFAULT_SUBAGENT_CEILING, mainMaxTokensAligned);

  // --- Reserves (headroom amounts, kept as-is) -------------------------------
  const minOutputTokens = overrideOutput && Number.isFinite(overrideOutput)
    ? Math.max(64, Math.floor(overrideOutput))
    : DEFAULT_MIN_OUTPUT_TOKENS;
  const runawayGuard = overrideGuard && Number.isFinite(overrideGuard)
    ? Math.max(minOutputTokens, Math.floor(overrideGuard))
    : DEFAULT_RUNAWAY_GUARD_TOKENS;
  const compactionReserve = overrideCompaction && Number.isFinite(overrideCompaction)
    ? Math.max(256, Math.floor(overrideCompaction))
    : DEFAULT_COMPACTION_RESERVE;
  const safetyMargin = overrideSafety && Number.isFinite(overrideSafety)
    ? Math.max(128, Math.floor(overrideSafety))
    : DEFAULT_SAFETY_MARGIN;

  const chars = Number.isFinite(charsPerToken) && charsPerToken >= MIN_CHARS_PER_TOKEN && charsPerToken <= MAX_CHARS_PER_TOKEN
    ? charsPerToken
    : DEFAULT_CHARS_PER_TOKEN;

  const evidenceSource = usage?.promptTokens && usage.promptTokens > 0 ? 'usage' : ceiling.source as ContextPolicy['evidenceSource'];
  const reason = `${isLocal ? 'local' : 'cloud'} ${evidenceSource} -> main=${mainMaxTokensAligned} (${ceiling.reason}) pool=${totalConcurrentBudget} worker=${subagentCeiling}`;

  return {
    providerKind: isLocal ? 'local' : 'cloud',
    modelMaxContext,
    mainMaxTokens: mainMaxTokensAligned,
    mainCeilingSource: ceiling,
    totalConcurrentBudget,
    subagentCeiling,
    minOutputTokens,
    runawayGuard,
    compactionReserve,
    safetyMargin,
    charsPerToken: chars,
    evidenceSource,
    reason,
  };
}

/**
 * Independent request fit check: determines whether a single request
 * (estimated input + output + compaction + safety) fits within the target
 * limit without overflowing. Pure and side-effect free.
 */
export function checkRequestFits(params: {
  policy: ContextPolicy;
  estimatedInputTokens: number;
  outputTokens?: number;
  targetLimit?: number;
}): RequestFitResult {
  const { policy, estimatedInputTokens, outputTokens = policy.minOutputTokens, targetLimit = policy.mainMaxTokens } = params;
  const input = Math.max(0, Math.floor(estimatedInputTokens));
  const output = Math.max(64, Math.floor(outputTokens));
  // output is the reply allowance being checked (defaults to the minimum useful reply).
  const committed = input + output + policy.compactionReserve + policy.safetyMargin;
  const fits = committed <= targetLimit;
  const headroom = targetLimit - committed;
  let reason: string | undefined;
  if (!fits) {
    reason = `request does not fit: input=${input} output=${output} compactionReserve=${policy.compactionReserve} safetyMargin=${policy.safetyMargin} committed=${committed} > target=${targetLimit}`;
  }
  return { fits, estimatedInputTokens: input, outputTokens: output, committedTokens: committed, headroomTokens: Math.max(0, headroom), ...(reason ? { reason } : {}) };
}

/**
 * Computes the maximum output tokens that can be safely reserved for generation
 * given estimated input and the target limit, leaving compaction/safety
 * reserves intact. Returns at least 64 tokens.
 */
export function computeMaxOutputTokens(params: {
  policy: ContextPolicy;
  estimatedInputTokens: number;
  targetLimit?: number;
}): number {
  const { policy, estimatedInputTokens, targetLimit = policy.mainMaxTokens } = params;
  const available = targetLimit - Math.max(0, Math.floor(estimatedInputTokens))
    - policy.compactionReserve - policy.safetyMargin;
  return Math.max(0, Math.min(policy.runawayGuard, Math.floor(available)));
}

/**
 * Adaptive raw tail utility: bounds a rolling recent raw tail of messages to a
 * character budget while keeping the most recent complete units intact.
 * Used by compaction to preserve a bounded recent raw tail (experimental).
 */
export interface RawTailResult {
  kept: string[];
  droppedUnits: number;
  keptChars: number;
  budgetChars: number;
}

export function boundRawTail(
  units: string[],
  params: { maxChars?: number; minUnits?: number; reserveChars?: number },
): RawTailResult {
  const maxChars = params.maxChars ?? 24000;
  const minUnits = Math.max(0, params.minUnits ?? 1);
  const reserveChars = Math.max(0, params.reserveChars ?? 0);
  const budgetChars = Math.max(1, maxChars - reserveChars);

  const kept: string[] = [];
  let usedChars = 0;
  let droppedUnits = 0;

  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i]!;
    const unitChars = unit.length;
    if (kept.length >= minUnits && usedChars + unitChars > budgetChars) {
      droppedUnits = i + 1;
      break;
    }
    kept.unshift(unit);
    usedChars += unitChars;
  }

  return { kept, droppedUnits, keptChars: usedChars, budgetChars };
}
