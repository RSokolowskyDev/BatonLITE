import { checkCitations, type Citation } from './citation-check.ts';
import type { BatonConfig, ClaimCheckerMode } from './types.ts';

export const CLAIM_CHECKERS = ['clef-flash', 'clef', 'none'] as const satisfies readonly ClaimCheckerMode[];

export function configuredClefMode(config: BatonConfig): ClaimCheckerMode {
  return CLAIM_CHECKERS.find(mode => mode === config.claimChecker) ?? 'clef-flash';
}

/** Resolve only a Workers AI account endpoint with a stored key, independent of the chat model. */
export function findClefConnection(config: BatonConfig) {
  for (const provider of [...(config.providerProfiles ?? []), config.provider]) {
    if (provider.apiKey?.trim() && /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/?#]+\/ai\/v1\/?$/.test(provider.baseUrl)) {
      return { accountBase: provider.baseUrl.replace(/\/ai\/v1\/?$/, ''), apiKey: provider.apiKey };
    }
  }
}

export function evidenceReviewSettings(config: BatonConfig) {
  return {
    claimChecker: configuredClefMode(config),
    clefConfigured: Boolean(findClefConnection(config)),
    evidenceReviewEnabled: !config.supervisorShadow && (config.supervisorMode ?? 'active') === 'active' && config.evidenceCheck !== false,
  };
}

export function configuredClaimChecker(config: BatonConfig): ClaimChecker | undefined {
  const mode = configuredClefMode(config);
  if (mode === 'none') return;
  const connection = findClefConnection(config);
  if (connection) return clefChecker({ ...connection, model: `@cf/cloudflare/${mode}` });
}

/**
 * Evidence-first completion check. Before a final answer counts as complete:
 * 1. every cited file and identifier must exist and must have been read in this run;
 * 2. each code-level claim is scored against the tool output it relies on by a
 *    grounded claim checker (Clef on Workers AI by default).
 * Failures become a steering message naming the exact claim and source to re-read.
 */
export type ClaimVerdict = { supported: number; contradicted: number; not_shown: number; not_checkable: number };
export type ClaimLabel = keyof ClaimVerdict;
export type ClaimScore = { claim: string; source: string; support: number; label?: ClaimLabel };
/** A checker returns a verdict per pair; a bare number is read as the probability the claim is supported. */
export type ClaimChecker = (pairs: Array<{ document: string; claim: string }>, signal?: AbortSignal) => Promise<Array<ClaimVerdict | number>>;
export type EvidenceReview = {
  citations: Citation[];
  unsupportedCitations: Citation[];
  scored: ClaimScore[];
  weakClaims: ClaimScore[];
  /** Claims no window could settle, or that are summaries; recorded, never retried. */
  unsettledClaims: ClaimScore[];
  checker: 'scored' | 'unavailable' | 'not-configured';
  steer?: string;
};

const OPEN_Q = '["\u201c]';
const CLOSE_Q = '["\u201d]';
const QUOTED_LEAD = new RegExp('^' + OPEN_Q + '[^"\u201d]{8,}' + CLOSE_Q);
const QUOTED_VERDICT = new RegExp(OPEN_Q + '[^"\u201d]{8,}' + CLOSE_Q
  + '\\s*(?:[\u2014\u2013:-]+|is|was)\\s*(?:mostly |partly )?(?:incorrect|wrong|unsupported|false|inaccurate|correct|right|accurate|retracted)\\b', 'i');

/** A sentence that quotes an earlier claim in order to judge or correct it. */
export function isQuotedCorrection(s: string): boolean {
  return QUOTED_LEAD.test(s) || QUOTED_VERDICT.test(s) || /^(?:corrections?|retractions?)\b/i.test(s);
}

/** Sentences that make a code-level assertion. Hedged or explicitly unverified sentences are excluded. */
export function extractClaims(answer: string, limit = 24): string[] {
  const prose = answer.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[~`]*[ \t]*$|(?![\s\S]))/gm, '\n');
  return prose.replace(/(?<!\|)\|(?!\|)/g, '\n').split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.replace(/^[\s>*#-]+|`|\*(?!(?<=\s\*)\s)(?<![\d)]\s*\*)/g, '').trim())
    .filter(s => s.length > 30 && s.length < 400)
    .filter(s => /\b[A-Za-z_]\w*\.(?:cc|cpp|h|hh|ts|js|py)\b|\b[a-z]+[A-Z]\w+|\b[A-Z][a-z]+[A-Z]\w+|\b\w+_\w+\b|\bline\s+\d+/.test(s))
    .filter(s => !/\b(unverified|not read|(?:could not|did not|cannot) (?:verify|determine|confirm|inspect)|unknown|may|might|possibly)\b/i.test(s))
    .filter(s => /\b(is|are|was|were|has|have|does|do|did|resets?|saves?|restores?|computes?|calls?|sets?|returns?|accumulates?|divides?|multiplies|updates?|reads?|writes?|declares?|initiali[sz]es?|recomputes?|reuses?|counts?|depends?|equals?)\b|=/i.test(s))
    .filter(s => !/^(?:file|files|routine|section|audit|table|figure)\b[^.]*:/i.test(s))
    // A correction that quotes an earlier claim is not a new assertion; scoring it re-flags the retracted claim.
    .filter(s => !isQuotedCorrection(s))
    .slice(0, limit);
}

const NUM = String.raw`\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`;
const ARITH_SRC = String.raw`\(?${NUM}\)?(?:\s*[-+*/]\s*\(?${NUM}\)?)+`;
const ARITH = new RegExp(String.raw`(?<![\w.])${ARITH_SRC}(?![\w.])`, 'g');

/** Evaluate a pure-numeric expression. Code does the math, never the checker. */
export function evalArithmetic(expr: string): number | undefined {
  const src = expr.replace(/\s+/g, '');
  if (!/^[\d.eE+\-*/()]+$/.test(src) || !/\d[)]*[-+*/]/.test(src)) return;
  let i = 0;
  const num = (): number => { const m = new RegExp('^' + NUM).exec(src.slice(i)); if (!m) throw 0; i += m[0].length; return Number(m[0]); };
  const atom = (): number => { if (src[i] === '(') { i++; const v = sum(); if (src[i++] !== ')') throw 0; return v; } if (src[i] === '-') { i++; return -atom(); } return num(); };
  const prod = (): number => { let v = atom(); while (src[i] === '*' || src[i] === '/') { const op = src[i++]; const r = atom(); v = op === '*' ? v * r : v / r; } return v; };
  const sum = (): number => { let v = prod(); while (src[i] === '+' || src[i] === '-') { const op = src[i++]; const r = prod(); v = op === '+' ? v + r : v - r; } return v; };
  try { const v = sum(); return i === src.length && Number.isFinite(v) ? v : undefined; } catch { return; }
}

const fmt = (v: number) => String(Number(v.toPrecision(12)));
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** Annotate constant arithmetic with its value: "60.0 * 10.0" becomes "60.0 * 10.0 [= 600]". */
export function foldArithmetic(text: string): string {
  return text.replace(ARITH, m => { const v = evalArithmetic(m); return v === undefined ? m : m + ' [= ' + fmt(v) + ']'; });
}

/** Stated equations such as "60 * 10 = 600", checked by code. */
export function checkStatedArithmetic(claim: string): Array<{ expr: string; stated: number; actual: number; ok: boolean }> {
  const out: Array<{ expr: string; stated: number; actual: number; ok: boolean }> = [];
  const re = new RegExp(String.raw`(?<![\w.])(${ARITH_SRC})\s*(?:==?|equals|is|gives|yields|->)\s*(-?${NUM})(?![\w.])`, 'g');
  for (const m of claim.matchAll(re)) {
    const actual = evalArithmetic(m[1]!); const stated = Number(m[2]);
    if (actual !== undefined) out.push({ expr: m[1]!.trim(), stated, actual, ok: close(actual, stated) });
  }
  return out;
}

const tokens = (t: string) => new Set((t.match(/[A-Za-z_]\w{3,}/g) ?? []).map(x => x.toLowerCase()));

/** The top-k observations by shared code tokens, each trimmed to its best-matching window. */
export function topEvidence(claim: string, observations: Array<{ ref: string; text: string }>, k: number) {
  const ct = tokens(claim);
  return observations.map(o => ({ o, score: [...tokens(o.text)].filter(t => ct.has(t)).length }))
    .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, k)
    .map(x => bestEvidence(claim, [x.o])!).filter(Boolean);
}

/** The observation that shares the most code tokens with a claim, trimmed around the best-matching region. */
export function bestEvidence(claim: string, observations: Array<{ ref: string; text: string }>): { ref: string; text: string } | undefined {
  const ct = tokens(claim);
  let best: { ref: string; text: string; score: number } | undefined;
  for (const o of observations) {
    const score = [...tokens(o.text)].filter(t => ct.has(t)).length;
    if (!best || score > best.score) best = { ...o, score };
  }
  if (!best || best.score === 0) return;
  // Keep the window of lines with the densest overlap, so long reads stay within the checker's input.
  const lines = best.text.split('\n');
  if (lines.length <= 120) return { ref: best.ref, text: best.text };
  let bestStart = 0, bestHits = -1;
  for (let i = 0; i < lines.length; i += 20) {
    const hits = lines.slice(i, i + 120).reduce((n, l) => n + [...tokens(l)].filter(t => ct.has(t)).length, 0);
    if (hits > bestHits) { bestHits = hits; bestStart = i; }
  }
  return { ref: best.ref, text: lines.slice(bestStart, bestStart + 120).join('\n') };
}

export async function reviewEvidence(params: {
  answer: string;
  workspace: string;
  observations: Array<{ ref: string; text: string }>;
  checker?: ClaimChecker;
  threshold?: number;
  signal?: AbortSignal;
}): Promise<EvidenceReview> {
  const threshold = params.threshold ?? 0.5;
  const observedText = params.observations.map(o => o.text).join('\n');
  const { citations, unsupported } = await checkCitations(params.answer, params.workspace, observedText);
  const scored: ClaimScore[] = [];
  let checker: EvidenceReview['checker'] = params.checker ? 'unavailable' : 'not-configured';
  if (params.checker) {
    const claims = extractClaims(params.answer);
    // Arithmetic is settled by code: a wrong stated equation fails deterministically,
    // and constant expressions reach the checker already evaluated.
    for (const claim of claims) {
      const bad = checkStatedArithmetic(claim).find(a => !a.ok);
      if (bad) scored.push({ claim, source: 'arithmetic: ' + bad.expr + ' = ' + fmt(bad.actual) + ', not ' + fmt(bad.stated), support: 0, label: 'contradicted' });
    }
    const settled = new Set(scored.map(x => x.claim));
    const pairs = claims.filter(c => !settled.has(c)).flatMap(claim => topEvidence(claim, params.observations, 3)
      .map(ev => ({ claim, source: ev.ref, document: foldArithmetic(ev.text), checkedClaim: foldArithmetic(claim) })));
    if (pairs.length) {
      try {
        const support = await params.checker(pairs.map(({ document, checkedClaim }) => ({ document, claim: checkedClaim })), params.signal);
        if (support.length === pairs.length) {
          const verdicts = support.map(v => typeof v === 'number'
            ? { supported: v, contradicted: 1 - v, not_shown: 0, not_checkable: 0 } : v);
          for (const claim of claims) {
            const mine = pairs.map((p, i) => ({ ...p, v: verdicts[i]! })).filter(p => p.claim === claim);
            if (!mine.length) continue;
            const top = (v: ClaimVerdict) => (Object.entries(v) as Array<[ClaimLabel, number]>).reduce((a, b) => b[1] > a[1] ? b : a)[0];
            // Any window that supports the claim settles it; otherwise the strongest contradiction decides.
            const sup = mine.reduce((a, b) => b.v.supported > a.v.supported ? b : a);
            const con = mine.reduce((a, b) => b.v.contradicted > a.v.contradicted ? b : a);
            const label: ClaimLabel = mine.some(m => top(m.v) === 'supported') ? 'supported'
              : top(con.v) === 'contradicted' && con.v.contradicted >= threshold ? 'contradicted'
              : mine.every(m => top(m.v) === 'not_checkable') ? 'not_checkable' : 'not_shown';
            const pick = label === 'contradicted' ? con : sup;
            scored.push({ claim, source: pick.source, support: pick.v.supported, label });
          }
          checker = 'scored';
        }
      } catch { /* the deterministic citation check still applies */ }
    }
  }
  const weakClaims = scored.filter(s => s.label ? s.label === 'contradicted' : s.support < threshold);
  const unsettledClaims = scored.filter(s => s.label === 'not_shown' || s.label === 'not_checkable');
  const parts: string[] = [];
  if (unsupported.length) {
    parts.push('These citations do not match the workspace or were never read in this run. Open the real source and cite it, or remove the claim:');
    for (const c of unsupported.slice(0, 8)) parts.push(`- ${c.kind} ${c.text}: ${!c.exists ? 'does not exist in the workspace' : 'not seen in any tool output'}`);
  }
  if (weakClaims.length) {
    parts.push('The claim checker found the code you read contradicts these claims. Re-read the cited lines and fix each claim in place:');
    for (const w of weakClaims.slice(0, 6)) parts.push(`- "${w.claim.slice(0, 220)}" (evidence ${w.source})`);
  }
  return { citations, unsupportedCitations: unsupported, scored, weakClaims, unsettledClaims, checker, ...(parts.length ? { steer: ['Evidence check:', ...parts].join('\n') } : {}) };
}

/** Clef decision model on Cloudflare Workers AI, used the way decision models are meant to be used:
 * structured state, one request per evidence window carrying many claims as typed `choice` questions,
 * and an explicit option for claims the excerpt does not cover, so silence is not read as contradiction. */
export const VERDICT_CRITERIA = {
  supported: 'The source code in state.source_code directly shows this claim is true.',
  contradicted: 'The source code in state.source_code shows this claim is false.',
  not_shown: 'The claim is about code, but this excerpt does not contain the code needed to decide it.',
  not_checkable: 'A summary, opinion, recommendation, or meta statement, not a factual assertion about code.',
} as const;

export function clefChecker(opts: { accountBase: string; apiKey: string; model?: string; timeoutMs?: number }): ClaimChecker {
  const model = opts.model ?? '@cf/cloudflare/clef-flash';
  const selector = model.replace(/^@cf\/cloudflare\//, '');
  return async (pairs, signal) => {
    // Group claims by evidence window: one request per window, up to 64 questions each.
    const groups = new Map<string, number[]>();
    pairs.forEach((p, i) => { const g = groups.get(p.document) ?? []; g.push(i); groups.set(p.document, g); });
    const out: ClaimVerdict[] = new Array(pairs.length);
    const jobs: Array<{ document: string; idx: number[] }> = [];
    for (const [document, idx] of groups) for (let k = 0; k < idx.length; k += 64) jobs.push({ document, idx: idx.slice(k, k + 64) });
    await Promise.all(jobs.map(async ({ document, idx }) => {
      const claims = Object.fromEntries(idx.map((i, n) => ['c' + n, pairs[i]!.claim]));
      const questions = Object.fromEntries(idx.map((_, n) => ['c' + n, { type: 'choice',
        instructions: `Judge claim state.claims.c${n} using only state.source_code. Bracketed values such as [= 600] are exact results computed by code.`,
        criteria: VERDICT_CRITERIA }]));
      const res = await fetch(`${opts.accountBase}/ai/run/${model}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: selector, state: { source_code: document.slice(0, 24000), claims }, questions }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(opts.timeoutMs ?? 30000)]) : AbortSignal.timeout(opts.timeoutMs ?? 30000),
      });
      if (!res.ok) throw new Error(`Clef HTTP ${res.status}`);
      const body = await res.json() as { result?: { answers?: Record<string, { probabilities?: Record<string, number> }> } };
      idx.forEach((i, n) => {
        const p = body.result?.answers?.['c' + n]?.probabilities;
        if (!p || !Object.keys(VERDICT_CRITERIA).every(k => Number.isFinite(p[k]))) throw new Error('Invalid Clef response');
        out[i] = { supported: p.supported!, contradicted: p.contradicted!, not_shown: p.not_shown!, not_checkable: p.not_checkable! };
      });
    }));
    return out;
  };
}
