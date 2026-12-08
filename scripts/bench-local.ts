import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { startBatonServer } from '../src/server.ts';
import { AccountConnections } from '../src/accounts.ts';
import { getBatonHome, loadConfig } from '../src/config.ts';
import { ensureLmStudioLoadedWithResult, inspectLmStudioModel, listOpenAiLocalModels } from '../src/lm-studio.ts';
import type { BudgetOutcomeRecord } from '../src/token-budget.ts';
import type { ProviderProfile, SessionEvent } from '../src/types.ts';

const execFileAsync = promisify(execFile);

type BenchmarkName = 'longbench-v2' | 'swebench-lite' | 'swebench-verified' | 'smoke' | 'custom';

interface BenchTask {
  id: string;
  title: string;
  docText?: string;
  rawQuestion?: string;
  setup: (workspace: string) => Promise<void>;
  prompt: string;
  verify: (workspace: string, finalText: string) => Promise<{ passed: boolean; detail: string }>;
}

interface BenchResult {
  taskId: string;
  limitLabel: string;
  allocatedLimit: number;
  passed: boolean;
  detail: string;
  status: string;
  steps: number;
  execs: number;
  resets: number;
  stepsPerReset: number;
  peakInputTokens: number;
  totalTokens: number;
  estErrorPct: number | null;
  durationMs: number;
  tokensPerSec: number;
}

function parseArgs(argv: string[]) {
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      opts[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts[arg.slice(2)] = next;
        i++;
      } else {
        opts[arg.slice(2)] = true;
      }
    }
  }
  return opts;
}

/**
 * Streams and extracts the first `count` JSON objects from a top-level JSON array
 * without buffering the entire 100MB+ LongBench-v2 file.
 */
async function streamJsonArrayItems<T>(url: string, count: number, predicate?: (item: T) => boolean): Promise<T[]> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error(`Failed to fetch ${url} (HTTP ${res.status})`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const items: T[] = [];

  let inArray = false;
  let inString = false;
  let escaped = false;
  let depth = 0;
  let objBuf = '';

  try {
    while (items.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i]!;
        if (!inArray) {
          if (ch === '[') inArray = true;
          continue;
        }
        if (depth === 0) {
          if (ch === '{') {
            depth = 1;
            objBuf = '{';
            inString = false;
            escaped = false;
          } else if (ch === ']') {
            return items;
          }
          continue;
        }
        objBuf += ch;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              try {
                const parsed = JSON.parse(objBuf) as T;
                if (!predicate || predicate(parsed)) {
                  items.push(parsed);
                  if (items.length >= count) {
                    await reader.cancel().catch(() => {});
                    return items;
                  }
                }
              } catch {
                // Skip malformed entry.
              }
              objBuf = '';
            }
          }
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return items;
}

interface LongBenchRow {
  _id: string;
  domain?: string;
  sub_domain?: string;
  difficulty?: string;
  length?: string;
  question: string;
  choice_A: string;
  choice_B: string;
  choice_C: string;
  choice_D: string;
  answer: 'A' | 'B' | 'C' | 'D';
  context: string;
}

async function loadLongBenchTasks(count: number, cacheDir: string, lengthFilter?: string): Promise<BenchTask[]> {
  await mkdir(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, `longbench-v2-${lengthFilter || 'all'}-${count}.json`);
  let rows: LongBenchRow[];
  if (existsSync(cachePath)) {
    rows = JSON.parse(await readFile(cachePath, 'utf8')) as LongBenchRow[];
  } else {
    const url = 'https://huggingface.co/datasets/THUDM/LongBench-v2/resolve/main/data.json';
    rows = await streamJsonArrayItems<LongBenchRow>(
      url,
      count,
      lengthFilter ? (r) => r.length === lengthFilter : undefined,
    );
    await writeFile(cachePath, JSON.stringify(rows, null, 2), 'utf8');
  }

  return rows.map((row) => ({
    id: `lb2_${row._id.slice(0, 8)}`,
    title: `${row.domain ?? 'LongBench-v2'} (${row.length ?? '?'}, ${Math.round(row.context.length / 1024)}KB)`,
    docText: row.context,
    rawQuestion:
      `QUESTION: ${row.question}\n` +
      `A) ${row.choice_A}\n` +
      `B) ${row.choice_B}\n` +
      `C) ${row.choice_C}\n` +
      `D) ${row.choice_D}\n\n` +
      `Answer with ONLY the single letter A, B, C, or D (e.g. FINAL: A).`,
    setup: async (workspace) => {
      await writeFile(path.join(workspace, 'doc.txt'), row.context, 'utf8');
    },
    prompt:
      `The source document is saved in doc.txt (${row.context.length.toLocaleString()} chars). ` +
      `Do NOT read the whole file into context. Use read (offset, limit) or bash (e.g. grep/rg or a short node/python command) to inspect relevant sections or compute aggregates on structured JSON/logs, then answer the multiple-choice question.\n\n` +
      `QUESTION: ${row.question}\n` +
      `A) ${row.choice_A}\n` +
      `B) ${row.choice_B}\n` +
      `C) ${row.choice_C}\n` +
      `D) ${row.choice_D}\n\n` +
      `End with exactly: FINAL: <A|B|C|D>`,
    verify: async (_workspace, finalText) => {
      const m = /FINAL:\s*([ABCD])\b/i.exec(finalText) ?? /(?:^|\b)([ABCD])\b/i.exec(finalText.trim());
      const picked = m ? m[1]!.toUpperCase() : '?';
      return {
        passed: picked === row.answer,
        detail: `picked=${picked} expected=${row.answer}`,
      };
    },
  }));
}

interface SweBenchRow {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  test_patch?: string;
}

async function loadSweBenchTasks(
  dataset: 'princeton-nlp/SWE-bench_Lite' | 'princeton-nlp/SWE-bench_Verified',
  count: number,
  cacheDir: string,
): Promise<BenchTask[]> {
  await mkdir(cacheDir, { recursive: true });
  const slug = dataset.split('/').at(-1)!;
  const cachePath = path.join(cacheDir, `${slug}-${count}.json`);
  let rows: SweBenchRow[];
  if (existsSync(cachePath)) {
    rows = JSON.parse(await readFile(cachePath, 'utf8')) as SweBenchRow[];
  } else {
    const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}&config=default&split=test&offset=0&length=${count}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Failed to fetch ${dataset}: HTTP ${res.status}`);
    const data = (await res.json()) as { rows: Array<{ row: SweBenchRow }> };
    rows = data.rows.map((r) => r.row);
    await writeFile(cachePath, JSON.stringify(rows, null, 2), 'utf8');
  }

  return rows.map((row) => ({
    id: row.instance_id,
    title: `${row.repo}@${row.base_commit.slice(0, 7)}`,
    setup: async (workspace) => {
      await execFileAsync('git', ['clone', '--depth', '1', `https://github.com/${row.repo}.git`, workspace], { timeout: 120_000 });
      await execFileAsync('git', ['-C', workspace, 'fetch', '--depth', '1', 'origin', row.base_commit], { timeout: 60_000 }).catch(() => undefined);
      await execFileAsync('git', ['-C', workspace, 'checkout', row.base_commit], { timeout: 30_000 }).catch(() => undefined);
    },
    prompt:
      `Resolve the repository issue below by editing the files in the workspace and verifying with local tests if available.\n\n` +
      `${row.problem_statement}\n\nWhen complete, reply FINAL: <short summary of patch>.`,
    verify: async (workspace) => {
      const { stdout: diff } = await execFileAsync('git', ['-C', workspace, 'diff', '--stat']);
      if (!diff.trim()) return { passed: false, detail: 'no git diff produced' };
      if (row.test_patch) {
        const patchPath = path.join(workspace, '.swebench_test.patch');
        await writeFile(patchPath, row.test_patch, 'utf8');
        try {
          await execFileAsync('git', ['-C', workspace, 'apply', '--check', patchPath]);
          return { passed: true, detail: `patch applies cleanly (${diff.trim().split('\n').at(-1)})` };
        } catch (err) {
          return { passed: false, detail: `test_patch conflict: ${err instanceof Error ? err.message : String(err)}` };
        } finally {
          await rm(patchPath, { force: true }).catch(() => undefined);
        }
      }
      return { passed: true, detail: diff.trim().split('\n').at(-1) || 'diff produced' };
    },
  }));
}

function buildSmokeTasks(): BenchTask[] {
  return [
    {
      id: 'smoke_bugfix',
      title: 'Multi-file Node bugfix + test (long-horizon)',
      setup: async (workspace) => {
        await writeFile(
          path.join(workspace, 'math.mjs'),
          'export function clampAdd(a, b, max) {\n  const sum = a - b;\n  return Math.min(max, sum);\n}\n',
          'utf8',
        );
        await writeFile(
          path.join(workspace, 'math.test.mjs'),
          'import assert from "node:assert/strict";\nimport { clampAdd } from "./math.mjs";\nassert.equal(clampAdd(3, 4, 10), 7);\nassert.equal(clampAdd(8, 5, 10), 10);\nconsole.log("PASS");\n',
          'utf8',
        );
      },
      prompt: 'Run math.test.mjs, fix the bug in math.mjs so math.test.mjs passes, verify it passes, and reply FINAL: fixed.',
      verify: async (workspace) => {
        try {
          const { stdout } = await execFileAsync(process.execPath, [path.join(workspace, 'math.test.mjs')], { timeout: 10_000 });
          return { passed: stdout.includes('PASS'), detail: stdout.trim().slice(0, 60) };
        } catch (err) {
          const msg = err instanceof Error ? err.message.split('\n')[0] || err.message : String(err);
          return { passed: false, detail: msg.slice(0, 60) };
        }
      },
    },
    {
      id: 'smoke_selective_read',
      title: 'Long-input selective needle (200KB log)',
      setup: async (workspace) => {
        const lines: string[] = [];
        for (let i = 1; i <= 3200; i++) {
          if (i === 1942) {
            lines.push(`[2026-11-29T12:00:00Z] CRITICAL_TOKEN=BATON-9421 subsystem=kv-pool`);
          } else {
            lines.push(`[2026-11-29T12:00:00Z] INFO heartbeat seq=${i} payload=${'a'.repeat(40)}`);
          }
        }
        await writeFile(path.join(workspace, 'server.log'), lines.join('\n'), 'utf8');
      },
      prompt:
        'Find the CRITICAL_TOKEN value inside server.log without reading the whole file. Use bash (grep/rg) or read, then reply FINAL: <token>.',
      verify: async (_workspace, finalText) => ({
        passed: finalText.includes('BATON-9421'),
        detail: finalText.includes('BATON-9421') ? 'found BATON-9421' : `got: ${finalText.slice(0, 80)}`,
      }),
    },
  ];
}

function createMockBenchLlm() {
  const server = http.createServer(async (req, res) => {
    const buf: Buffer[] = [];
    for await (const c of req) buf.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(buf).toString('utf8')) as {
      model: string;
      messages: Array<{ role: string; content: string | null }>;
    };
    const allText = body.messages.map((m) => m.content ?? '').join('\n');
    const last = body.messages.at(-1)?.content ?? '';
    const lastRole = body.messages.at(-1)?.role ?? '';

    let content = 'FINAL: done';
    let toolCall: { id: string; name: string; args: Record<string, unknown> } | undefined;

    if (String(body.messages[0]?.content ?? '').includes('forward-looking execution brief')) {
      content = 'TASK: preserve goal\nDONE_VS_TODO: compacted\nNEXT_ACTION: continue\nARTIFACTS: none';
    } else if (lastRole === 'tool' && allText.includes('math.mjs')) {
      if (last.includes('PASS')) {
        content = 'FINAL: fixed';
      } else if (last.includes('AssertionError') || last.includes('ERR_ASSERTION')) {
        toolCall = {
          id: 'call_edit_math',
          name: 'edit',
          args: { path: 'math.mjs', oldText: 'const sum = a - b;', newText: 'const sum = a + b;' },
        };
      } else {
        toolCall = { id: 'call_run_test_2', name: 'bash', args: { command: 'node math.test.mjs' } };
      }
    } else if (allText.includes('math.mjs')) {
      toolCall = { id: 'call_run_test_1', name: 'bash', args: { command: 'node math.test.mjs' } };
    } else if (last.includes('BATON-9421')) {
      content = 'FINAL: BATON-9421';
    } else if (allText.includes('server.log')) {
      toolCall = { id: 'call_grep_log', name: 'bash', args: { command: 'grep CRITICAL_TOKEN server.log' } };
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (toolCall) {
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: toolCall.id,
              type: 'function',
              function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 240, completion_tokens: 25 },
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 240, completion_tokens: 20 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return server;
}

async function runNoHarnessBaseline(
  task: BenchTask,
  baseUrl: string,
  model: string,
  apiKey: string,
  allocatedLimit: number,
  reasoningEffort?: string,
): Promise<BenchResult> {
  const started = Date.now();
  const prompt = task.docText && task.rawQuestion
    ? `Document:\n${task.docText}\n\n${task.rawQuestion}`
    : task.prompt;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 512,
        temperature: 0.1,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(180_000),
    });
    const durationMs = Date.now() - started;
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        taskId: task.id,
        limitLabel: 'no-harness',
        allocatedLimit,
        passed: false,
        detail: `HTTP ${res.status}: ${errText.replace(/\s+/g, ' ').slice(0, 48)}`,
        status: 'overflow_or_error',
        steps: 1,
        execs: 0,
        resets: 0,
        stepsPerReset: 1,
        peakInputTokens: Math.ceil(prompt.length / 3),
        totalTokens: Math.ceil(prompt.length / 3),
        estErrorPct: null,
        durationMs,
        tokensPerSec: 0,
      };
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const reply = data.choices?.[0]?.message?.content ?? '';
    const verified = await task.verify('', reply);
    const promptTok = data.usage?.prompt_tokens ?? Math.ceil(prompt.length / 3);
    const compTok = data.usage?.completion_tokens ?? Math.ceil(reply.length / 3);
    return {
      taskId: task.id,
      limitLabel: 'no-harness',
      allocatedLimit,
      passed: verified.passed,
      detail: verified.detail,
      status: 'done',
      steps: 1,
      execs: 0,
      resets: 0,
      stepsPerReset: 1,
      peakInputTokens: promptTok,
      totalTokens: promptTok + compTok,
      estErrorPct: null,
      durationMs,
      tokensPerSec: Number((compTok / Math.max(0.05, durationMs / 1000)).toFixed(1)),
    };
  } catch (err) {
    return {
      taskId: task.id,
      limitLabel: 'no-harness',
      allocatedLimit,
      passed: false,
      detail: (err instanceof Error ? err.message : String(err)).slice(0, 55),
      status: 'error',
      steps: 1,
      execs: 0,
      resets: 0,
      stepsPerReset: 1,
      peakInputTokens: Math.ceil(prompt.length / 3),
      totalTokens: 0,
      estErrorPct: null,
      durationMs: Date.now() - started,
      tokensPerSec: 0,
    };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const benchmark = (typeof args.benchmark === 'string' ? args.benchmark : 'longbench-v2') as BenchmarkName;
  const count = Math.max(1, Number(args.count || 3));
  const useMock = Boolean(args.mock);
  const compareBaseline = Boolean(args['compare-baseline']);
  const rawTimeout = args.timeout;
  const timeoutMs =
    args['no-timeout'] || rawTimeout === '0' || rawTimeout === 'none'
      ? Number.POSITIVE_INFINITY
      : Math.max(30_000, Number(rawTimeout || 360_000));
  const lengthFilter = typeof args.length === 'string' ? args.length : 'short';
  const limitsRaw = typeof args.limits === 'string' ? args.limits : 'auto,16384';
  const limitSpecs = limitsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const reasoningEffort = typeof args.reasoning === 'string'
    ? (args.reasoning as 'none' | 'low' | 'medium' | 'high')
    : 'none';

  const cfg = await loadConfig();
  const backendArg = typeof args.backend === 'string' ? args.backend.toLowerCase() : '';
  let baseUrl = typeof args['base-url'] === 'string'
    ? args['base-url']
    : backendArg === 'lmstudio'
      ? 'http://127.0.0.1:1234/v1'
      : backendArg === 'omlx'
        ? 'http://127.0.0.1:8000/v1'
        : cfg.provider.baseUrl;
  const accountArg = typeof args.account === 'string' ? args.account.trim() : '';
  const model = typeof args.model === 'string' ? args.model : (accountArg ? 'gpt-6-sol' : cfg.provider.model);
  const apiKey = typeof args['api-key'] === 'string' ? args['api-key'] : (cfg.provider.apiKey || process.env.OMLX_API_KEY || '');
  if (typeof args['base-url'] !== 'string' && !backendArg && !accountArg && !useMock) {
    const omlxUrl = process.env.BATON_OMLX_URL || 'http://127.0.0.1:8000/v1';
    const omlxModels = await listOpenAiLocalModels({ id: 'omlx', name: 'oMLX', kind: 'local', baseUrl: omlxUrl, apiKey, model: 'default' }, 350);
    if (omlxModels.length > 0) baseUrl = omlxUrl;
  }

  let accountProfile: ProviderProfile | undefined;
  if (accountArg && !useMock) {
    const accounts = new AccountConnections(getBatonHome(), new Set(['openai-codex', 'anthropic', 'xai', 'github-copilot']));
    const allProfiles = await accounts.profiles();
    const needle = accountArg.toLowerCase();
    const matchingAccounts = allProfiles.filter(
      (p) =>
        p.accountId?.toLowerCase() === needle ||
        p.name.toLowerCase().includes(needle) ||
        p.accountProvider?.toLowerCase() === needle,
    );
    accountProfile =
      matchingAccounts.find((p) => p.model.toLowerCase() === model.toLowerCase()) ??
      matchingAccounts.find((p) => p.model.toLowerCase().includes(model.toLowerCase())) ??
      matchingAccounts[0];
    if (!accountProfile) {
      throw new Error(`No connected account profile matched --account "${accountArg}" and --model "${model}".`);
    }
  }

  let mockServer: http.Server | undefined;
  let effectiveBaseUrl = accountProfile ? `account://${accountProfile.accountProvider}` : baseUrl;
  let effectiveModel = accountProfile ? accountProfile.model : model;
  if (useMock) {
    mockServer = createMockBenchLlm();
    await new Promise<void>((resolve) => mockServer!.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as { port: number }).port;
    effectiveBaseUrl = `http://127.0.0.1:${port}/v1`;
    effectiveModel = 'mock-local-8b';
  }

  const cacheDir = path.join(getBatonHome(), 'benchmarks');
  let tasks: BenchTask[];
  if (benchmark === 'smoke' || useMock) {
    tasks = buildSmokeTasks().slice(0, count);
  } else if (benchmark === 'longbench-v2') {
    tasks = await loadLongBenchTasks(count, cacheDir, lengthFilter);
  } else if (benchmark === 'swebench-lite') {
    tasks = await loadSweBenchTasks('princeton-nlp/SWE-bench_Lite', count, cacheDir);
  } else if (benchmark === 'swebench-verified') {
    tasks = await loadSweBenchTasks('princeton-nlp/SWE-bench_Verified', count, cacheDir);
  } else {
    throw new Error(`Unsupported benchmark: ${benchmark}`);
  }

  const probeProfile: ProviderProfile = accountProfile ?? {
    id: 'bench',
    name: 'Bench',
    kind: 'local',
    baseUrl: effectiveBaseUrl,
    apiKey,
    model: effectiveModel,
  };
  const inspected = !useMock && !accountProfile
    ? await inspectLmStudioModel(probeProfile, { maxCap: 32768, ramReserveFraction: 0.18 })
    : { metadata: undefined, recommendation: undefined, memory: { totalBytes: 0, availableBytes: 0 } };
  console.log(`Benchmark: ${benchmark} (${tasks.length} tasks) | Model: ${effectiveModel} @ ${accountProfile ? accountProfile.name : effectiveBaseUrl}`);
  if (inspected.recommendation) {
    console.log(`RAM/Model recommendation: ${inspected.recommendation.reason}`);
  }
  if (!useMock && !accountProfile && inspected.metadata && !inspected.metadata.loaded) {
    const loadCtx = inspected.recommendation?.recommendedContext ?? 16384;
    const isLmStudio = effectiveBaseUrl.includes(':1234');
    console.log(`${isLmStudio ? 'Loading' : 'Verifying'} ${effectiveModel} @ ${loadCtx} context...`);
    const loadRes = await ensureLmStudioLoadedWithResult(probeProfile, loadCtx);
    if (loadRes.loaded) {
      console.log(`Active local model: ${loadRes.loaded.model} @ ${loadRes.loaded.contextLength} context`);
    } else {
      throw new Error(`Local runtime could not prepare ${effectiveModel} @ ${loadCtx}: ${loadRes.error ?? 'unknown error'}`);
    }
  }

  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'baton-bench-'));
  const results: BenchResult[] = [];
  const traces: Array<{ taskId: string; limitLabel: string; events: Array<{ seq: number; type: string; data: Record<string, unknown> }> }> = [];

  try {
    if (compareBaseline) {
      const loadedCtx = (await inspectLmStudioModel(probeProfile)).metadata?.loaded?.contextLength
        ?? inspected.recommendation?.recommendedContext
        ?? 16384;
      for (const task of tasks) {
        const res = await runNoHarnessBaseline(task, effectiveBaseUrl, effectiveModel, apiKey, loadedCtx, reasoningEffort);
        console.log(`  [${res.limitLabel}] ${res.taskId}: passed=${res.passed} (${res.detail}) peak=${res.peakInputTokens} tok ${(res.durationMs / 1000).toFixed(1)}s`);
        results.push(res);
      }
    }
    for (const spec of limitSpecs) {
      const isAuto = spec === 'auto';
      const fixedLimit = isAuto ? undefined : Number(spec);
      const baton = await startBatonServer({
        port: 0,
        logRoot: path.join(rootDir, `logs_${spec}`),
        allowPython: Boolean(args['allow-python']),
        dynamicMainContext: isAuto,
        ...(fixedLimit ? { targetContextLimit: fixedLimit } : {}),
        provider: accountProfile
          ? accountProfile
          : {
              baseUrl: effectiveBaseUrl,
              apiKey,
              model: effectiveModel,
              ...(!useMock ? { reasoningEffort } : {}),
            },
        ...(fixedLimit && !accountProfile
          ? { providerPresentation: { primary: { name: 'Bench', kind: 'local', contextLimit: fixedLimit } } }
          : {}),
      });

      try {
        for (const task of tasks) {
          const ws = path.join(rootDir, `ws_${spec}_${task.id}`);
          await mkdir(ws, { recursive: true });
          await task.setup(ws);

          const created = (await (
            await fetch(`${baton.url}/api/sessions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ workspace: ws, goal: `${task.id} (${spec})` }),
            })
          ).json()) as { meta: { sessionId: string } };
          const sid = created.meta.sessionId;

          await fetch(`${baton.url}/api/sessions/${sid}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: task.prompt,
              ...(accountProfile ? { providerId: accountProfile.id } : {}),
            }),
          });

          const taskStarted = Date.now();
          let state: {
            meta: Record<string, unknown>;
            running: boolean;
            events: SessionEvent[];
            context?: { inputTokens?: number; reportedInputTokens?: number };
          };
          const deadline = Number.isFinite(timeoutMs) ? taskStarted + timeoutMs : Number.POSITIVE_INFINITY;
          do {
            await new Promise((r) => setTimeout(r, 150));
            state = (await (await fetch(`${baton.url}/api/sessions/${sid}`)).json()) as typeof state;
          } while (state.running && Date.now() < deadline);

          const finalEv = [...state.events].reverse().find((e) => e.type === 'final');
          const turnErrEv = [...state.events].reverse().find((e) => e.type === 'turn_status' && e.data.status === 'failed');
          const finalText = typeof finalEv?.data.text === 'string' ? finalEv.data.text : '';
          const sessionFailed = state.meta.status === 'failed' && !finalEv;
          const verified = sessionFailed
            ? { passed: false, detail: String(turnErrEv?.data.text ?? 'session failed') }
            : await task.verify(ws, finalText);
          const budgetEv = [...state.events].reverse().find((e) => e.type === 'budget_outcome');
          const outcome = budgetEv?.data as unknown as BudgetOutcomeRecord | undefined;
          const execs = state.events.filter((e) => e.type === 'code_exec').length;
          const assistantSteps = state.events.filter((e) => e.type === 'assistant_message').length;

          const estIn = state.context?.inputTokens;
          const repIn = state.context?.reportedInputTokens;
          const estErrorPct =
            typeof estIn === 'number' && typeof repIn === 'number' && repIn > 0
              ? Number(((Math.abs(estIn - repIn) / repIn) * 100).toFixed(1))
              : null;

          const totalTokens = (outcome?.totalPromptTokens ?? 0) + (outcome?.totalCompletionTokens ?? 0);
          const durationMs = outcome?.durationMs ?? (Date.now() - taskStarted);
          const row: BenchResult = {
            taskId: task.id,
            limitLabel: spec,
            allocatedLimit: outcome?.allocatedContextLimit ?? Number(state.meta.targetContextLimit ?? 0),
            passed: verified.passed,
            detail: verified.detail,
            status: state.running ? 'timeout' : String(state.meta.status ?? 'unknown'),
            steps: outcome?.steps ?? assistantSteps,
            execs,
            resets: outcome?.resets ?? 0,
            stepsPerReset: outcome?.stepsPerReset ?? 0,
            peakInputTokens: outcome?.peakInputTokens ?? 0,
            totalTokens,
            estErrorPct,
            durationMs,
            tokensPerSec: Number(((outcome?.totalCompletionTokens ?? 0) / Math.max(0.05, durationMs / 1000)).toFixed(1)),
          };
          console.log(`  [${row.limitLabel}] ${row.taskId}: passed=${row.passed} (${row.detail}) steps=${row.steps} execs=${row.execs} resets=${row.resets} peak=${row.peakInputTokens}/${row.allocatedLimit} ${(row.durationMs / 1000).toFixed(1)}s`);
          results.push(row);
          traces.push({
            taskId: task.id,
            limitLabel: spec,
            events: state.events.map((e) => ({ seq: e.seq, type: e.type, data: e.data })),
          });
        }
      } finally {
        await baton.close();
      }
    }

    console.table(results);
    const passedCount = results.filter((r) => r.passed).length;
    console.log(`Summary: ${passedCount}/${results.length} passed.`);
    if (!useMock) {
      await mkdir(cacheDir, { recursive: true });
      const reportPath = path.join(cacheDir, `report-${Date.now()}.json`);
      await writeFile(reportPath, JSON.stringify({ benchmark, model: effectiveModel, results, traces }, null, 2), 'utf8');
      console.log(`Saved report: ${reportPath}`);
    }
    if (useMock && passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
