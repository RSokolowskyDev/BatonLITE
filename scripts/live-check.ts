// Live end-to-end check against a real provider via the BatonLITE HTTP API.
// Usage: node scripts/live-check.ts <baseUrl> <providerId>
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const [base, providerId] = process.argv.slice(2);
const j = async (p: string, body?: unknown) => {
  const r = await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const t = await r.text();
  try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; }
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const ws = await mkdtemp(path.join(os.tmpdir(), 'baton-live-'));
for (let i = 1; i <= 6; i++) await writeFile(path.join(ws, `page${i}.md`), `# Page ${i}\n${'Website copy line.\n'.repeat(40)}`);

const created = await j('/api/sessions', { workspace: ws, goal: 'Interactive session' });
const sid = created.body.meta.sessionId; log('session', sid, 'workspace', ws);

async function waitIdle(label: string, timeoutMs = 240000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const s = await j(`/api/sessions/${sid}`);
    const st = s.body?.meta?.status;
    if (s.body && s.body.running === false && Date.now() - t0 > 2000) { log(label, 'status=', st, `(${Math.round((Date.now() - t0) / 1000)}s)`); return s.body; }
    await sleep(1500);
  }
  log(label, 'TIMEOUT'); return null;
}
const workers = async () => (await j(`/api/sessions/${sid}/workers`)).body;
const send = (message: string) => j(`/api/sessions/${sid}/message`, { message, providerId });

// 1. Delegation with a real model
log('STEP 1: delegate');
log(await send('Plan a small marketing website from the page*.md files. Use baton.spawn to delegate a subagent to summarise page1.md and page2.md (files scoped), then report what it found in two sentences.'));
await waitIdle('step1');
log('workers', JSON.stringify(await workers()).slice(0, 600));

// 2. Material change in new wording while a worker is live
log('STEP 2: add worker then material change');
const add = await j(`/api/sessions/${sid}/workers`, { action: 'add', task: 'Summarise page3.md through page6.md in detail, one paragraph each.', files: [3, 4, 5, 6].map(i => ({ path: `page${i}.md` })) });
log('add', add.status, JSON.stringify(add.body).slice(0, 300));
await sleep(1500);
log(await send('Let’s build a mobile app rather than the website.'));
await waitIdle('step2');
const w2 = await workers(); log('pool after material change', JSON.stringify(w2).slice(0, 800));

// 3. Stop a worker mid-action (resolve pause, add a worker, stop it quickly)
log('STEP 3: stop during active work');
log('resolve', (await j(`/api/sessions/${sid}/workers`, { action: 'resolve', reason: 'Goal is now the mobile app; stale website workers to be stopped.' })).status);
for (const w of (await workers()).workers ?? []) if (w.status !== 'stopped' && w.status !== 'failed') log('stop stale', w.id.slice(0, 8), (await j(`/api/sessions/${sid}/workers`, { action: 'stop', workerId: w.id })).status);
const add2 = await j(`/api/sessions/${sid}/workers`, { action: 'add', task: 'Read page1.md through page6.md and list mobile screens they suggest.', files: [1, 2, 3, 4, 5, 6].map(i => ({ path: `page${i}.md` })) });
const fresh = (add2.body.workers ?? []).find((w: { status: string }) => w.status === 'running' || w.status === 'idle');
log('fresh worker', fresh?.id?.slice(0, 8), fresh?.status);
await sleep(2500);
if (fresh) log('stop', JSON.stringify((await j(`/api/sessions/${sid}/workers`, { action: 'stop', workerId: fresh.id })).body).slice(0, 400));
await sleep(8000);

// 4. Routine continuation + main informed
log('STEP 4: routine continuation');
log(await send('Looks good, keep going. Briefly: what is the current goal and what happened to the stopped worker?'));
const fin = await waitIdle('step4');
console.log('---- events ----');
for (const e of fin?.events ?? []) console.log(e.seq, e.type, JSON.stringify(e.data).slice(0, 240));
console.log('---- ledger ----'); console.log(fin?.ledger);
const baton = (await j(`/api/sessions/${sid}/baton`)).body.current;
console.log('---- baton goal ----', baton?.foundation?.canonicalGoal);
console.log('---- baton ledger ----'); for (const i of baton?.ledger?.items ?? []) console.log(i.status, i.owner?.slice(0, 8), i.text.slice(0, 200));
