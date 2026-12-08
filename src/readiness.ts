/**
 * Active-mode readiness: decide when an investigation has enough evidence to
 * draft, using evidence novelty and cumulative input, not a fixed step count.
 * Thresholds are calibrated from the 66-step EnergyPlus trace (see
 * openspec/changes/evolve-adaptive-goal-completion) and are starting points.
 */
export const READINESS_DEFAULTS = {
  /** Evidence steps averaged when judging novelty. */
  window: 4,
  /** Mean share of already-seen evidence lines that counts as stalled. */
  redundancy: 0.6,
  /** Real compactions required before a novelty stall can trigger a draft. */
  minCompactions: 1,
  /** Default cumulative input budget, in multiples of the context ceiling. */
  budgetWindows: 24,
};

/** Tracks which evidence lines the turn has already seen. */
export class EvidenceNovelty {
  private seen = new Set<string>();
  private history: number[] = [];

  /** Records one tool result and returns the share of its lines already seen. */
  observe(text: string): number {
    const lines = new Set(text.split('\n').map(l => l.trim().slice(0, 80)).filter(l => l.length > 20));
    if (!lines.size) return 1;
    let repeated = 0;
    for (const l of lines) if (this.seen.has(l)) repeated++; else this.seen.add(l);
    const share = repeated / lines.size;
    this.history.push(share);
    return share;
  }

  recentRedundancy(window: number): number | undefined {
    if (this.history.length < window) return;
    return this.history.slice(-window).reduce((a, b) => a + b, 0) / window;
  }
}

export type ReadinessInput = {
  compactions: number;
  redundancy?: number;
  spentInputTokens: number;
  workBudget: number;
  /** Tokens needed for one more full-context call that writes the answer. */
  synthesisReserve: number;
};

export type ReadinessDecision = { action: 'continue' } | { action: 'draft'; reason: 'novelty-stalled' | 'budget-reserve' | 'step-ceiling' | 'empty-synthesis-retry' | 'reasoning-exhausted-retry' | 'progress-review' };

export function decideReadiness(input: ReadinessInput, opts = READINESS_DEFAULTS): ReadinessDecision {
  if (input.spentInputTokens + input.synthesisReserve >= input.workBudget) return { action: 'draft', reason: 'budget-reserve' };
  if (input.compactions >= opts.minCompactions && input.redundancy !== undefined && input.redundancy >= opts.redundancy)
    return { action: 'draft', reason: 'novelty-stalled' };
  return { action: 'continue' };
}

export function synthesisGuide(openItems: string[]): string {
  return [
    'Synthesis turn: tools are unavailable for this response. Write the requested deliverable now from the evidence already gathered (tool results, spill files, and the execution brief).',
    'Address every part of the original request. Cite the file paths and line numbers you already observed. Where evidence is missing, say exactly what is missing instead of guessing.',
    openItems.length ? `Open ledger items to address: ${openItems.map(i => `"${i.slice(0, 160)}"`).join('; ')}.` : '',
  ].filter(Boolean).join('\n');
}
