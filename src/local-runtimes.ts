// Starts a local model server (oMLX, LM Studio) on demand when one of its models is
// selected or used, and stops the ones it started when BatonLITE exits. Servers already running are left alone.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ProviderProfile } from './types.ts';
import os from 'node:os';
import path from 'node:path';

interface Runtime { name: string; health: string; bin: string; start: string[]; stop: string[] }

const RUNTIMES: Runtime[] = [
  { name: 'oMLX', health: 'http://127.0.0.1:8000/v1/models', bin: '/opt/homebrew/bin/omlx', start: ['start', '--no-wait'], stop: ['stop'] },
  { name: 'LM Studio', health: 'http://127.0.0.1:1234/v1/models', bin: path.join(os.homedir(), '.lmstudio/bin/lms'), start: ['server', 'start'], stop: ['server', 'stop'] },
];

const started: Runtime[] = [];
let shuttingDown = false;
let privateOmlx: { child: ChildProcess; dir: string } | undefined;

/** Only manage eviction/cache lifecycle on the instance with a private cache. */
export function managesModelResidency(provider: ProviderProfile): boolean {
  return provider.kind === 'local' && runtimeFor(provider.baseUrl)?.name === 'oMLX' &&
    privateOmlx?.child.exitCode === null && privateOmlx.child.signalCode === null;
}

export async function enforceSingleOmlxModel(provider: ProviderProfile, transport = fetch): Promise<boolean> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const headers = new Headers(provider.headers);
  if (provider.apiKey) headers.set('Authorization', `Bearer ${provider.apiKey}`);
  const request = (url: string, method = 'GET') => transport(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const status = async () => {
    const res = await request(`${base}/models/status`);
    if (!res.ok) throw new Error(`Could not check loaded oMLX models (HTTP ${res.status}).`);
    const data = await res.json();
    if (!Array.isArray(data.models) || data.models.some((m: any) => typeof m?.id !== 'string' || typeof m?.loaded !== 'boolean')) {
      throw new Error('oMLX did not return a usable model residency inventory.');
    }
    return data.models as { id: string; loaded: boolean; is_loading?: boolean }[];
  };
  const initial = await status();
  if (initial.some(m => m.is_loading)) throw new Error('An oMLX model is still loading. Retry after it finishes.');
  for (const model of initial.filter(m => m.loaded && m.id !== provider.model)) {
    const res = await request(`${base}/models/${encodeURIComponent(model.id)}/unload`, 'POST');
    if (!res.ok) throw new Error(`Could not unload ${model.id} (HTTP ${res.status}). No new model was loaded.`);
  }
  const final = initial.some(m => m.loaded && m.id !== provider.model) ? await status() : initial;
  if (final.some(m => m.is_loading || (m.loaded && m.id !== provider.model))) throw new Error('Previous oMLX model has not unloaded.');
  return final.some(m => m.loaded && m.id === provider.model);
}

// Seed only memory-related per-model tuning. Keep the private runtime's own
// auth, cache, memory guard and default-model selection.
export function seedPrivateOmlxModelSettings(source: string, destination: string): boolean {
  try {
    const profile = JSON.parse(readFileSync(source, 'utf8'));
    if (![1, 2, 3].includes(profile.version) || !profile.models || typeof profile.models !== 'object' || Array.isArray(profile.models)) return false;
    const models = Object.fromEntries(Object.entries(profile.models).flatMap(([id, value]) => {
      if (!value || typeof value !== 'object') return [];
      const settings = value as Record<string, unknown>;
      const selected = Object.fromEntries(Object.entries(settings).filter(([key, v]) => {
        if (['qwen4_ple_ssd_offload', 'moe_expert_offload_enabled'].includes(key)) return typeof v === 'boolean';
        if (key === 'moe_expert_offload_resident_fraction') return typeof v === 'number' && v >= 0 && v <= 1;
        if (key === 'max_context_window') return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
        return false;
      }));
      return Object.keys(selected).length ? [[id, selected]] : [];
    }));
    writeFileSync(destination, JSON.stringify({ version: profile.version, models }), { mode: 0o600, flag: 'wx' });
    return true;
  } catch { return false; }
}

export function privateOmlxMemoryArgs(totalBytes = os.totalmem()): string[] {
  const gib = totalBytes / 2 ** 30;
  return ["--memory-guard-gb", String(Math.max(1, Math.floor(gib - Math.max(3, gib * 0.125))))];
}

function startPrivateOmlx(rt: Runtime) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'baton-omlx-'));
  seedPrivateOmlxModelSettings(path.join(os.homedir(), '.omlx', 'model_settings.json'), path.join(dir, 'model_settings.json'));
  const child = spawn(rt.bin, ['serve', '--base-path', dir, '--host', '127.0.0.1', '--port', '8000',
    '--model-dir', process.env.BATON_OMLX_MODEL_DIR || path.join(os.homedir(), '.omlx', 'models'),
    ...privateOmlxMemoryArgs(), '--paged-ssd-cache-dir', path.join(dir, 'kv'), '--paged-ssd-cache-max-size', '2GB', '--hot-cache-max-size', '0', '--headless'], { stdio: 'ignore' });
  const entry = { child, dir };
  privateOmlx = entry;
  const cleanup = () => {
    if (privateOmlx === entry) privateOmlx = undefined;
    rmSync(dir, { recursive: true, force: true });
  };
  child.once('close', cleanup);
  child.on('error', () => { /* close also follows a spawn failure */ });
  return entry;
}

async function stopPrivateOmlx() {
  const entry = privateOmlx;
  if (!entry) return;
  await new Promise<void>(resolve => {
    entry.child.once('close', () => { clearTimeout(timer); resolve(); });
    const timer = setTimeout(() => entry.child.kill('SIGKILL'), 5000);
    entry.child.kill('SIGTERM');
  });
}


async function up(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    return (res.ok && Array.isArray((await res.json()).data)) || res.status === 401 || res.status === 403;
  } catch { return false; }
}

const inflight = new Map<string, Promise<boolean>>();

/** Which runtime serves this base URL (oMLX on :8000, LM Studio on :1234), if any. */
export function runtimeFor(baseUrl: string): Runtime | undefined {
  try {
    const u = new URL(baseUrl);
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return undefined;
    return RUNTIMES.find((rt) => new URL(rt.health).port === u.port);
  } catch { return undefined; }
}

/** Start the runtime behind baseUrl if it is down; resolves true once it answers. */
export function ensureRuntimeFor(baseUrl: string, log = console.log): Promise<boolean> {
  const rt = runtimeFor(baseUrl);
  if (!rt || process.env.BATON_MANAGE_LOCAL_RUNTIMES === '0') return Promise.resolve(true);
  if (shuttingDown) return Promise.resolve(false);
  const existing = inflight.get(rt.name);
  if (existing) return existing;
  const job = (async () => {
    if (await up(rt.health)) return true;
    if (shuttingDown || !existsSync(rt.bin)) return false;
    log(`${rt.name}: starting for selected model`);
    if (rt.name === 'oMLX' && process.env.BATON_PRIVATE_OMLX === '1') {
      const entry = startPrivateOmlx(rt);
      for (let i = 0; i < 60 && privateOmlx === entry; i++) {
        try {
          const health = await fetch(new URL('/health', rt.health), { signal: AbortSignal.timeout(1500), redirect: 'error' });
          if (health.ok && (await health.json()).pid === entry.child.pid && privateOmlx === entry) return true;
        } catch { /* still starting */ }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      await stopPrivateOmlx();
      return false;
    }
    const ok = await new Promise<boolean>((resolve) => execFile(rt.bin, rt.start, { timeout: 60_000 }, (err) => {
      if (err) { log(`${rt.name}: failed to start (${err.message})`); resolve(false); }
      else { if (!started.includes(rt)) started.push(rt); resolve(true); }
    }));
    if (!ok) return false;
    for (let i = 0; i < 60; i++) { if (await up(rt.health)) { log(`${rt.name}: ready`); return true; } await new Promise((r) => setTimeout(r, 500)); }
    return false;
  })().finally(() => inflight.delete(rt.name));
  inflight.set(rt.name, job);
  return job;
}

/** Providers started independently are not ours to unload or stop. */
function outgoingRuntimes(keepBaseUrl: string): Runtime[] {
  const keep = runtimeFor(keepBaseUrl);
  return started.filter(rt => rt !== keep);
}

export function hasOutgoingLocalRuntimes(keepBaseUrl: string): boolean {
  return outgoingRuntimes(keepBaseUrl).length > 0 || Boolean(privateOmlx && runtimeFor(keepBaseUrl)?.name !== 'oMLX');
}

function runRuntimeCommand(rt: Runtime, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(rt.bin, args, { timeout: 30_000 }, err => {
      if (err) reject(new Error(`${rt.name} could not release its models. Check the local runtime and retry switching.`));
      else resolve();
    });
  });
}

/** Release outgoing runtimes before the next provider is warmed. */
export async function releaseOutgoingLocalRuntimes(keepBaseUrl: string): Promise<void> {
  // Keep the private SSD cache across provider changes; evict just its model.
  if (privateOmlx && runtimeFor(keepBaseUrl)?.name !== 'oMLX') {
    await enforceSingleOmlxModel({ id: 'private', kind: 'local', name: 'oMLX', baseUrl: 'http://127.0.0.1:8000/v1', model: '', apiKey: '' });
  }
  for (const rt of outgoingRuntimes(keepBaseUrl)) {
    // LM Studio keeps loaded models in its app when just the API server stops.
    if (rt.name === 'LM Studio') await runRuntimeCommand(rt, ['unload', '--all']);
    await runRuntimeCommand(rt, rt.stop);
    started.splice(started.indexOf(rt), 1);
  }
}

export function stopLocalRuntimes(): void {
  for (const rt of started.splice(0)) {
    try { execFileSync(rt.bin, rt.stop, { timeout: 15_000, stdio: 'ignore' }); } catch { /* best effort */ }
  }
}

export async function shutdownLocalRuntimes() {
  shuttingDown = true;
  await stopPrivateOmlx();
  stopLocalRuntimes();
}

let hooked = false;
export function stopRuntimesOnExit(): void {
  if (hooked) return; hooked = true;
  process.on('exit', stopLocalRuntimes);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { void shutdownLocalRuntimes().finally(() => process.exit(0)); });
}

export type WarmResult = { ready: true; modelLoaded: boolean } | { ready: false; error: string };

/** Exercise the actual inference endpoint; /v1/models only proves the catalog is up. */
export async function probeLocalModel(provider: ProviderProfile, timeoutMs = 120_000): Promise<WarmResult> {
  const headers = new Headers(provider.headers);
  headers.set('Content-Type', 'application/json');
  if (provider.apiKey) headers.set('Authorization', `Bearer ${provider.apiKey}`);
  try {
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model: provider.model, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 1, stream: false }),
    });
    const data = await res.json().catch(err => {
      if (err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name)) throw err;
      return null;
    });
    if (res.ok && Array.isArray(data?.choices) && data.choices.length) return { ready: true, modelLoaded: true };
    const detail = [data?.error?.message, data?.detail, data?.message].find(value => typeof value === 'string')?.slice(0, 300);
    const hint = res.status === 507 ? ' Free memory or choose a smaller model.' : '';
    return { ready: false, error: `Could not load ${provider.model} (HTTP ${res.status}).${detail ? ' ' + detail : ''}${hint}` };
  } catch (err) {
    return { ready: false, error: err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name)
      ? `Timed out waiting for ${provider.model}. It may still be loading; try selecting it again shortly.`
      : `Lost contact with the local model server while loading ${provider.model}. Select the model again to retry.` };
  }
}
