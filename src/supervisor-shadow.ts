import { execFile } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assess, type Assessment, type Checkpoint, type Evidence, type Judge } from './supervisor-evidence.ts';

import { milestoneClaim, supervisorClaims } from './supervisor-claims.ts';

const worker = fileURLToPath(new URL('../scripts/supervisor-mini.py', import.meta.url));
const stop = new Set('the not was were if and for that this from with are can try you its'.split(' '));
const digest = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.filter(t => t.length > 2 && !stop.has(t)).slice(0, 32).join(' ') || text;

export function localShadowJudge(model: string, python: string): Judge {
  return pairs => new Promise((resolve, reject) => {
    const child = execFile(python, [worker, path.resolve(model)], { timeout: 5000, maxBuffer: 65536, killSignal: 'SIGKILL', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }, (err, stdout) => {
      if (err) return reject(new Error('Local MiniLM unavailable or timed out'));
      try {
        const result = JSON.parse(stdout);
        if (!Array.isArray(result) || result.length !== pairs.length || !result.every(r => r && ['entailment', 'neutral', 'contradiction'].includes(r.label) && Number.isFinite(r.confidence))) throw new Error();
        resolve(result);
      } catch { reject(new Error('Invalid local MiniLM response')); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(pairs) + '\n');
  });
}

// Across sessions, drop overlapping probes rather than queue background inference.
let modelBusy = false;
export function supervisorGuidance(result: Assessment): string | undefined {
  if (result.advice !== 'investigate') return;
  return result.drift
    ? 'Task supervisor: the same evidence gap is recurring. Try a different read-only evidence source if allowed, or report the gap. Do not repeat the same action just to gather more evidence.'
    : 'Task supervisor: evidence may contradict the current milestone. Review the relevant observations before claiming it is complete; if verification is not permitted, report the uncertainty.';
}

export class ShadowSupervisor {
  private readonly options: { session: string; dir: string; judge?: Judge };
  private evidence: Evidence[] = [];
  private epoch = 0;
  private lastStep = 0;
  private busy = false;
  private previous?: { checkpoint: Checkpoint; result: Assessment };
  private previousFacts?: { checkpoint: Checkpoint; result: Assessment };
  private lastSignalKey = '';

  constructor(options: { session: string; dir: string; judge?: Judge }) { this.options = options; }

  observe(input: { id: string; goalVersion: number; action: string; output: string; changed: boolean; outcome?: Evidence['outcome']; checkId?: string }) {
    if (input.changed) { this.epoch++; this.evidence = []; }
    this.evidence.push({ id: input.id, session: this.options.session, goalVersion: input.goalVersion, revision: String(this.epoch), title: input.action.slice(0, 160), heading: input.action.slice(0, 160), body: input.output.slice(0, 1200), outcome: input.outcome, checkId: input.checkId });
    if (this.evidence.length > 24) this.evidence.shift();
  }

  checkpoint(input: { step: number; goalVersion: number; milestone: string; claim: string; request?: string; signal: Checkpoint['signal']; active?: boolean }) {
    if (this.busy || input.signal === 'none' || !this.evidence.length || (this.lastStep && input.step - this.lastStep < 4)) return;
    const extracted = input.request ? supervisorClaims(input.request) : [];
    const fallback = milestoneClaim(input.claim);
    const claims = extracted.length ? extracted : fallback ? [fallback] : [];
    if (!claims.length) return;
    const signalKey = JSON.stringify([input.goalVersion, input.milestone, this.epoch, input.signal, claims,
      this.evidence.slice(-2).map(e => [e.title, e.body, e.outcome, e.checkId])]);
    if (signalKey === this.lastSignalKey) return;
    this.lastSignalKey = signalKey;
    this.lastStep = input.step;
    const cp: Checkpoint = { id: this.evidence.at(-1)!.id, task: input.milestone, session: this.options.session, goalVersion: input.goalVersion, revision: String(this.epoch), milestone: input.milestone, signal: input.signal, claims: claims.map((text, i) => ({ id: `${input.milestone}:${i}`, text, query: digest(text) })), evidence: this.evidence.slice() };
    this.busy = true;
    const review = this.record(cp, input.step, input.active ? 'active' : 'shadow').finally(() => { this.busy = false; });
    if (input.active) return review;
  }

  private async record(cp: Checkpoint, step: number, mode: 'active' | 'shadow') {
    const start = performance.now();
    let fallback: string | undefined;
    try {
      const facts = await assess(cp, 'facts', this.previousFacts);
      let result = facts;
      if (this.options.judge && !modelBusy) {
        modelBusy = true;
        try { result = await assess(cp, 'nli-conservative', this.previous, this.options.judge); }
        catch { fallback = 'judge-unavailable'; }
        finally { modelBusy = false; }
      } else fallback = this.options.judge ? 'judge-busy' : 'judge-not-configured';
      this.previous = { checkpoint: cp, result };
      this.previousFacts = { checkpoint: cp, result: facts };
      // Sidecar only: not replayed into the conversation or checkpoint.
      await appendFile(path.join(this.options.dir, 'supervisor-shadow.jsonl'), JSON.stringify({ ts: new Date().toISOString(), step, mode,
        checkpointId: cp.id, milestone: cp.milestone, goalVersion: cp.goalVersion, evidenceEpoch: cp.revision, signal: cp.signal,
        claims: cp.claims, evidenceIds: cp.evidence.map(e => e.id), facts, result, fallback, elapsedMs: +(performance.now() - start).toFixed(2) }) + '\n', { mode: 0o600 }).catch(() => {});
      return result;
    } catch { /* instrumentation cannot affect the task */ }
  }
}
