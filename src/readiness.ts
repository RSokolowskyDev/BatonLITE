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

export type ReadinessDecision = { action: 'continue' } | { action: 'draft'; reason: 'novelty-stalled' | 'budget-reserve' | 'step-ceiling' | 'empty-synthesis-retry' | 'non-answer-synthesis-retry' | 'reasoning-exhausted-retry' | 'progress-review' };

export function decideReadiness(input: ReadinessInput, opts = READINESS_DEFAULTS): ReadinessDecision {
  if (input.spentInputTokens + input.synthesisReserve >= input.workBudget) return { action: 'draft', reason: 'budget-reserve' };
  if (input.compactions >= opts.minCompactions && input.redundancy !== undefined && input.redundancy >= opts.redundancy)
    return { action: 'draft', reason: 'novelty-stalled' };
  return { action: 'continue' };
}

/** Detect a short, standalone research preamble, not a finding followed by a next step. */
export function isDraftPreamble(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > 500 || /\n\s*\n/.test(trimmed)) return false;
  const sentences = trimmed.split(/(?<=[.!?])\s+/);
  return sentences.every(sentence => /^(?:(?:now|next|first|then)\b[:,]?\s+)?(?:let me|i(?: will|'ll| need to| should))\s+(?:read|inspect|look|search|check|trace|find|review|examine|verify|gather)\b/i.test(sentence));
}

export function synthesisGuide(partial: string): string {
  return [
    'Write the final deliverable for the original request now. Tools are unavailable. Do not announce a plan, ask to inspect more files, or emit tool calls.',
    'Lead with the findings. Cover the required items, cite only evidence already observed, and distinguish what it establishes from what remains unverified.',
    partial ? 'Continue the following draft exactly where it stopped; do not repeat its text:\n' + partial : '',
  ].filter(Boolean).join('\n');
}
