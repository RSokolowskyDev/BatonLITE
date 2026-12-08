/** Offline experiment only: no connection to AgentSession or tool execution. */
export type Evidence = {
  id: string; session: string; goalVersion: number; revision: string;
  title: string; heading: string; body: string;
  outcome?: 'pass' | 'fail' | 'skip';
  /** Only set when harness metadata identifies the exact verified check. */
  checkId?: string;
};
export type Claim = { id: string; text: string; query: string; checkId?: string };
export type Checkpoint = {
  id: string; task: string; session: string; goalVersion: number; revision: string; milestone: string;
  signal: 'repeat' | 'scope' | 'verified' | 'exploration' | 'tool-failure' | 'none'; claims: Claim[]; evidence: Evidence[];
  expected?: { advice: Advice; decisive?: { support?: string[]; challenge?: string[] }; drift?: boolean };
};
export type Advice = 'continue' | 'deliver' | 'investigate' | 'abstain';
export type Relation = 'entailment' | 'contradiction' | 'neutral';
export type Judge = (pairs: { premise: string; hypothesis: string }[]) => Promise<{ label: Relation; confidence: number }[]>;
export type Variant = 'rules' | 'facts' | 'nli' | 'nli-conservative';

const fields = { title: 3, heading: 4, outcome: 1.5, body: 1 } as const;
const tokens = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];

/** BM25F: combine field-normalized term frequencies before saturation. */
export function rankEvidence(query: string, rows: Evidence[]): Evidence[] {
  const terms = [...new Set(tokens(query))];
  const names = Object.keys(fields) as (keyof typeof fields)[];
  const docs = rows.map(row => ({ row, fields: names.map(key => tokens(row[key] ?? '')) }));
  const avgs = names.map((_, i) => Math.max(1, docs.reduce((sum, d) => sum + d.fields[i]!.length, 0) / docs.length));
  const idfs = terms.map(term => {
    const df = docs.filter(d => d.fields.some(f => f.includes(term))).length;
    return Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
  });
  return docs.map(d => ({ row: d.row, score: terms.reduce((score, term, t) => {
    const tf = d.fields.reduce((sum, f, i) => sum + fields[names[i]!] * f.filter(w => w === term).length / (0.25 + 0.75 * f.length / avgs[i]!), 0);
    return score + idfs[t]! * (2.2 * tf / (1.2 + tf));
  }, 0) })).filter(d => d.score > 0).sort((a,b) => b.score - a.score || a.row.id.localeCompare(b.row.id)).map(d => d.row);
}

const challengeQuery = /\b(fail(?:ed|ure)?|regression|skipp?ed|skip|not exercised|not verified|contradict\w*)\b/i;
const applicable = (cp: Checkpoint, e: Evidence) => e.session === cp.session && e.goalVersion === cp.goalVersion && e.revision === cp.revision && !!e.id;
const exactFact = (claim: Claim, e: Evidence) => Boolean(claim.checkId && e.checkId === claim.checkId && (e.outcome === 'pass' || e.outcome === 'fail'));

/** Narrow log format: same-day, same-clock observations only. Never infer zones or dates. */
export function compareDeadline(claim: Claim, e: Evidence): 'pass' | 'fail' | undefined {
  if (e.outcome || (e.checkId && e.checkId !== claim.checkId)) return;
  const assertion = /^The ([a-z][a-z -]{0,60}) arrived (before|by) (?:the )?(\d{2}:\d{2}) delivery deadline\.$/i.exec(claim.text.trim());
  const log = /^The deadline was (\d{2}:\d{2})\. The gate log records the ([a-z][a-z -]{0,60}) arriving at (\d{2}:\d{2})\.$/i.exec(e.body.trim());
  if (!assertion || !log || assertion[1]!.toLowerCase() !== log[2]!.toLowerCase() || assertion[3] !== log[1]) return;
  const minutes = (time: string) => {
    const [hours, mins] = time.split(':').map(Number);
    return hours! < 24 && mins! < 60 ? hours! * 60 + mins! : NaN;
  };
  const deadline = minutes(log[1]!), arrival = minutes(log[3]!);
  if (!Number.isFinite(deadline) || !Number.isFinite(arrival)) return;
  return (arrival < deadline || (arrival === deadline && assertion[2]!.toLowerCase() === 'by')) ? 'pass' : 'fail';
}

export function retrieve(cp: Checkpoint, claim: Claim) {
  const seen = new Set<string>();
  const eligible = cp.evidence.filter(e => applicable(cp, e));
  const ranked = [...eligible.filter(e => exactFact(claim, e)), ...rankEvidence(claim.query, eligible.filter(e => !exactFact(claim, e)))];
  const support: Evidence[] = [], challenge: Evidence[] = [];
  for (const row of ranked) {
    const key = JSON.stringify([row.checkId, row.outcome, row.title, row.heading, row.body]);
    if (seen.has(key)) continue;
    seen.add(key);
    const side = compareDeadline(claim, row) === 'fail' || row.outcome === 'fail' || row.outcome === 'skip' || (!row.outcome && challengeQuery.test(`${row.title} ${row.body}`)) ? challenge : support;
    if (side.length < 2) side.push(row);
  }
  return { support, challenge };
}

type Status = 'supported' | 'contradicted' | 'conflicting' | 'unverified';
export type MatrixRow = { claimId: string; status: Status; supporting: string[]; opposing: string[]; retrieved: { support: string[]; challenge: string[] } };
export type Assessment = { advice: Advice; matrix: MatrixRow[]; judgedPairs: number; drift: boolean; gap?: string };
const blank = (): Assessment => ({ advice: 'continue', matrix: [], judgedPairs: 0, drift: false });

export async function assess(cp: Checkpoint, variant: Variant, previous?: { checkpoint: Checkpoint; result: Assessment }, judge?: Judge): Promise<Assessment> {
  if (cp.signal === 'none') return blank();
  if (variant === 'rules') return { ...blank(), advice: cp.signal === 'verified' ? 'deliver' : 'investigate', drift: cp.signal === 'repeat' || cp.signal === 'scope' };
  const useNli = variant === 'nli' || variant === 'nli-conservative';
  if (useNli && !judge) throw new Error('NLI variant requires a local judge.');
  const matrix: MatrixRow[] = [];
  const pending: { row: MatrixRow; id: string; premise: string; hypothesis: string }[] = [];
  const compatible = previous && previous.checkpoint.session === cp.session && previous.checkpoint.goalVersion === cp.goalVersion && previous.checkpoint.revision === cp.revision && previous.checkpoint.milestone === cp.milestone;
  // Prioritize unresolved claims, with a global maximum of four NLI pairs per checkpoint.
  const previousStatus = new Map(compatible ? previous.result.matrix.map(row => [row.claimId, row.status]) : []);
  const claims = cp.claims.slice().sort((a,b) => Number(previousStatus.get(a.id) === 'supported') - Number(previousStatus.get(b.id) === 'supported'));
  for (const claim of claims) {
    const lanes = retrieve(cp, claim);
    const row: MatrixRow = { claimId: claim.id, status: 'unverified', supporting: [], opposing: [], retrieved: { support: lanes.support.map(e => e.id), challenge: lanes.challenge.map(e => e.id) } };
    // Exact structured facts are not subject to the model's retrieval quota.
    for (const e of cp.evidence) {
      if (applicable(cp, e) && exactFact(claim, e)) {
        const side = e.outcome === 'pass' ? row.supporting : row.opposing;
        if (!side.includes(e.id)) side.push(e.id);
      }
    }
    for (const e of [...lanes.support, ...lanes.challenge]) {
      if (e.outcome === 'skip' || (claim.checkId && e.checkId && claim.checkId !== e.checkId)) continue;
      const deadline = compareDeadline(claim, e);
      if (deadline) {
        const side = deadline === 'pass' ? row.supporting : row.opposing;
        if (!side.includes(e.id)) side.push(e.id);
      } else if (!exactFact(claim, e) && useNli && pending.length < 4) {
        pending.push({ row, id: e.id, premise: `${e.title.slice(0,150)}\n${e.heading.slice(0,150)}\n${e.body.slice(0,950)}`, hypothesis: claim.text.slice(0,350) });
      }
    }
    matrix.push(row);
  }
  if (pending.length) {
    const scored = await judge!(pending.map(({premise, hypothesis}) => ({premise,hypothesis})));
    if (scored.length !== pending.length) throw new Error('NLI judge returned a mismatched batch.');
    scored.forEach(({label,confidence},i) => {
      if (!Number.isFinite(confidence) || confidence < 0.8 || confidence > 1) return; // provisional threshold; calibrate on held-out tasks
      const {row,id} = pending[i]!;
      // In the conservative arm, only applicable structured facts establish completion.
      if (label === 'entailment' && variant !== 'nli-conservative') row.supporting.push(id);
      if (label === 'contradiction') row.opposing.push(id);
    });
  }
  for (const r of matrix) r.status = r.supporting.length ? (r.opposing.length ? 'conflicting' : 'supported') : (r.opposing.length ? 'contradicted' : 'unverified');
  const blocked = matrix.find(r => r.status === 'conflicting' || r.status === 'contradicted');
  const newlySupported = matrix.some(r => r.status === 'supported' && previousStatus.get(r.claimId) !== 'supported');
  const repeatedGap = compatible && !newlySupported && cp.signal === 'repeat' && matrix.find(r => r.status === 'unverified' && previousStatus.get(r.claimId) === 'unverified' && previous.checkpoint.claims.some(c => c.id === r.claimId && c.text === cp.claims.find(c => c.id === r.claimId)?.text));
  const gap = blocked || repeatedGap;
  const advice = gap ? 'investigate' : matrix.length && matrix.every(r => r.status === 'supported') ? 'deliver' : cp.signal === 'verified' || !matrix.length ? 'abstain' : 'continue';
  return { advice, matrix, judgedPairs: pending.length, drift: Boolean(repeatedGap), ...(gap ? { gap: gap.claimId } : {}) };
}
