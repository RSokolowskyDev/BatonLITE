import { assignPromptCache, summarizePromptCache } from './prompt-cache.ts';
import { parseChatImages } from './chat-images.ts';
import { BatonState } from './baton-state.ts';
import { ensureRuntimeFor, hasOutgoingLocalRuntimes, releaseOutgoingLocalRuntimes, probeLocalModel, runtimeFor, stopRuntimesOnExit, shutdownLocalRuntimes, managesModelResidency, enforceSingleOmlxModel, type WarmResult } from './local-runtimes.ts';
import { getSystemMemoryInfo, inspectLmStudioModel, listOmlxProfiles } from './lm-studio.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGoogleSubscription } from './subscriptions.ts';
import { AccountConnections } from './accounts.ts';
import { CLAIM_CHECKERS, evidenceReviewSettings } from './evidence-check.ts';
import { AgentSession, type UiEventPayload } from './agent-loop.ts';
import { getBatonHome, loadConfig, saveConfig } from './config.ts';
import { LlmClient } from './llm-client.ts';
import { ConversationLogger } from './logger.ts';
import { defaultProviderId, isNvidiaHostedEndpoint, listProviders, parseProfile, providerCatalog, testNvidiaChat } from './providers.ts';
import { TaskLedger } from './progress-ledger.ts';
import { SandboxRunner } from './sandbox.ts';
import { ResourcePoolScheduler } from './subagents.ts';
import type { BatonConfig, ChatMessage } from './types.ts';
import { WorkerPool, type PoolConfig } from './worker-pool.ts';

import { artifactDocument, readArtifact } from './visual-artifacts.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/favicon.png', ['favicon.png', 'image/png']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
  ['/', ['index.html', 'text/html']],
  ["/mockup/mermaid.min.js", ["mockup/mermaid.min.js", "text/javascript"]],
  ["/mockup.html", ["mockup.html", "text/html"]],

  ['/app.css', ['app.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
]);

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += c.length;
    if (bytes > 13 * 1024 * 1024) throw new Error('Request body is too large.');
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const runFile = promisify(execFile);
// Open the native panel directly; no Finder launch or Apple Events round trip.
const chooseFolderScript = `
ObjC.import('AppKit');
function run() {
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const panel = $.NSOpenPanel.openPanel;
  panel.setCanChooseDirectories(true);
  panel.setCanChooseFiles(false);
  panel.setAllowsMultipleSelection(false);
  panel.setTitle('Choose a workspace for BatonLITE');
  app.activateIgnoringOtherApps(true);
  if (panel.runModal !== $.NSModalResponseOK) return '';
  return ObjC.unwrap(panel.URL.path);
}`;

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

type RuntimeHooks = {
  ensureRuntimeFor: typeof ensureRuntimeFor;
  hasOutgoingLocalRuntimes: typeof hasOutgoingLocalRuntimes;
  releaseOutgoingLocalRuntimes: typeof releaseOutgoingLocalRuntimes;
  probeLocalModel: typeof probeLocalModel;
  managesModelResidency?: typeof managesModelResidency;
  enforceSingleOmlxModel?: typeof enforceSingleOmlxModel;
};

export async function startBatonServer(overrides?: Partial<BatonConfig>, runtimes: RuntimeHooks = {
  ensureRuntimeFor, hasOutgoingLocalRuntimes, releaseOutgoingLocalRuntimes, probeLocalModel,
  managesModelResidency, enforceSingleOmlxModel,
}): Promise<{
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}> {
  let config = { ...(await loadConfig()), ...(overrides ?? {}) };
  const home = getBatonHome();
  const google = await loadGoogleSubscription(home).catch(() => undefined);
  const accounts = new AccountConnections(home, new Set(['openai-codex', 'anthropic', 'xai', 'github-copilot']), undefined, google);
  const extraProfiles = async (refreshAccounts = false) => {
    const [acct, omlx] = await Promise.all([
      accounts.profiles(refreshAccounts).catch(() => []),
      overrides?.provider ? Promise.resolve([]) : listOmlxProfiles().catch(() => []),
    ]);
    return [...omlx, ...acct];
  };
  const isDynamicExtra = (id: unknown) => typeof id === 'string' && (id.startsWith('account-') || id.startsWith('omlx-'));
  const resolveProvider = async (id: unknown) => {
    const resolved = id === 'primary' || id == null ? defaultProviderId(config, []) : id;
    return listProviders(config, isDynamicExtra(resolved) ? await extraProfiles() : []).find(p => p.id === resolved);
  };
  let configWrite = Promise.resolve();
  const llm = new LlmClient(opts => accounts.stream(opts));
  const logger = new ConversationLogger(config.logRoot);
  const sandbox = new SandboxRunner();
  const scheduler = new ResourcePoolScheduler(config.totalConcurrentContextBudget);
  const poolConfig: PoolConfig = {
    totalBudget: Math.max(4096, config.totalConcurrentContextBudget),
    workerReserve: Math.max(0, config.subagentCeiling ?? 4096),
    // High safety guard against runaway spawn loops; ResourcePoolScheduler bounds concurrency by token budget.
    maxConcurrentWorkers: 32,
    mainReserve: Math.max(0, config.mainMaxTokens ?? 0),
    weightPerWorker: 1,
  };

  const startingTurns = new Set<string>();
  const activeSessions = new Map<string, AgentSession>();
  const approvalSessionMap = new Map<string, string>();
  const sseClients = new Set<http.ServerResponse>();
  let choosingWorkspace = false;
  let localAdmission = false;
  let switching: { id: string; job: Promise<WarmResult> } | undefined;
  let switchQueue: Promise<unknown> = Promise.resolve();
  const hasActiveWork = () => localAdmission || startingTurns.size > 0 || [...activeSessions.values()].some(session =>
    session.running || session.workerPool.getWorkers().some(worker => session.workerPool.isInFlight(worker.id)));
  function switchProvider(provider: NonNullable<Awaited<ReturnType<typeof resolveProvider>>>): Promise<WarmResult> {
    if (switching?.id === provider.id) return switching.job;
    const job: Promise<WarmResult> = switchQueue.then(async (): Promise<WarmResult> => {
      const deadline = Date.now() + 120_000;
      // New turns are gated during this hand-off; running turns and workers can drain.
      while (switching?.job === job && (runtimes.hasOutgoingLocalRuntimes(provider.baseUrl) || runtimes.managesModelResidency?.(provider) || localAdmission) && hasActiveWork()) {
        if (Date.now() >= deadline) return { ready: false, error: 'Local work is still running. Wait for it to finish or stop it, then select the provider again.' };
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (switching?.job !== job) return { ready: false, error: 'A newer provider was selected.' };
      try {
        await runtimes.releaseOutgoingLocalRuntimes(provider.baseUrl);
        if (switching?.job !== job) return { ready: false, error: 'A newer provider was selected.' };
        if (provider.kind !== 'local') return { ready: true, modelLoaded: false };
        if (!(await runtimes.ensureRuntimeFor(provider.baseUrl))) {
          return { ready: false, error: `${runtimeFor(provider.baseUrl)?.name ?? 'The local server'} did not become ready.` };
        }
        if (switching?.job !== job) return { ready: false, error: 'A newer provider was selected.' };
        if (runtimes.managesModelResidency?.(provider) && await runtimes.enforceSingleOmlxModel?.(provider)) {
          return { ready: true, modelLoaded: true };
        }
        return await runtimes.probeLocalModel(provider);
      } catch (err) {
        return { ready: false, error: err instanceof Error ? err.message : 'Could not switch providers.' };
      }
    }).finally(() => { if (switching?.job === job) switching = undefined; });
    switching = { id: provider.id, job };
    switchQueue = job;
    return job;
  }
  // Allow more time for the browser to launch than for an ordinary tab reload.
  const idleExit = process.env.BATON_EXIT_WHEN_IDLE === '1';
  const configuredGrace = Number(process.env.BATON_IDLE_GRACE_MS);
  const idleGraceMs = Number.isFinite(configuredGrace) && configuredGrace > 0 ? configuredGrace : 5000;
  let idleTimer: NodeJS.Timeout | undefined;
  let shuttingDown = false;
  const armIdleExit = (grace = idleGraceMs) => {
    clearTimeout(idleTimer);
    if (!idleExit || shuttingDown || sseClients.size) return;
    idleTimer = setTimeout(() => {
      if (sseClients.size) return;
      shuttingDown = true;
      console.log('No open tabs; shutting down.');
      // A running turn (or one waiting for approval) cannot keep oMLX alive indefinitely.
      for (const session of activeSessions.values()) {
        session.abort();
        session.workerPool.pause('Last BatonLITE tab closed.');
        for (const worker of session.workerPool.getWorkers()) {
          if (session.workerPool.isInFlight(worker.id)) session.workerPool.stop(worker.id, 'Last BatonLITE tab closed.');
        }
      }
      const drain = async () => {
        const deadline = Date.now() + 2000;
        while (hasActiveWork() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      };
      void Promise.all([shutdownLocalRuntimes(), drain()]).finally(() => process.exit(0));
    }, grace);
  };

  const emitUi = (ev: UiEventPayload) => {
    if (ev.type === 'approval_request') {
      approvalSessionMap.set(ev.approvalId, ev.sessionId);
    } else if (ev.type === 'turn_done') {
      for (const [id, sid] of approvalSessionMap) if (sid === ev.sessionId) approvalSessionMap.delete(id);
    }
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of sseClients) {
      client.write(line);
    }
  };

  const resuming = new Map<string, Promise<AgentSession | null>>();

  function getOrResumeSession(sessionId: string): Promise<AgentSession | null> {
    const pending = resuming.get(sessionId);
    if (pending) return pending;
    const result = resumeSession(sessionId).finally(() => resuming.delete(sessionId));
    resuming.set(sessionId, result);
    return result;
  }

  async function resumeSession(sessionId: string): Promise<AgentSession | null> {
    const existing = activeSessions.get(sessionId);
    if (existing) return existing;

    const resumed = await logger.resumeSession(sessionId);
    if (!resumed) return null;

    const sess = new AgentSession({
      sessionId,
      sessionDir: resumed.dir,
      meta: resumed.meta,
      ledger: resumed.ledger,
      config: { ...config, provider: (await resolveProvider(resumed.meta.providerId)) ?? config.provider },
      llm,
      logger,
      sandbox,
      scheduler,
      emitUi,
      initialStateSummary: resumed.lastStateSummary,
      initialGuideBlock: resumed.lastGuideBlock,
      initialSeq: Math.max(0, resumed.events.at(-1)?.seq ?? 0),
      baton: (await BatonState.load(resumed.dir)) ?? undefined,
      workerPool: new WorkerPool(poolConfig, scheduler),
      initialTurns: [...(resumed.resetLiveTurns ?? []), ...resumed.postResetEvents.slice(-24).flatMap((ev, idx, arr): ChatMessage[] => {
        if (ev.type === 'user_message') {
          return [{ role: 'user', content: String(ev.data.contextContent ?? ev.data.content ?? '') }];
        }
        if (ev.type === 'assistant_message') {
          let content = String(ev.data.contextContent ?? ev.data.content ?? '');
          const tcs = Array.isArray(ev.data.toolCalls) ? (ev.data.toolCalls as Array<{ name?: string; arguments?: unknown }>) : [];
          if (!content && tcs.length > 0) {
            content = tcs.map((tc) => `[tool ${tc.name ?? 'unknown'}(${JSON.stringify(tc.arguments ?? {})})]`).join('\n');
          }
          const next = arr[idx + 1];
          if (next?.type === 'final' && tcs.length === 0 && !content.trimStart().startsWith('```')) {
            return [];
          }
          return content ? [{ role: 'assistant', content }] : [];
        }
        if (ev.type === 'final') return [{ role: 'assistant', content: String(ev.data.text ?? '') }];
        if (ev.type === 'code_exec') return [{ role: 'user', content: `exit=${ev.data.exitCode}\n${ev.data.preview ?? ''}` }];
        return [];
      })],
    });
    const legacyOriginal = resumed.events.find(event => event.type === 'user_message')?.data.content;
    if (!sess.baton && typeof legacyOriginal === 'string') await sess.initializeBaton(legacyOriginal);
    activeSessions.set(sessionId, sess);
    return sess;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (pathname.startsWith('/api/') && (
        (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host ?? '')) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) ||
        (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)
      )) {
        sendJson(res, 403, { error: 'Cross-origin API requests are not allowed.' });
        return;
      }

      if (shuttingDown) { sendJson(res, 503, { error: 'BatonLITE is shutting down.' }); return; }

      const asset = assets.get(pathname);
      if (req.method === 'GET' && asset) {
        const body = await readFile(path.resolve(__dirname, '../public', asset[0]!));
        res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
        res.end(body);
        return;
      }

      const warm = pathname.match(/^\/api\/providers\/([^/]+)\/warm$/);
      if (req.method === 'POST' && warm) {
        const provider = await resolveProvider(decodeURIComponent(warm[1]!));
        if (!provider) { sendJson(res, 404, { error: 'Unknown provider.' }); return; }
        const result = await switchProvider(provider);
        sendJson(res, result.ready ? 200 : 503, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/workspace/validate') {
        const body = await readJsonBody(req);
        const requested = body.path;
        if (typeof requested !== 'string' || !path.isAbsolute(requested) || requested.includes('\0') || requested.length > 4096) {
          sendJson(res, 400, { error: 'Provide an absolute folder path.' });
          return;
        }
        const folder = path.resolve(requested);
        const info = await stat(folder).catch(() => undefined);
        if (!info?.isDirectory()) {
          sendJson(res, 400, { error: 'That path is not an accessible folder.' });
          return;
        }
        sendJson(res, 200, { path: folder });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/workspace/choose') {
        if (process.platform !== 'darwin') {
          sendJson(res, 501, { error: 'Native folder browsing is available on macOS. Choose an existing workspace instead.' });
          return;
        }
        if (choosingWorkspace) {
          sendJson(res, 409, { error: 'A folder picker is already open.' });
          return;
        }
        choosingWorkspace = true;
        try {
          const { stdout } = await runFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', chooseFolderScript], { timeout: 300_000 });
          const chosen = stdout.replace(/\n$/, '');
          sendJson(res, 200, { path: chosen ? path.normalize(chosen).replace(/\/$/, '') || '/' : null });
        } catch {
          sendJson(res, 503, { error: 'Could not open or complete the macOS folder picker. Try Browse again or choose an existing workspace.' });
        } finally { choosingWorkspace = false; }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, appRoot: path.dirname(__dirname), model: config.provider.model, scheduler: scheduler.getStatus() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/config') {
        const mem = await getSystemMemoryInfo().catch(() => undefined);
        sendJson(res, 200, {
          ...providerCatalog(config, await extraProfiles(url.searchParams.get('refreshModels') === '1')),
          ...evidenceReviewSettings(config),
          sandboxPolicy: config.sandboxPolicy,
          maxLocalContextLimit: config.maxLocalContextLimit ?? 32768,
          dynamicMainContext: config.dynamicMainContext !== false,
          systemMemory: mem ? {
            totalGb: Number((mem.totalBytes / 1024 ** 3).toFixed(1)),
            availableGb: Number((mem.availableBytes / 1024 ** 3).toFixed(1)),
          } : undefined,
          workspace: process.cwd(),
        });
        return;
      }

      if (req.method === 'PATCH' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const allowedPolicies = new Set(['workspace-read', 'workspace-write', 'unrestricted']);
        if (body.sandboxPolicy !== undefined && (typeof body.sandboxPolicy !== 'string' || !allowedPolicies.has(body.sandboxPolicy))) {
          sendJson(res, 400, { error: 'Invalid sandboxPolicy.' });
          return;
        }
        if (body.dynamicMainContext !== undefined && typeof body.dynamicMainContext !== 'boolean') {
          sendJson(res, 400, { error: 'dynamicMainContext must be boolean.' });
          return;
        }
        const claimChecker = CLAIM_CHECKERS.find(mode => mode === body.claimChecker);
        if (body.claimChecker !== undefined && claimChecker === undefined) {
          sendJson(res, 400, { error: 'Invalid claimChecker. Choose clef-flash, clef, or none.' });
          return;
        }
        const saved = configWrite.then(async () => {
          const next: BatonConfig = {
            ...config,
            ...(claimChecker === undefined ? {} : { claimChecker }),
            ...(typeof body.sandboxPolicy === 'string' ? { sandboxPolicy: body.sandboxPolicy as BatonConfig['sandboxPolicy'] } : {}),
            ...(typeof body.dynamicMainContext === 'boolean' ? { dynamicMainContext: body.dynamicMainContext } : {}),
          };
          await saveConfig(next);
          config = next;
        });
        configWrite = saved.catch(() => {});
        await saved;
        sendJson(res, 200, {
          ...evidenceReviewSettings(config),
          sandboxPolicy: config.sandboxPolicy,
          dynamicMainContext: config.dynamicMainContext !== false,
        });
        return;
      }

      if (pathname === '/api/instructions') {
        const maxLength = 2000;
        if (req.method === 'GET') {
          sendJson(res, 200, { text: config.customInstructions ?? '', maxLength });
          return;
        }
        if (req.method === 'PUT') {
          const { text } = await readJsonBody(req);
          if (typeof text !== 'string' || text.length > maxLength) {
            sendJson(res, 400, { error: 'Instructions must be text up to 2000 characters.' });
            return;
          }
          const saved = configWrite.then(async () => {
            const next = { ...config, customInstructions: text.trim() || undefined };
            await saveConfig(next);
            config = next;
          });
          configWrite = saved.catch(() => {});
          await saved;
          sendJson(res, 200, { text: config.customInstructions ?? '', maxLength });
          return;
        }
      }

      const usageMatch = /^\/api\/providers\/([^/]+)\/usage$/.exec(pathname);
      if (req.method === 'GET' && usageMatch) {
        const profile = await resolveProvider(decodeURIComponent(usageMatch[1]!));
        sendJson(res, 200, profile?.accountId ? await accounts.usage(profile.accountId) : { status: 'unavailable', windows: [], message: 'No subscription quota telemetry for this provider.' });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/accounts') {
        sendJson(res, 200, await accounts.catalog()); return;
      }
      if (req.method === 'POST' && pathname === '/api/accounts/login') {
        const body = await readJsonBody(req);
        const flow = typeof body.provider === 'string' && body.type === 'oauth'
          ? accounts.start(body.provider, body.type) : undefined;
        sendJson(res, flow ? 202 : 400, flow ?? { error: 'This sign-in is unavailable or already running.' }); return;
      }
      const flowMatch = /^\/api\/accounts\/login\/([a-f0-9-]+)$/.exec(pathname);
      if (flowMatch) {
        const id = flowMatch[1]!;
        const flow = accounts.status(id);
        if (!flow) { sendJson(res, 404, { error: 'Sign-in expired.' }); return; }
        if (req.method === 'GET') { sendJson(res, 200, flow); return; }
        if (req.method === 'DELETE') { accounts.cancel(id); sendJson(res, 200, { ok: true }); return; }
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const ok = accounts.answer(id, body.promptId, body.value);
          sendJson(res, ok ? 200 : 409, ok ? { ok } : { error: 'This prompt has changed. Wait for the next step.' }); return;
        }
      }
      const accountMatch = /^\/api\/accounts\/([a-z0-9-]+)$/.exec(pathname);
      if (req.method === 'PATCH' && accountMatch) {
        const body = await readJsonBody(req);
        const ok = await accounts.rename(accountMatch[1]!, body.label);
        sendJson(res, ok ? 200 : 400, ok ? { ok } : { error: 'Account not found, or label exceeds 60 characters.' }); return;
      }
      if (req.method === 'DELETE' && accountMatch) {
        const ok = await accounts.disconnect(accountMatch[1]!);
        sendJson(res, ok ? 200 : 409, ok ? { ok } : { error: 'Account not found.' }); return;
      }

      if (req.method === 'POST' && pathname === '/api/providers/test') {
        const body = await readJsonBody(req);
        const existingId = typeof body.id === 'string' ? body.id : undefined;
        const previous = existingId ? listProviders(config).find((p) => p.id === existingId) : undefined;
        let testProfile;
        try {
          testProfile = parseProfile(body, existingId ?? 'test', config, previous);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid provider.' });
          return;
        }
        if (isNvidiaHostedEndpoint(testProfile.baseUrl)) {
          sendJson(res, 200, await testNvidiaChat(testProfile, llm));
          return;
        }
        const modelsUrl = `${testProfile.baseUrl.replace(/\/+$/, '')}/models`;
        const headers: Record<string, string> = { ...(testProfile.headers ?? {}) };
        if (testProfile.apiKey) headers.Authorization = `Bearer ${testProfile.apiKey}`;
        let reachable = false;
        let modelsFound: string[] = [];
        let statusCode = 0;
        try {
          const r = await fetch(modelsUrl, { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
          statusCode = r.status;
          reachable = r.ok;
          if (r.ok) {
            const data = (await r.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
            modelsFound = (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id)).slice(0, 12);
          }
        } catch (err) {
          sendJson(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : 'Endpoint unreachable.',
          });
          return;
        }
        const inspected = await inspectLmStudioModel(testProfile, {
          maxCap: config.maxLocalContextLimit ?? 32768,
          ramReserveFraction: config.ramReserveFraction ?? 0.18,
        }).catch(() => undefined);
        sendJson(res, 200, {
          ok: reachable,
          statusCode,
          modelsFound,
          loaded: inspected?.metadata?.loaded,
          recommendedContext: inspected?.recommendation?.recommendedContext,
          recommendationReason: inspected?.recommendation?.reason,
        });
        return;
      }

      const profileMatch = /^\/api\/providers(?:\/([a-zA-Z0-9-]+))?$/.exec(pathname);
      if (profileMatch && req.method === 'DELETE') {
        const id = profileMatch[1];
        if (!id || id === 'primary' || isDynamicExtra(id)) {
          sendJson(res, 400, { error: 'Built-in and account profiles cannot be deleted here.' });
          return;
        }
        const existed = (config.providerProfiles ?? []).some((p) => p.id === id);
        if (!existed) {
          sendJson(res, 404, { error: 'Provider not found.' });
          return;
        }
        const saved = configWrite.then(async () => {
          const next = { ...config, providerProfiles: (config.providerProfiles ?? []).filter((p) => p.id !== id) };
          await saveConfig(next);
          config = next;
        });
        configWrite = saved.catch(() => {});
        await saved;
        sendJson(res, 200, { deleted: id, ...providerCatalog(config, await extraProfiles()), ...evidenceReviewSettings(config) });
        return;
      }
      if (profileMatch && (req.method === 'POST' || req.method === 'PUT')) {
        const id = profileMatch[1];
        if ((req.method === 'PUT') !== Boolean(id)) {
          sendJson(res, 405, { error: 'Use POST to add or PUT to edit a provider.' });
          return;
        }
        if (isDynamicExtra(id)) {
          sendJson(res, 400, { error: 'Manage this dynamic connection externally.' });
          return;
        }
        const body = await readJsonBody(req);
        const previous = id ? listProviders(config).find((p) => p.id === id) : undefined;
        if (id && !previous) {
          sendJson(res, 404, { error: 'Provider not found.' });
          return;
        }
        let profile;
        try {
          profile = parseProfile(body, id ?? randomUUID(), config, previous);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid provider.' });
          return;
        }
        // Serialize writes so edits from multiple tabs don't discard other profiles.
        const saved = configWrite.then(async () => {
          const { id: profileId, name, kind, contextLimit, ...provider } = profile;
          const next = { ...config };
          if (profileId === 'primary') {
            next.providerPresentation = { ...config.providerPresentation, primary: { name, kind, contextLimit } };
            next.provider = provider;
          } else {
            next.providerProfiles = [...(config.providerProfiles ?? []).filter((p) => p.id !== profileId), profile];
          }
          await saveConfig(next);
          config = next;
        });
        configWrite = saved.catch(() => {});
        await saved;
        sendJson(res, id ? 200 : 201, { id: profile.id, ...providerCatalog(config, await extraProfiles()), ...evidenceReviewSettings(config) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        clearTimeout(idleTimer);
        res.once('close', () => { sseClients.delete(res); armIdleExit(); });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/prompt-cache-study') {
        const saved = await logger.listSessions();
        sendJson(res, 200, summarizePromptCache(saved.map(s => activeSessions.get(s.meta.sessionId)?.meta ?? s.meta)));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const list = await logger.listSessions();
        sendJson(
          res,
          200,
          list.map((s) => {
            const active = activeSessions.get(s.meta.sessionId);
            return {
              ...s.meta,
              running: Boolean(active?.running),
              hasPendingApproval: (active?.approvals.length ?? 0) > 0,
            };
          }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const workspace = body.workspace === null ? null :
          typeof body.workspace === 'string' && body.workspace.trim() ? body.workspace.trim() : process.cwd();
        const goal = typeof body.goal === 'string' && body.goal.trim() ? body.goal.trim() : 'Interactive session';
        const originalRequest = typeof body.originalRequest === 'string' && body.originalRequest.trim() ? body.originalRequest : undefined;
        const id = body.providerId ?? 'primary';
        const provider = await resolveProvider(id);
        if (!provider) {
          sendJson(res, 400, { error: 'Unknown provider.' });
          return;
        }
        const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

        const created = await logger.createSession({
          sessionId,
          workspace,
          goal,
          model: provider.model,
          providerId: provider.id,
          targetContextLimit: provider.contextLimit ?? config.targetContextLimit,
          charsPerToken: 3.0,
          promptCache: assignPromptCache(body.promptCacheMode),
        });

        const ledger = new TaskLedger(goal);
        await logger.writeLedgerSnapshot(created.dir, ledger.formatRaw());
        const sess = new AgentSession({
          sessionId,
          sessionDir: created.dir,
          meta: created.meta,
          ledger,
          config: { ...config, provider },
          llm,
          logger,
          sandbox,
          scheduler,
          emitUi,
          workerPool: new WorkerPool(poolConfig, scheduler),
        });
        if (originalRequest !== undefined) await sess.initializeBaton(originalRequest, config);
        activeSessions.set(sessionId, sess);
        sendJson(res, 201, { meta: created.meta, ledger: ledger.formatRaw() });
        return;
      }

      const artifactMatch = /^\/api\/sessions\/(sess_[a-z0-9]+_[a-z0-9]+)\/artifacts\/([0-9a-f-]{36})$/.exec(pathname);
      if (req.method === 'GET' && artifactMatch) {
        const [, sessionId, id] = artifactMatch;
        const dir = activeSessions.get(sessionId!)?.sessionDir
          ?? (await logger.listSessions()).find(s => s.meta.sessionId === sessionId)?.dir;
        const artifact = dir ? await readArtifact(dir, id!) : null;
        if (!artifact) {
          sendJson(res, 404, { error: 'Artifact not found' });
          return;
        }
        const doc = artifactDocument(artifact.markup);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': doc.csp,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
        res.end(doc.html);
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && sessionMatch) {
        const sid = sessionMatch[1]!;
        const existed = activeSessions.has(sid);
        const sess = await getOrResumeSession(sid);
        if (!sess) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const resumed = await logger.resumeSession(sess.sessionId);
        void existed;
        sendJson(res, 200, {
          meta: sess.meta,
          ledger: sess.ledger.formatRaw(),
          events: resumed?.events ?? [],
          running: sess.running,
          context: sess.latestContext ?? await logger.readContext(sess.sessionDir),
          approvals: sess.approvals,
        });
        return;
      }

      if ((req.method === 'DELETE' || req.method === 'PATCH') && sessionMatch) {
        const sid = sessionMatch[1]!;
        const active = activeSessions.get(sid);
        if (active?.running) { sendJson(res, 409, { error: 'Stop the running response before changing this chat.' }); return; }
        if (req.method === 'DELETE') {
          if (!(await logger.deleteSession(sid))) { sendJson(res, 404, { error: 'Session not found' }); return; }
          activeSessions.delete(sid);
          sendJson(res, 200, { deleted: true });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.archived !== 'boolean') { sendJson(res, 400, { error: 'archived must be a boolean.' }); return; }
        const found = (await logger.listSessions()).find((x) => x.meta.sessionId === sid);
        if (!found) { sendJson(res, 404, { error: 'Session not found' }); return; }
        const meta = active ? active.meta : found.meta;
        if (body.archived) meta.archived = true; else delete meta.archived;
        await logger.writeMetaAtomic(found.dir, meta);
        sendJson(res, 200, { archived: Boolean(meta.archived) });
        return;
      }

      const batonRecentMatch = /^\/api\/sessions\/([^/]+)\/baton\/recent\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && batonRecentMatch) {
        const [, sid, entryId] = batonRecentMatch;
        const sess = await getOrResumeSession(sid!);
        if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return; }
        if (!sess.baton) { sendJson(res, 404, { error: 'Baton not initialized' }); return; }
        const entry = sess.baton.getRecentEntry(entryId!);
        if (!entry) { sendJson(res, 404, { error: 'Recent entry not found' }); return; }
        sendJson(res, 200, entry);
        return;
      }

      const batonMatch = /^\/api\/sessions\/([^/]+)\/(baton|goal|workers)(?:\/([a-zA-Z0-9_-]+)\/history)?$/.exec(pathname);
      if (batonMatch) {
        const [, id, resource, workerId] = batonMatch;
        const sess = await getOrResumeSession(id!);
        if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return; }
        if (req.method === 'GET' && resource === 'baton' && !workerId) {
          sendJson(res, 200, { current: sess.baton?.getBundle() ?? null, history: sess.baton?.getCheckpoints() ?? [] });
          return;
        }
        if (req.method === 'POST' && resource === 'baton' && !workerId) {
          const body = await readJsonBody(req);
          if (!Number.isSafeInteger(body.baseRevision) || !Number.isSafeInteger(body.restoreRevision)) {
            sendJson(res, 400, { error: 'Both baseRevision and restoreRevision are required.' }); return;
          }
          const ok = !startingTurns.has(sess.sessionId) && await sess.restoreBaton(Number(body.restoreRevision), Number(body.baseRevision));
          sendJson(res, ok ? 200 : 409, ok ? { current: sess.baton?.getBundle() } : { error: 'Unknown revision, running turn, or stale checkpoint.' });
          return;
        }
        if (req.method === 'POST' && resource === 'goal' && !workerId) {
          const body = await readJsonBody(req);
          if (typeof body.goal !== 'string' || !body.goal.trim() || body.goal.length > 8192 || !Number.isSafeInteger(body.baseRevision)) {
            sendJson(res, 400, { error: 'A non-empty goal (up to 8192 characters) and checkpoint revision are required.' }); return;
          }
          const ok = await sess.changeGoal(body.goal, Number(body.baseRevision));
          sendJson(res, ok ? 200 : 409, ok ? { goal: sess.meta.goal, current: sess.baton?.getBundle() } : { error: 'Stale checkpoint; inspect the latest baton and retry.' });
          return;
        }
        if (req.method === 'GET' && resource === 'workers') {
          if (workerId) {
            const trace = await logger.readSubagentEvents(sess.sessionDir, workerId);
            sendJson(res, trace ? 200 : 404, trace ?? { error: 'Worker trace not found.' });
          } else {
            sendJson(res, 200, { ...sess.workerStatus(), historyIds: await logger.listSubagentIds(sess.sessionDir) });
          }
          return;
        }
        if (req.method === 'POST' && resource === 'workers' && !workerId) {
          const body = await readJsonBody(req);
          if (switching && !['stop', 'pause'].includes(String(body.action))) {
            sendJson(res, 409, { error: 'Provider switch in progress. Retry this worker action after it finishes.' });
            return;
          }
          try { sendJson(res, 200, await sess.controlWorkers(body)); }
          catch (error) { sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) }); }
          return;
        }
      }

      const msgMatch = /^\/api\/sessions\/([^/]+)\/message$/.exec(pathname);
      if (req.method === 'POST' && msgMatch) {
        const sess = await getOrResumeSession(msgMatch[1]!);
        if (!sess) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const body = await readJsonBody(req);
        let images: ReturnType<typeof parseChatImages>;
        try { images = parseChatImages(body.images); }
        catch (err) { sendJson(res, 400, { error: (err as Error).message }); return; }
        const message = typeof body.message === 'string' ? body.message : '';
        if (!message.trim()) {
          sendJson(res, 400, { error: 'message is required' });
          return;
        }
        const id = body.providerId ?? sess.meta.providerId ?? 'primary';
        const provider = await resolveProvider(id);
        if (!provider) {
          sendJson(res, 400, { error: 'Unknown provider.' });
          return;
        }
        const requestedEffort = body.reasoningEffort;
        if (requestedEffort !== undefined && !provider.reasoningEfforts?.some(e => e === requestedEffort)) {
          sendJson(res, 400, { error: 'That reasoning effort is not supported by the selected model.' });
          return;
        }
        const turnProvider = requestedEffort === undefined ? provider : {
          ...provider, reasoningEffort: provider.reasoningEfforts!.find(e => e === requestedEffort),
        };
        if (switching) {
          sendJson(res, 409, { error: 'Provider switch in progress. Send again when it finishes.' });
          return;
        }
        if (sess.running || startingTurns.has(sess.sessionId)) {
          sendJson(res, 409, { error: 'This session already has a turn running.' });
          return;
        }
        const manageLocal = runtimes.managesModelResidency?.(provider) ||
          (process.env.BATON_PRIVATE_OMLX === '1' && provider.kind === 'local' && runtimeFor(provider.baseUrl)?.name === 'oMLX');
        if (localAdmission || (manageLocal && hasActiveWork())) {
          sendJson(res, 409, { error: 'A local model handoff or turn is running. Wait for it to finish and retry.' });
          return;
        }
        if (manageLocal) localAdmission = true;
        startingTurns.add(sess.sessionId);
        try {
          if (provider.kind === 'local' && !(await runtimes.ensureRuntimeFor(provider.baseUrl))) {
            sendJson(res, 503, { error: 'The local model server for this model could not be started.' });
            return;
          }
          if (runtimes.managesModelResidency?.(provider)) await runtimes.enforceSingleOmlxModel?.(provider);
          const inspected = provider.kind === 'local'
            ? await inspectLmStudioModel(provider, {
                maxCap: config.maxLocalContextLimit ?? 32768,
                ramReserveFraction: config.ramReserveFraction ?? 0.18,
              })
            : undefined;
          if (shuttingDown) { sendJson(res, 503, { error: 'BatonLITE is shutting down.' }); return; }
          if (sess.running) { sendJson(res, 409, { error: 'This session already has a turn running.' }); return; }
          const modelLimit = inspected?.metadata?.maxContextLength;
          const effectiveProvider = modelLimit && modelLimit > 0 ? { ...turnProvider, contextLimit: Math.min(turnProvider.contextLimit ?? Infinity, modelLimit) } : turnProvider;
          void sess.runTurn(message, config, effectiveProvider, inspected?.metadata?.loaded, inspected?.recommendation, images)
            .catch((err) => console.error('Turn failed:', err));
        } finally {
          startingTurns.delete(sess.sessionId);
          if (manageLocal) localAdmission = false;
        }
        sendJson(res, 202, { accepted: true, sessionId: sess.sessionId });
        return;
      }

      const abortMatch = /^\/api\/sessions\/([^/]+)\/abort$/.exec(pathname);
      if (req.method === 'POST' && abortMatch) {
        const sess = activeSessions.get(abortMatch[1]!);
        sess?.abort();
        sendJson(res, 200, { aborted: Boolean(sess) });
        return;
      }

      const aprMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
      if (req.method === 'POST' && aprMatch) {
        const approvalId = aprMatch[1]!;
        const body = await readJsonBody(req);
        const approved = Boolean(body.approved);
        const sid = approvalSessionMap.get(approvalId);
        const sess = sid ? activeSessions.get(sid) : undefined;
        const ok = sess ? sess.resolveApproval(approvalId, approved) : false;
        approvalSessionMap.delete(approvalId);
        sendJson(res, ok ? 200 : 404, { resolved: ok });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(config.port, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  const serverUrl = `http://127.0.0.1:${port}`;
  armIdleExit(Math.max(idleGraceMs, 60_000));

  return {
    server,
    url: serverUrl,
    port,
    close: async () => {
      shuttingDown = true;
      clearTimeout(idleTimer);
      accounts.close();
      for (const client of sseClients) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clearTimeout(idleTimer);
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.env.BATON_EXIT_WHEN_IDLE ??= '1';
  process.env.BATON_PRIVATE_OMLX ??= '1';
  if (process.env.BATON_MANAGE_LOCAL_RUNTIMES !== '0') {
    stopRuntimesOnExit();
  }
  startBatonServer({ port: Number(process.env.BATON_PORT || 4173) }).then(({ url }) => {
    console.log(`BatonLITE server listening at ${url}`);
  });
}
