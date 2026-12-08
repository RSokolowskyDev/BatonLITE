import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { SandboxPolicy, SubagentOutcome, SubagentRequest } from './types.ts';

/**
 * Strips provider-specific internal reasoning / channel tags before parsing or storing turns.
 */
export function stripModelReasoningTags(content: string): string {
  return content
    .replace(/<\|channel>thought[\s\S]*?(?:<\|?channel\|?>|$)/gi, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

export interface BatonBridgeHandlers {
  onPlan: (items: Array<{ id?: string; step: string; files?: string[] }>) => Promise<void>;
  onDone: (id: string | undefined, note?: string, files?: string[]) => Promise<void>;
  onSpawn: (req: SubagentRequest) => Promise<SubagentOutcome>;
  onListTools: () => Promise<Array<{ name: string; purpose: string; path: string }>>;
  onSaveTool: (params: { name: string; purpose: string; code: string; language: 'ts' | 'js' | 'py' }) => Promise<{ saved: boolean; path?: string; reason?: string }>;
  onRunTool?: (req: { name: string; input?: unknown }) => Promise<{ exitCode: number; stdout: string; stderr: string; output?: unknown }>;
  onFinish: (summary: string) => Promise<void>;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
  onReadWindow?: (req: { path: string; startLine?: number; endLine?: number; maxChars?: number }) => Promise<{ path: string; startLine: number; endLine: number; totalLines: number; content: string; truncated: boolean }>;
  onSearch?: (req: { path: string; query: string; contextLines?: number; maxMatches?: number }) => Promise<{ path: string; totalLines: number; matchCount: number; matches: Array<{ lineNumber: number; excerpt: string }> }>;
  onBatchFile?: (req: { path: string; maxBatchTokens?: number }) => Promise<Array<{ path: string; startLine: number; endLine: number; estimatedTokens: number }>>;
}

export interface ExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  filesChanged: string[];
  finishedByBridge?: string;
  timedOut: boolean;
}

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.baton', '.baton-data', 'dist', 'build']);

export async function snapshotWorkspaceMtimes(root: string, maxFiles = 2000): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  async function walk(dir: string): Promise<void> {
    if (map.size >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (map.size >= maxFiles) break;
      if (IGNORE_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile()) {
        try {
          const st = await stat(full);
          map.set(path.relative(root, full), st.mtimeMs);
        } catch {
          continue;
        }
      }
    }
  }
  await walk(root);
  return map;
}

export function isPathInsideWorkspace(workspace: string, targetPath: string): boolean {
  const root = path.resolve(workspace);
  const resolved = path.resolve(workspace, targetPath);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

export function isAllowedSessionSpillPath(sessionDir: string, targetPath: string): boolean {
  if (!path.isAbsolute(targetPath)) return false;
  const spillRoot = path.resolve(sessionDir, 'spill');
  const resolved = path.resolve(targetPath);
  return resolved === spillRoot || resolved.startsWith(`${spillRoot}${path.sep}`);
}

/** Resolves read-only access inside either the workspace or this session's spill/ directory. */
export function resolveReadableSandboxPath(workspace: string, sessionDir: string, reqPath: string): string {
  if (!reqPath) throw new Error('Path must be inside workspace');
  if (isPathInsideWorkspace(workspace, reqPath)) {
    return path.resolve(workspace, reqPath);
  }
  if (isAllowedSessionSpillPath(sessionDir, reqPath)) {
    return path.resolve(reqPath);
  }
  throw new Error('Path must be inside workspace');
}

export async function readWorkspaceWindow(
  fullPath: string,
  relPath: string,
  startLine = 1,
  endLine?: number,
  maxChars = 3800,
): Promise<{ path: string; startLine: number; endLine: number; totalLines: number; content: string; truncated: boolean }> {
  const raw = await readFile(fullPath, 'utf8');
  const lines = raw.split('\n');
  const start = Math.max(1, startLine);
  const end = Math.min(lines.length, endLine ?? start + 150);
  if (start > lines.length) {
    return {
      path: relPath,
      startLine: start,
      endLine: end,
      totalLines: lines.length,
      content: `[EOF: startLine ${start} exceeds totalLines ${lines.length}]`,
      truncated: false,
    };
  }
  const limit = Math.min(24000, Math.max(400, maxChars));
  const selected = lines.slice(start - 1, end);
  const kept: string[] = [];
  let used = 0;
  let actualEnd = start - 1;
  let truncated = false;
  for (let i = 0; i < selected.length; i++) {
    const line = selected[i]!;
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (kept.length > 0 && used + add > limit) {
      truncated = true;
      break;
    }
    kept.push(line.length > limit ? line.slice(0, limit) : line);
    used += add;
    actualEnd = start + i;
    if (line.length > limit) {
      truncated = true;
      break;
    }
  }
  let content = kept.join('\n');
  if (truncated) {
    content += `\n... [TRUNCATED at line ${actualEnd} of ${lines.length}; call baton.readWindow('${relPath}', ${actualEnd + 1}, ${Math.max(actualEnd + 80, end)}) to continue]`;
  }
  return { path: relPath, startLine: start, endLine: actualEnd, totalLines: lines.length, content, truncated };
}

export async function searchWorkspaceFile(
  fullPath: string,
  relPath: string,
  query: string,
  contextLines = 4,
  maxMatches = 6,
  maxTotalChars = 3600,
  maxExcerptChars = 1600,
): Promise<{
  path: string;
  totalLines: number;
  matchCount: number;
  matches: Array<{ lineNumber: number; startLine: number; endLine: number; excerpt: string }>;
  headPreview?: string;
}> {
  const raw = await readFile(fullPath, 'utf8');
  const lines = raw.split('\n');
  const ctx = Math.min(12, Math.max(0, contextLines));
  const cap = Math.min(12, Math.max(1, maxMatches));
  const totalBudget = Math.min(14_000, Math.max(1200, maxTotalChars));
  const excerptCap = Math.min(2400, Math.max(500, maxExcerptChars));
  let re: RegExp;
  try {
    re = new RegExp(query, 'i');
  } catch {
    re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
  const matches: Array<{ lineNumber: number; startLine: number; endLine: number; excerpt: string }> = [];
  let totalHits = 0;
  let usedChars = 0;
  const pushHit = (lineIdx: number) => {
    totalHits += 1;
    if (matches.length >= cap || usedChars >= totalBudget) return;
    // Grow outward symmetrically from the matched line so long surrounding lines never evict lineIdx itself.
    const centerLine = `${lineIdx + 1}: ${lines[lineIdx]!}`.slice(0, excerptCap);
    const before: string[] = [];
    const after: string[] = [];
    let len = centerLine.length;
    for (let offset = 1; offset <= ctx; offset++) {
      if (lineIdx - offset >= 0) {
        const prev = `${lineIdx - offset + 1}: ${lines[lineIdx - offset]!}`;
        if (len + prev.length + 1 <= excerptCap) {
          before.unshift(prev);
          len += prev.length + 1;
        }
      }
      if (lineIdx + offset < lines.length) {
        const next = `${lineIdx + offset + 1}: ${lines[lineIdx + offset]!}`;
        if (len + next.length + 1 <= excerptCap) {
          after.push(next);
          len += next.length + 1;
        }
      }
    }
    const startLine = lineIdx + 1 - before.length;
    const endLine = lineIdx + 1 + after.length;
    const excerpt = [...before, centerLine, ...after].join('\n');
    matches.push({ lineNumber: lineIdx + 1, startLine, endLine, excerpt });
    usedChars += excerpt.length;
  };
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) pushHit(i);
  }
  // Fallback for line-wrapped prose/code when a literal multi-word query spans a line break.
  if (totalHits === 0 && /\s+/.test(query.trim()) && !/[\n\\^$[\]{}()*+?]/.test(query)) {
    const normQuery = query.trim().replace(/\s+/g, ' ').toLowerCase();
    for (let i = 0; i < lines.length - 1; i++) {
      const joined = `${lines[i]!} ${lines[i + 1]!}`.replace(/\s+/g, ' ').toLowerCase();
      if (joined.includes(normQuery)) {
        pushHit(i);
        i += 1;
      }
    }
  }
  if (totalHits === 0) {
    const headPreview = lines
      .slice(0, 14)
      .map((l, idx) => `${idx + 1}: ${l}`)
      .join('\n')
      .slice(0, 550);
    return { path: relPath, totalLines: lines.length, matchCount: 0, matches: [], headPreview };
  }
  return { path: relPath, totalLines: lines.length, matchCount: totalHits, matches };
}

export class SandboxRunner {
  async execute(params: {
    workspace: string;
    sessionDir: string;
    stepId: string;
    language: 'ts' | 'js' | 'py';
    code: string;
    policy: SandboxPolicy;
    timeoutMs: number;
    allowPython: boolean;
    bridge: BatonBridgeHandlers;
    signal?: AbortSignal;
  }): Promise<ExecutionResult> {
    if (params.policy === 'workspace-read' && /\b(writeFile|appendFile|rm|unlink|mkdir|rename)\b/.test(params.code)) {
      const approved = await params.bridge.onRequestApproval({
        action: 'filesystem_write',
        target: params.workspace,
        reason: 'Sandbox policy is workspace-read, but script references file-write APIs.',
      });
      if (!approved) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'SandboxDenied: workspace-read policy blocked write operation (approval denied).',
          filesChanged: [],
          timedOut: false,
        };
      }
    }

    // Check for obvious literal absolute paths outside workspace in workspace-write mode.
    if (params.policy === 'workspace-write') {
      const absPaths = params.code.match(/['"`](\/(?:Users|home|etc|var|opt|tmp|System|Library)\/[^'"`\s]+)['"`]/g) ?? [];
      const hasWriteOp = /\b(writeFile|appendFile|rm|unlink|mkdir|rename|rmdir|createWriteStream)\b/.test(params.code);
      for (const quoted of absPaths) {
        const candidate = quoted.slice(1, -1);
        const allowedSpillRead = !hasWriteOp && isAllowedSessionSpillPath(params.sessionDir, candidate);
        if (!isPathInsideWorkspace(params.workspace, candidate) && !allowedSpillRead) {
          const approved = await params.bridge.onRequestApproval({
            action: 'outside_workspace_access',
            target: candidate,
            reason: `Script references path outside workspace (${params.workspace}).`,
          });
          if (!approved) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: `SandboxDenied: access outside workspace (${candidate}) rejected by approval gate.`,
              filesChanged: [],
              timedOut: false,
            };
          }
        }
      }
    }

    let finishedByBridge: string | undefined;
    let activeBridgeWaiters = 0;
    let onBridgeWaitersChange: (() => void) | undefined;
    const bridgeServer = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        res.writeHead(400).end(JSON.stringify({ error: 'invalid json' }));
        return;
      }

      try {
        const method = req.url?.replace(/^\/+/, '');
        let result: unknown = { ok: true };
        if (method === 'plan') {
          await params.bridge.onPlan(payload.items as Array<{ id?: string; step: string; files?: string[] }>);
        } else if (method === 'done') {
          await params.bridge.onDone(
            typeof payload.id === 'string' ? payload.id : undefined,
            typeof payload.note === 'string' ? payload.note : undefined,
            Array.isArray(payload.files) ? (payload.files as string[]) : undefined,
          );
        } else if (method === 'spawn') {
          activeBridgeWaiters += 1;
          onBridgeWaitersChange?.();
          try {
            result = await params.bridge.onSpawn(payload as unknown as SubagentRequest);
          } finally {
            activeBridgeWaiters = Math.max(0, activeBridgeWaiters - 1);
            onBridgeWaitersChange?.();
          }
        } else if (method === 'tools') {
          result = await params.bridge.onListTools();
        } else if (method === 'saveTool') {
          result = await params.bridge.onSaveTool(payload as { name: string; purpose: string; code: string; language: 'ts' | 'js' | 'py' });
        } else if (method === 'runTool') {
          if (!params.bridge.onRunTool) throw new Error('runTool is unavailable in this sandbox');
          const toolName = typeof payload.name === 'string' ? payload.name : '';
          result = await params.bridge.onRunTool({ name: toolName, input: payload.input });
        } else if (method === 'finish') {
          finishedByBridge = typeof payload.summary === 'string' ? payload.summary : 'done';
          await params.bridge.onFinish(finishedByBridge);
        } else if (method === 'requestApproval') {
          activeBridgeWaiters += 1;
          onBridgeWaitersChange?.();
          try {
            const approved = await params.bridge.onRequestApproval(payload as { action: string; target: string; reason: string });
            result = { approved };
          } finally {
            activeBridgeWaiters = Math.max(0, activeBridgeWaiters - 1);
            onBridgeWaitersChange?.();
          }
        } else if (method === 'readWindow') {
          const reqPath = typeof payload.path === 'string' ? payload.path : '';
          const fullPath = resolveReadableSandboxPath(params.workspace, params.sessionDir, reqPath);
          if (params.bridge.onReadWindow) {
            result = await params.bridge.onReadWindow({
              path: reqPath,
              startLine: typeof payload.startLine === 'number' ? payload.startLine : undefined,
              endLine: typeof payload.endLine === 'number' ? payload.endLine : undefined,
              maxChars: typeof payload.maxChars === 'number' ? payload.maxChars : undefined,
            });
          } else {
            result = await readWorkspaceWindow(
              fullPath,
              reqPath,
              typeof payload.startLine === 'number' ? payload.startLine : undefined,
              typeof payload.endLine === 'number' ? payload.endLine : undefined,
              typeof payload.maxChars === 'number' ? payload.maxChars : undefined,
            );
          }
        } else if (method === 'batchFile') {
          const reqPath = typeof payload.path === 'string' ? payload.path : '';
          const fullPath = resolveReadableSandboxPath(params.workspace, params.sessionDir, reqPath);
          if (params.bridge.onBatchFile) {
            result = await params.bridge.onBatchFile({
              path: reqPath,
              maxBatchTokens: typeof payload.maxBatchTokens === 'number' ? payload.maxBatchTokens : undefined,
            });
          } else {
            const raw = await readFile(fullPath, 'utf8');
            const lines = raw.split('\n');
            result = [{ path: reqPath, startLine: 1, endLine: lines.length, estimatedTokens: Math.ceil(raw.length / 3) }];
          }
        } else if (method === 'search') {
          const reqPath = typeof payload.path === 'string' ? payload.path : '';
          const query = Array.isArray(payload.query)
            ? payload.query.map((q) => String(q ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean).join('|')
            : typeof payload.query === 'string' ? payload.query : '';
          const fullPath = resolveReadableSandboxPath(params.workspace, params.sessionDir, reqPath);
          if (!query.trim()) throw new Error('query is required');
          if (params.bridge.onSearch) {
            result = await params.bridge.onSearch({
              path: reqPath,
              query,
              contextLines: typeof payload.contextLines === 'number' ? payload.contextLines : undefined,
              maxMatches: typeof payload.maxMatches === 'number' ? payload.maxMatches : undefined,
            });
          } else {
            result = await searchWorkspaceFile(fullPath, reqPath, query,
              typeof payload.contextLines === 'number' ? payload.contextLines : 4,
              typeof payload.maxMatches === 'number' ? payload.maxMatches : 6);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        );
      }
    });

    await new Promise<void>((resolve) => bridgeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = bridgeServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const bridgeUrl = `http://127.0.0.1:${port}`;

    const tmpDir = path.join(params.sessionDir, 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const ext = params.language === 'py' ? 'py' : params.language === 'js' ? 'mjs' : 'mts';
    const scriptPath = path.join(tmpDir, `step_${params.stepId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${ext}`);

    const beforeMtimes = await snapshotWorkspaceMtimes(params.workspace);

    try {
      if (params.language === 'py') {
        if (!params.allowPython) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'SandboxDenied: Python execution is disabled in config.',
            filesChanged: [],
            timedOut: false,
          };
        }
        const pyPrelude = `import json, sys, types as _baton_types, urllib.request\n` +
          `def _baton_call(ep, data=None):\n` +
          `  req = urllib.request.Request("${bridgeUrl}/" + ep, data=json.dumps(data or {}).encode(), headers={"Content-Type":"application/json"}, method="POST")\n` +
          `  with urllib.request.urlopen(req) as r:\n` +
          `    return json.loads(r.read().decode())\n` +
          `class _BatonApi:\n` +
          `  @staticmethod\n  def plan(items): return _baton_call("plan", {"items": items})\n` +
          `  @staticmethod\n  def done(id=None, note=None, files=None): return _baton_call("done", {"id": id, "note": note, "files": files})\n` +
          `  @staticmethod\n  def spawn(req): return _baton_call("spawn", req)\n` +
          `  @staticmethod\n  def tools(): return _baton_call("tools")\n` +
          `  @staticmethod\n  def runTool(name, input=None): return _baton_call("runTool", {"name": name, "input": input})\n` +
          `  @staticmethod\n  def readWindow(path, startLine=1, endLine=150, maxChars=None): return _baton_call("readWindow", {"path": path, "startLine": startLine, "endLine": endLine, **({"maxChars": maxChars} if maxChars is not None else {})})\n` +
          `  @staticmethod\n  def search(path, query, contextLines=4, maxMatches=None): return _baton_call("search", {"path": path, "query": query, "contextLines": contextLines, **({"maxMatches": maxMatches} if maxMatches is not None else {})})\n` +
          `  @staticmethod\n  def batchFile(path, maxBatchTokens=2000): return _baton_call("batchFile", {"path": path, "maxBatchTokens": maxBatchTokens})\n` +
          `  @staticmethod\n  def finish(summary): return _baton_call("finish", {"summary": summary})\n` +
          `baton = _baton_types.ModuleType("baton")\n` +
          `for _k in ("plan", "done", "spawn", "tools", "runTool", "readWindow", "search", "batchFile", "finish"): setattr(baton, _k, getattr(_BatonApi, _k))\n` +
          `sys.modules["baton"] = baton\n\n`;
        await writeFile(scriptPath, pyPrelude + params.code, 'utf8');
      } else {
        const rewriteBatonBindings = (bindings: string): string => {
          const items = bindings
            .split(',')
            .map((part) => part.trim().replace(/\s+as\s+/g, ': '))
            .filter((part) => part && !/^baton(?:\s*:\s*baton)?$/.test(part));
          return items.length ? `const { ${items.join(', ')} } = baton;` : '';
        };
        const sanitizedCode = params.code
          .replace(/^\s*import\s*\{([^}]+)\}\s*from\s*['"]baton['"]\s*;?\s*$/gm, (_m, inner: string) => rewriteBatonBindings(inner))
          .replace(/^\s*import\s+[^\n]*\bbaton\b[^\n]*;?\s*$/gm, '')
          .replace(/^\s*(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:await\s+)?(?:import|require)\(\s*['"]baton['"]\s*\)\s*;?\s*$/gm, (_m, inner: string) => rewriteBatonBindings(inner))
          .replace(/^\s*(?:const|let|var)\s+[^\n]*\bbaton\b[^\n]*=\s*(?:await\s+)?(?:import|require)\([^\n]*\bbaton\b[^\n]*\)\s*;?\s*$/gm, '')
          .trimStart();
        const autoImports: string[] = [];
        if (/\brequire\s*\(/.test(sanitizedCode) && !/\bcreateRequire\b/.test(sanitizedCode)) {
          autoImports.push('import { createRequire as _batonCreateRequire } from "node:module";');
          autoImports.push('const require = _batonCreateRequire(import.meta.url);');
        }
        if (/\bfs\s*\./.test(sanitizedCode) && !/(?:^\s*import\b[^\n]*\bfs\b|\b(?:const|let|var)\s+fs\b)/m.test(sanitizedCode)) {
          autoImports.push('import * as fs from "node:fs";');
        }
        if (/\bpath\s*\./.test(sanitizedCode) && !/(?:^\s*import\b[^\n]*\bpath\b|\b(?:const|let|var)\s+path\b)/m.test(sanitizedCode)) {
          autoImports.push('import * as path from "node:path";');
        }
        const jsPrelude =
          (autoImports.length ? autoImports.join('\n') + '\n' : '') +
          `const _batonCall = async (ep, data = {}) => {\n` +
          `  const r = await fetch("${bridgeUrl}/" + ep, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });\n` +
          `  if (!r.ok) throw new Error(await r.text());\n` +
          `  return r.json();\n` +
          `};\n` +
          `const baton = {\n` +
          `  plan: (items) => _batonCall("plan", { items }),\n` +
          `  done: (id, note, files) => _batonCall("done", { id, note, files }),\n` +
          `  spawn: (req) => _batonCall("spawn", req),\n` +
          `  tools: () => _batonCall("tools"),\n` +
          `  saveTool: (opts) => _batonCall("saveTool", opts),\n` +
          `  runTool: (name, input) => _batonCall("runTool", { name, input }),\n` +
          `  readWindow: (path, startLine = 1, endLine = 150, maxChars) => _batonCall("readWindow", maxChars === undefined ? { path, startLine, endLine } : { path, startLine, endLine, maxChars }),\n` +
          `  search: (path, query, contextLines = 4, maxMatches) => _batonCall("search", { path, query: Array.isArray(query) ? query : query instanceof RegExp ? query.source : String(query ?? ""), contextLines, ...(maxMatches === undefined ? {} : { maxMatches }) }),\n` +
          `  batchFile: (path, maxBatchTokens = 2000) => _batonCall("batchFile", { path, maxBatchTokens }),\n` +
          `  finish: (summary) => _batonCall("finish", { summary }),\n` +
          `  requestApproval: (req) => _batonCall("requestApproval", req),\n` +
          `};\n\n`;
        await writeFile(scriptPath, jsPrelude + sanitizedCode, 'utf8');
      }

      const cmd = params.language === 'py' ? 'python3' : process.execPath;
      const args = [scriptPath];

      const execOut = await new Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn(cmd, args, {
          cwd: params.workspace,
          env: {
            ...process.env,
            BATON_WORKSPACE: params.workspace,
            BATON_BRIDGE_URL: bridgeUrl,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let timedOut = false;

        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });

        // Pause subprocess deadline while awaiting interactive UI approval or LLM subagent calls.
        let remainingMs = params.timeoutMs;
        let activeSince = activeBridgeWaiters === 0 ? Date.now() : 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const scheduleKill = () => {
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (activeBridgeWaiters > 0) {
            if (activeSince > 0) {
              remainingMs = Math.max(500, remainingMs - (Date.now() - activeSince));
              activeSince = 0;
            }
            return;
          }
          activeSince = Date.now();
          timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 1500).unref();
          }, remainingMs);
        };
        onBridgeWaitersChange = scheduleKill;
        scheduleKill();

        const onAbort = () => {
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 1000).unref();
        };
        params.signal?.addEventListener('abort', onAbort, { once: true });

        child.on('close', (code) => {
          onBridgeWaitersChange = undefined;
          if (timer) clearTimeout(timer);
          params.signal?.removeEventListener('abort', onAbort);
          resolve({
            exitCode: timedOut ? 124 : (code ?? 1),
            stdout,
            stderr: timedOut ? `${stderr}\nExecution timed out after ${params.timeoutMs}ms`.trim() : stderr,
            timedOut,
          });
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          params.signal?.removeEventListener('abort', onAbort);
          resolve({ exitCode: 1, stdout, stderr: err.message, timedOut: false });
        });
      });

      const afterMtimes = await snapshotWorkspaceMtimes(params.workspace);
      const filesChanged: string[] = [];
      for (const [rel, mtime] of afterMtimes.entries()) {
        if (beforeMtimes.get(rel) !== mtime) filesChanged.push(rel);
      }
      for (const rel of beforeMtimes.keys()) {
        if (!afterMtimes.has(rel)) filesChanged.push(rel);
      }

      return {
        ...execOut,
        filesChanged: Array.from(new Set(filesChanged)),
        finishedByBridge,
      };
    } finally {
      bridgeServer.close();
      await rm(scriptPath, { force: true }).catch(() => undefined);
    }
  }
}
