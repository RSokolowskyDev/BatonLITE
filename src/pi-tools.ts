import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isAllowedSessionSpillPath,
  isPathInsideWorkspace,
  readWorkspaceWindow,
  SandboxRunner,
  snapshotWorkspaceMtimes,
  type BatonBridgeHandlers,
} from './sandbox.ts';
import type { ToolsRegistry } from './tools-registry.ts';
import type { SandboxPolicy, ToolCallRequest, ToolDefinition } from './types.ts';

import { RENDER_TOOL, resolveArtifact, type ArtifactRef } from './visual-artifacts.ts';

export const PI_TOOLS: ToolDefinition[] = [
  {
    name: 'read',
    description: 'Read a workspace file by line range. Inspect relevant files before editing or answering.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path (or spill/tool path).' },
        offset: { type: 'integer', description: '1-based start line (default 1).' },
        limit: { type: 'integer', description: 'Max lines to read (default 150).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write',
    description: 'Create or overwrite a file in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        content: { type: 'string', description: 'Full file contents to write.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit',
    description: 'Replace an exact unique substring in an existing workspace file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        oldText: { type: 'string', description: 'Exact existing text to replace (must match uniquely).' },
        newText: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'oldText', 'newText'],
    },
  },
  {
    name: 'bash',
    description: 'Execute a shell command in the workspace (tests, grep/rg, node/python scripts, or saved CLI tools).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run in the workspace directory.' },
      },
      required: ['command'],
    },
  },
];

export const CODE_MODE_TOOL: ToolDefinition = {
  name: 'exec_ts',
  description:
    'Execute TypeScript in the sandbox with typed baton SDK (baton.readWindow, baton.search, baton.batchFile, baton.tools, baton.saveTool, baton.runTool). Use for multi-step loops, data processing, or writing and calling reusable TS tools.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'TypeScript code to execute in the sandbox.' },
      stepId: { type: 'string', description: 'Optional step label for temp script naming.' },
    },
    required: ['code'],
  },
};

export const AGENT_TOOLS: ToolDefinition[] = [...PI_TOOLS, CODE_MODE_TOOL, RENDER_TOOL];

export interface PiToolExecutionResult {
  exitCode: number;
  output: string;
  filesChanged: string[];
  isError: boolean;
  substantive: boolean;
  timedOut?: boolean;
  artifact?: ArtifactRef;
}

function isAllowedSessionToolPath(sessionDir: string, targetPath: string): boolean {
  if (!path.isAbsolute(targetPath)) return false;
  const toolsRoot = path.resolve(sessionDir, 'tools');
  const resolved = path.resolve(targetPath);
  return resolved === toolsRoot || resolved.startsWith(`${toolsRoot}${path.sep}`);
}

function isZeroEvidenceOutput(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 2) return true;
  if (/^(?:\{\}|\[\]|null|undefined|true|false|nan|infinity)$/i.test(trimmed)) return true;
  if (
    trimmed.length < 360 &&
    !/^\d+:\s/m.test(trimmed) &&
    /\b(?:not found|no match(?:es)?|0 matches|none found|nothing found|keyword not found)\b/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Fallback parser for local models whose chat template emits text-wrapped tool calls
 * (<tool_call>...</tool_call>, <|tool_call_start|>..., or a standalone JSON tool object).
 */
export function parseTextToolCalls(content: string): ToolCallRequest[] | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  const validNames = new Set(AGENT_TOOLS.map((t) => t.name));
  const found: ToolCallRequest[] = [];

  const tryPushObj = (rawJson: string) => {
    try {
      const obj = JSON.parse(rawJson.trim()) as {
        name?: unknown;
        tool?: unknown;
        arguments?: unknown;
        args?: unknown;
        input?: unknown;
      };
      const name = typeof obj.name === 'string' ? obj.name : typeof obj.tool === 'string' ? obj.tool : '';
      if (!validNames.has(name)) return;
      const rawArgVal = obj.arguments ?? obj.args ?? obj.input ?? {};
      const args =
        typeof rawArgVal === 'string'
          ? (JSON.parse(rawArgVal) as Record<string, unknown>)
          : rawArgVal && typeof rawArgVal === 'object' && !Array.isArray(rawArgVal)
            ? (rawArgVal as Record<string, unknown>)
            : {};
      found.push({
        id: `call_txt_${Date.now().toString(36)}_${found.length}`,
        name,
        arguments: args,
        rawArguments: JSON.stringify(args),
      });
    } catch {
      // Ignore malformed candidate.
    }
  };

  // 1) XML/tag-wrapped tool calls: <tool_call>{...}</tool_call> or <|tool_call_start|>{...}<|tool_call_end|>
  const tagRe = /(?:<tool_call>|<\|tool_call_start\|>)\s*([\s\S]*?)\s*(?:<\/tool_call>|<\|tool_call_end\|>)/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(trimmed)) !== null) {
    if (m[1]) tryPushObj(m[1]);
  }
  if (found.length > 0) return found;

  // 2) Bare JSON object or ```json { "name": "read", "arguments": { ... } } ```
  const jsonFence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  const candidate = jsonFence ? jsonFence[1]! : trimmed;
  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    tryPushObj(candidate);
  }
  return found.length > 0 ? found : null;
}

async function resolveReadablePath(params: {
  workspace: string;
  sessionDir: string;
  reqPath: string;
  policy: SandboxPolicy;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
}): Promise<string> {
  if (!params.reqPath) throw new Error('Path is required');
  if (
    isPathInsideWorkspace(params.workspace, params.reqPath) ||
    isAllowedSessionSpillPath(params.sessionDir, params.reqPath) ||
    isAllowedSessionToolPath(params.sessionDir, params.reqPath)
  ) {
    return path.resolve(params.workspace, params.reqPath);
  }
  if (params.policy === 'unrestricted') {
    return path.resolve(params.workspace, params.reqPath);
  }
  const approved = await params.onRequestApproval({
    action: 'read_outside_workspace',
    target: params.reqPath,
    reason: 'Read file outside workspace',
  });
  if (!approved) {
    throw new Error(`SandboxDenied: Path outside workspace (${params.reqPath})`);
  }
  return path.resolve(params.workspace, params.reqPath);
}

async function resolveWritablePath(params: {
  workspace: string;
  reqPath: string;
  policy: SandboxPolicy;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
}): Promise<{ fullPath: string; relPath: string }> {
  if (!params.reqPath) throw new Error('Path is required');
  const fullPath = path.resolve(params.workspace, params.reqPath);
  const inside = isPathInsideWorkspace(params.workspace, params.reqPath);
  if (params.policy === 'workspace-read') {
    const approved = await params.onRequestApproval({
      action: 'write_in_readonly_workspace',
      target: params.reqPath,
      reason: 'Modify file while sandbox policy is workspace-read',
    });
    if (!approved) {
      throw new Error('SandboxDenied: Workspace is read-only under workspace-read policy');
    }
  } else if (params.policy === 'workspace-write' && !inside) {
    const approved = await params.onRequestApproval({
      action: 'write_outside_workspace',
      target: params.reqPath,
      reason: 'Modify file outside workspace',
    });
    if (!approved) {
      throw new Error(`SandboxDenied: Path outside workspace (${params.reqPath})`);
    }
  }
  const relPath = inside ? path.relative(params.workspace, fullPath) : fullPath;
  return { fullPath, relPath };
}

const SAFE_ABS_PREFIXES = ['/usr/', '/bin/', '/sbin/', '/opt/', '/System/', '/Library/', '/dev/', '/tmp/', '/var/folders/'];

/** Replaces quoted text so quoted `>` or `/` are not read as redirections or paths. */
function maskQuoted(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, m => m[0] + ' '.repeat(m.length - 2) + m[0]);
}

const PATTERN_TOOLS = new Set(['awk', 'gawk', 'sed', 'grep', 'egrep', 'fgrep', 'rg']);

/**
 * Removes the program/pattern operand of read-only text tools (awk/sed programs,
 * grep/rg patterns, and -e operands). Their slashes are regex delimiters, not paths.
 * File operands are kept, so a real outside path is still checked.
 */
export function stripPatternOperands(command: string): string {
  const masked = maskQuoted(command);
  const segments: Array<[number, number]> = [];
  let start = 0;
  for (const m of masked.matchAll(/\|\||&&|[;|&\n]/g)) { segments.push([start, m.index!]); start = m.index! + m[0].length; }
  segments.push([start, command.length]);
  let out = '';
  let last = 0;
  for (const [a, b] of segments) {
    const seg = command.slice(a, b);
    const words = [...seg.matchAll(/'[^']*'|"(?:[^"\\]|\\.)*"|\S+/g)];
    const tool = words[0]?.[0].replace(/^.*\//, '');
    if (!tool || !PATTERN_TOOLS.has(tool)) continue;
    const drop: Array<[number, number]> = [];
    let operandTaken = false;
    for (let i = 1; i < words.length; i++) {
      const w = words[i]![0];
      if (w === '-e' || w === '--regexp') {
        const next = words[i + 1];
        if (next) { drop.push([next.index!, next.index! + next[0].length]); i++; operandTaken = true; }
        continue;
      }
      if (/^-/.test(w)) {
        // Options that consume the following word.
        if (/^(-F|-v|-A|-B|-C|-m|-g|--glob|-t|--type|--max-count)$/.test(w)) i++;
        continue;
      }
      if (!operandTaken) { drop.push([words[i]!.index!, words[i]!.index! + w.length]); operandTaken = true; }
    }
    for (const [x, y] of drop) { out += command.slice(last, a + x) + ' '.repeat(y - x); last = a + y; }
  }
  return out + command.slice(last);
}

export async function checkBashPolicy(params: {
  workspace: string;
  sessionDir: string;
  command: string;
  policy: SandboxPolicy;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
}): Promise<void> {
  if (params.policy === 'unrestricted') return;

  if (params.policy === 'workspace-read') {
    const mutatingRe =
      /\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|truncate|tee|dd)\b|(?:^|[^-])>{1,2}|\bsed\s+-i\b|\bperl\s+-i\b|\bnpm\s+install\b|\bgit\s+(?:commit|checkout|reset|clean|rm|mv)\b/;
    // Discarding stderr to the null device does not modify the workspace.
    // Keep this exact: redirects to files and other shell syntax still go through policy.
    const policyText = maskQuoted(params.command).replace(/(^|[\s;|&])2>[ \t]*\/dev\/null(?=$|[\s;|&])/g, '$1');
    if (mutatingRe.test(policyText)) {
      const approved = await params.onRequestApproval({
        action: 'bash_in_readonly_workspace',
        target: params.command.slice(0, 140),
        reason: 'Run potentially mutating shell command under workspace-read policy',
      });
      if (!approved) {
        throw new Error('SandboxDenied: Mutating shell commands are blocked under workspace-read policy');
      }
    }
  }

  const absMatches = stripPatternOperands(params.command).match(/(?:^|[\s"'=:])(\/[^\s"'`;|&<>()]+)/g) ?? [];
  for (const raw of absMatches) {
    const absPath = raw.replace(/^[\s"'=:]+/, '');
    if (absPath === '/' || SAFE_ABS_PREFIXES.some((p) => absPath.startsWith(p))) continue;
    if (
      isPathInsideWorkspace(params.workspace, absPath) ||
      isAllowedSessionSpillPath(params.sessionDir, absPath) ||
      isAllowedSessionToolPath(params.sessionDir, absPath)
    ) {
      continue;
    }
    const approved = await params.onRequestApproval({
      action: 'bash_outside_workspace',
      target: absPath,
      reason: `Shell command references path outside workspace (${absPath})`,
    });
    if (!approved) {
      throw new Error(`SandboxDenied: Command references path outside workspace (${absPath})`);
    }
  }
}

export async function executeAgentTool(params: {
  toolCall: ToolCallRequest;
  workspace: string;
  sessionDir: string;
  policy: SandboxPolicy;
  allowPython: boolean;
  timeoutMs: number;
  readWindowChars: number;
  tools: ToolsRegistry;
  sandbox?: SandboxRunner;
  bridgeOverrides?: Partial<BatonBridgeHandlers>;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<PiToolExecutionResult> {
  const { toolCall } = params;
  if (toolCall.parseError) {
    return {
      exitCode: 1,
      output: `${toolCall.parseError}. Provide valid JSON arguments for ${toolCall.name}.`,
      filesChanged: [],
      isError: true,
      substantive: false,
    };
  }

  const args = toolCall.arguments ?? {};

  try {
    if (toolCall.name === RENDER_TOOL.name) {
      params.signal?.throwIfAborted();
      const artifact = await resolveArtifact(params.sessionDir, args);
      return {
        exitCode: 0, output: `Embedded artifact ${artifact.id}: ${artifact.title}`,
        filesChanged: [], isError: false, substantive: true, artifact,
      };
    }

    if (toolCall.name === 'read') {
      const reqPath = typeof args.path === 'string' ? args.path.trim() : '';
      const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.floor(args.limit)) : 150;
      const fullPath = await resolveReadablePath({
        workspace: params.workspace,
        sessionDir: params.sessionDir,
        reqPath,
        policy: params.policy,
        onRequestApproval: params.onRequestApproval,
      });
      const win = await readWorkspaceWindow(
        fullPath,
        reqPath,
        offset,
        offset + limit - 1,
        params.readWindowChars,
      );
      const header = `FILE ${win.path} (${win.startLine}-${win.endLine} of ${win.totalLines} lines)`;
      const output = `${header}\n${win.content}`;
      return {
        exitCode: 0,
        output,
        filesChanged: [],
        isError: false,
        substantive: win.content.trim().length > 0,
      };
    }

    if (toolCall.name === 'write') {
      const reqPath = typeof args.path === 'string' ? args.path.trim() : '';
      const content = typeof args.content === 'string' ? args.content : '';
      const { fullPath, relPath } = await resolveWritablePath({
        workspace: params.workspace,
        reqPath,
        policy: params.policy,
        onRequestApproval: params.onRequestApproval,
      });
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, 'utf8');
      const lines = content ? content.split('\n').length : 0;
      return {
        exitCode: 0,
        output: `Wrote ${relPath} (${content.length} chars, ${lines} lines).`,
        filesChanged: [relPath],
        isError: false,
        substantive: true,
      };
    }

    if (toolCall.name === 'edit') {
      const reqPath = typeof args.path === 'string' ? args.path.trim() : '';
      const oldText = typeof args.oldText === 'string' ? args.oldText : '';
      const newText = typeof args.newText === 'string' ? args.newText : '';
      if (!oldText) {
        return {
          exitCode: 1,
          output: 'edit requires a non-empty oldText.',
          filesChanged: [],
          isError: true,
          substantive: false,
        };
      }
      const { fullPath, relPath } = await resolveWritablePath({
        workspace: params.workspace,
        reqPath,
        policy: params.policy,
        onRequestApproval: params.onRequestApproval,
      });
      const raw = await readFile(fullPath, 'utf8');
      let normalizedRaw = raw;
      let normalizedOld = oldText;
      let normalizedNew = newText;
      let usedCrLf = false;
      if (!raw.includes(oldText) && raw.includes('\r\n')) {
        normalizedRaw = raw.replace(/\r\n/g, '\n');
        normalizedOld = oldText.replace(/\r\n/g, '\n');
        normalizedNew = newText.replace(/\r\n/g, '\n');
        usedCrLf = true;
      }

      const firstIdx = normalizedRaw.indexOf(normalizedOld);
      if (firstIdx === -1) {
        return {
          exitCode: 1,
          output: `oldText not found in ${relPath}. Call read on ${relPath} to verify exact lines before retrying.`,
          filesChanged: [],
          isError: true,
          substantive: false,
        };
      }
      const secondIdx = normalizedRaw.indexOf(normalizedOld, firstIdx + normalizedOld.length);
      if (secondIdx !== -1) {
        return {
          exitCode: 1,
          output: `oldText matched multiple locations in ${relPath}. Include more surrounding context lines to make it unique.`,
          filesChanged: [],
          isError: true,
          substantive: false,
        };
      }

      let updated =
        normalizedRaw.slice(0, firstIdx) +
        normalizedNew +
        normalizedRaw.slice(firstIdx + normalizedOld.length);
      if (usedCrLf) {
        updated = updated.replace(/\n/g, '\r\n');
      }
      await writeFile(fullPath, updated, 'utf8');
      const startLine = normalizedRaw.slice(0, firstIdx).split('\n').length;
      const endLine = startLine + normalizedNew.split('\n').length - 1;
      return {
        exitCode: 0,
        output: `Edited ${relPath} around lines ${startLine}-${endLine}.`,
        filesChanged: [relPath],
        isError: false,
        substantive: true,
      };
    }

    if (toolCall.name === 'exec_ts') {
      const code = typeof args.code === 'string' ? args.code : '';
      const stepId = typeof args.stepId === 'string' && args.stepId.trim()
        ? args.stepId.trim()
        : `ts_${Date.now().toString(36)}`;
      if (!code.trim()) {
        return {
          exitCode: 1,
          output: 'exec_ts requires non-empty TypeScript code.',
          filesChanged: [],
          isError: true,
          substantive: false,
        };
      }

      const runner = params.sandbox ?? new SandboxRunner();
      const bridge: BatonBridgeHandlers = {
        onPlan: async () => {},
        onDone: async () => {},
        onSpawn: async () => ({
          workerId: 'unavailable',
          status: 'failed',
          summary: 'Subagent spawning is not wired in this context.',
          filesChanged: [],
          spillPaths: [],
          tierAllocated: 0,
        }),
        onListTools: async () => params.tools.listTools(),
        onSaveTool: async ({ name, purpose, code: toolCode, language }) => {
          if (language === 'py' && !params.allowPython) {
            return { saved: false, reason: 'Python tools are disabled in config.' };
          }
          if (params.policy === 'workspace-read') {
            const approved = await params.onRequestApproval({
              action: 'save_tool_in_readonly_workspace',
              target: name,
              reason: 'Save reusable tool while sandbox policy is workspace-read',
            });
            if (!approved) {
              return { saved: false, reason: 'Saving tools is blocked under workspace-read policy' };
            }
          }
          return params.tools.recordVerifiedTool({
            name,
            purpose,
            code: toolCode,
            language,
            exitCode: 0,
          });
        },
        onRunTool: async ({ name, input }) =>
          params.tools.runSavedTool(name, input, params.timeoutMs),
        onFinish: async () => {},
        onRequestApproval: params.onRequestApproval,
        ...params.bridgeOverrides,
      };

      const execOut = await runner.execute({
        workspace: params.workspace,
        sessionDir: params.sessionDir,
        stepId,
        language: 'ts',
        code,
        policy: params.policy,
        timeoutMs: params.timeoutMs,
        allowPython: params.allowPython,
        bridge,
        signal: params.signal,
      });

      const parts = [execOut.stdout, execOut.stderr].filter(Boolean);
      if (execOut.finishedByBridge) {
        parts.push(`[finish: ${execOut.finishedByBridge}]`);
      }
      const combinedOut = parts.join('\n').trim();
      const output = combinedOut || `(exit ${execOut.exitCode}, no stdout/stderr)`;
      const substantive =
        execOut.exitCode === 0 && (execOut.filesChanged.length > 0 || !isZeroEvidenceOutput(combinedOut));

      return {
        exitCode: execOut.exitCode,
        output,
        filesChanged: execOut.filesChanged,
        isError: execOut.exitCode !== 0,
        substantive,
        timedOut: execOut.timedOut,
      };
    }

    if (toolCall.name === 'bash') {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) {
        return {
          exitCode: 1,
          output: 'bash requires a non-empty command.',
          filesChanged: [],
          isError: true,
          substantive: false,
        };
      }
      await checkBashPolicy({
        workspace: params.workspace,
        sessionDir: params.sessionDir,
        command,
        policy: params.policy,
        onRequestApproval: params.onRequestApproval,
      });

      const beforeMtimes = await snapshotWorkspaceMtimes(params.workspace);
      const sessionToolsDir = path.join(params.sessionDir, 'tools');
      const projectToolsDir = path.join(params.workspace, '.baton', 'tools');

      const execOut = await new Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
        const child = spawn('/bin/sh', ['-lc', command], {
          cwd: params.workspace,
          env: {
            ...process.env,
            BATON_WORKSPACE: params.workspace,
            BATON_SESSION_DIR: params.sessionDir,
            BATON_TOOLS_DIR: projectToolsDir,
            BATON_SESSION_TOOLS_DIR: sessionToolsDir,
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

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 1500).unref();
        }, params.timeoutMs);

        const onAbort = () => {
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 1000).unref();
        };
        params.signal?.addEventListener('abort', onAbort, { once: true });

        child.on('close', (code) => {
          clearTimeout(timer);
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

      // Track & promote any saved project/session tools invoked via bash.
      for (const toolPath of params.tools.extractToolPathsFromCommand(command)) {
        await params.tools.recordToolRunByPath(toolPath, execOut.exitCode).catch(() => undefined);
      }

      const combinedOut = [execOut.stdout, execOut.stderr].filter(Boolean).join('\n').trim();
      const output = combinedOut || `(exit ${execOut.exitCode}, no stdout/stderr)`;
      const substantive =
        execOut.exitCode === 0 && (filesChanged.length > 0 || !isZeroEvidenceOutput(combinedOut));

      return {
        exitCode: execOut.exitCode,
        output,
        filesChanged: Array.from(new Set(filesChanged)),
        isError: execOut.exitCode !== 0,
        substantive,
        timedOut: execOut.timedOut,
      };
    }

    return {
      exitCode: 1,
      output: `Unknown tool "${toolCall.name}". Available tools: ${AGENT_TOOLS.map((t) => t.name).join(', ')}.`,
      filesChanged: [],
      isError: true,
      substantive: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Steer a guessed path toward real files instead of letting the model retry blind.
    const missing = /ENOENT[^']*'([^']+)'/.exec(message)?.[1];
    const hint = missing && (toolCall.name === 'read' || toolCall.name === 'edit') ? await nearbyFiles(params.workspace, missing) : '';
    return {
      exitCode: 1,
      output: hint ? `${message}\n${hint}` : message,
      filesChanged: [],
      isError: true,
      substantive: false,
    };
  }
}

/** Lists real files near a missing path: same directory, then same stem anywhere in the workspace. */
async function nearbyFiles(workspace: string, missing: string): Promise<string> {
  const { readdir } = await import('node:fs/promises');
  const abs = path.resolve(workspace, missing);
  const stem = path.basename(abs).replace(/\.[^.]+$/, '').toLowerCase();
  let dir = path.dirname(abs);
  while (dir.startsWith(path.resolve(workspace)) && dir !== path.resolve(workspace)) {
    const entries = await readdir(dir).catch(() => undefined);
    if (entries) {
      // Rank by shared word parts (CamelCase split), so WaterHeaterHeatPump finds WaterThermalTanks before HeatPumpWaterToWater.
      const parts = (n: string) => new Set(n.replace(/\.[^.]+$/, '').split(/(?=[A-Z])|[_\-.]/).map(w => w.toLowerCase()).filter(w => w.length > 2));
      const want = parts(path.basename(abs));
      const ranked = entries.map(e => ({ e, score: [...parts(e)].filter(w => want.has(w)).length + (parts(e).has(stem) ? 2 : 0) }))
        .filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.e.localeCompare(b.e));
      const near = ranked.map(x => x.e);
      const show = (near.length ? near : entries).slice(0, 15);
      const rel = path.relative(workspace, dir) || '.';
      // A wrong extension (e.g. .cpp where the project uses .cc) also breaks find/grep globs, so name the real ones.
      const ext = path.extname(abs);
      const counts = new Map<string, number>();
      for (const e of entries) { const x = path.extname(e); if (x) counts.set(x, (counts.get(x) ?? 0) + 1); }
      const common = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([x]) => x);
      const extNote = ext && !counts.has(ext) && common.length ? ` No ${ext} files here; this directory uses ${common.join(', ')}.` : '';
      return `That file does not exist.${extNote} ${near.length ? 'Similar names' : 'Files'} in ${rel}/: ${show.slice(0, 10).join(', ')}. Search file contents with grep -rln '<symbol>' ${rel} rather than guessing file names.`;
    }
    dir = path.dirname(dir);
  }
  return '';
}
