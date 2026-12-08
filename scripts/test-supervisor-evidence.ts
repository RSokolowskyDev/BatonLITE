import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assess, type Assessment, type Checkpoint, type Judge, type Variant } from '../src/supervisor-evidence.ts';

const args = process.argv.slice(2);
const verifier = args[0] === '--verifier' ? args.splice(0, 2)[1] : 'nli';
if (!verifier || !['nli', 'hhem', 'coreml', 'fever'].includes(verifier)) throw new Error('Unknown verifier');
const model = args[0] === '--model' ? args[1] : undefined;
if (args[0] === '--model') {
  if (!model) throw new Error('--model requires a local NLI model directory');
  args.splice(0, 2);
}
if (args.length > 1 || args.some(a => a.startsWith('--'))) throw new Error('Usage: node scripts/test-supervisor-evidence.ts [--verifier nli|hhem|coreml|fever] [--model DIR] [checkpoints.json]');
const path = args[0] ?? new URL('../tests/fixtures/supervisor-checkpoints.json', import.meta.url);
const cases = JSON.parse(await readFile(path, 'utf8')) as Checkpoint[];
const child = model ? spawn(process.env.BATON_NLI_PYTHON ?? 'python3', ['-u', fileURLToPath(new URL(verifier === 'nli' ? './supervisor-mini.py' : './supervisor-verifier.py', import.meta.url)), model, verifier], {stdio:['pipe','pipe','inherit']}) : undefined;
let workerError: Error | undefined;
child?.on('error', err => { workerError = err; });
child?.stdin.on('error', err => { workerError = err; });
const lines = child ? createInterface({ input: child.stdout }) : undefined;
const responses = lines?.[Symbol.asyncIterator]();
const judge: Judge | undefined = child && responses ? async pairs => {
  child.stdin.write(JSON.stringify(pairs) + '\n');
  const {value, done} = await responses.next();
  if (done) throw workerError ?? new Error('NLI worker exited without a result.');
  const data = JSON.parse(value);
  if (!Array.isArray(data)) throw new Error(data.error ?? 'Invalid NLI worker response');
  return data;
} : undefined;

try {
  const variants: Variant[] = judge ? ['rules','facts','nli','nli-conservative'] : ['rules','facts'];
  const reports = [];
  for (const variant of variants) {
    const previous = new Map<string, { checkpoint: Checkpoint; result: Assessment }>();
    const rows = [];
    const metrics = { labeled: 0, correct: 0, falseReady: 0, missedDrift: 0, falseAlarms: 0, abstentions: 0, supportFound: 0, supportTotal: 0, challengeFound: 0, challengeTotal: 0 };
    for (const cp of cases) {
      const t = performance.now();
      const result = await assess(cp, variant, previous.get(cp.session), judge);
      if (cp.signal !== 'none') previous.set(cp.session, {checkpoint: cp,result});
      rows.push({ id: cp.id, task: cp.task, expected: cp.expected, elapsedMs: +(performance.now()-t).toFixed(2), ...result });
      if (result.advice === 'abstain') metrics.abstentions++;
      if (!cp.expected) continue;
      metrics.labeled++;
      if (result.advice === cp.expected.advice) metrics.correct++;
      if (result.advice === 'deliver' && cp.expected.advice !== 'deliver') metrics.falseReady++;
      if (cp.expected.drift === true && !result.drift) metrics.missedDrift++;
      if (cp.expected.drift === false && result.drift) metrics.falseAlarms++;
      for (const lane of ['support','challenge'] as const) {
        const ids = cp.expected.decisive?.[lane] ?? [];
        metrics[`${lane}Total`] += ids.length;
        metrics[`${lane}Found`] += ids.filter(id => result.matrix.some(r => r.retrieved[lane].includes(id))).length;
      }
    }
    reports.push({ variant, metrics, rows });
  }
  console.log(JSON.stringify({ reports, note: judge ? 'Latency includes first-call worker initialization; no process memory sampled.' : 'NLI not run: pass --model DIR to enable it.' }, null, 2));
} finally {
  lines?.close();
  child?.stdin.end();
  child?.kill();
}
