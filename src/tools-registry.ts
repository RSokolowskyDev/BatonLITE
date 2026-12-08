import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { ToolIndexEntry } from './types.ts';

const execFileAsync = promisify(execFile);

const HEADER_RE = /^\s*(?:\/\/|#)\s*tool:\s*([^|\n]+?)\s*\|\s*(.+)$/m;

interface StoredToolMeta {
  name: string;
  purpose: string;
  filename: string;
  language: 'ts' | 'js' | 'py';
  uses: number;
  lastUsedAt: number;
  lastExitCode: number;
  pinned?: boolean;
}

export interface ToolPolicyOptions {
  maxProjectTools: number;
  promotionUses: number;
  ttlDays: number;
}

export class ToolsRegistry {
  private readonly workspace: string;
  private readonly sessionDir?: string;
  private readonly projectToolsDir: string;
  private readonly sessionToolsDir?: string;
  private readonly policy: ToolPolicyOptions;

  constructor(
    workspace: string,
    sessionDir?: string,
    policy: ToolPolicyOptions = { maxProjectTools: 8, promotionUses: 2, ttlDays: 14 },
  ) {
    this.workspace = workspace;
    this.sessionDir = sessionDir;
    this.projectToolsDir = path.join(workspace, '.baton', 'tools');
    this.sessionToolsDir = sessionDir ? path.join(sessionDir, 'tools') : undefined;
    this.policy = policy;
  }

  private async readManifest(dir: string): Promise<StoredToolMeta[]> {
    try {
      const raw = await readFile(path.join(dir, 'manifest.json'), 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as StoredToolMeta[]) : [];
    } catch {
      return [];
    }
  }

  private async writeManifest(dir: string, items: StoredToolMeta[]): Promise<void> {
    await mkdir(dir, { recursive: true });
    const manifestPath = path.join(dir, 'manifest.json');
    const tmp = `${manifestPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
    await writeFile(tmp, JSON.stringify(items, null, 2) + '\n', 'utf8');
    await rename(tmp, manifestPath);
  }

  /**
   * Prunes expired (TTL), over-cap (LRU), or broken project tools unless pinned.
   */
  async pruneProjectTools(now = Date.now()): Promise<number> {
    const manifest = await this.readManifest(this.projectToolsDir);
    if (manifest.length === 0) return 0;

    const ttlMs = this.policy.ttlDays * 86_400_000;
    const kept: StoredToolMeta[] = [];
    const removed: StoredToolMeta[] = [];

    for (const item of manifest) {
      const expired = !item.pinned && now - item.lastUsedAt > ttlMs;
      const broken = !item.pinned && item.lastExitCode !== 0;
      if (expired || broken) {
        removed.push(item);
      } else {
        kept.push(item);
      }
    }

    kept.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.lastUsedAt - a.lastUsedAt);
    while (kept.length > this.policy.maxProjectTools) {
      const tail = kept[kept.length - 1];
      if (!tail || tail.pinned) break;
      removed.push(kept.pop()!);
    }

    for (const item of removed) {
      await rm(path.join(this.projectToolsDir, item.filename), { force: true }).catch(() => undefined);
    }
    if (removed.length > 0) {
      await this.writeManifest(this.projectToolsDir, kept);
    }
    return removed.length;
  }

  async listTools(maxEntries?: number, now = Date.now()): Promise<ToolIndexEntry[]> {
    await this.pruneProjectTools(now);

    const out: ToolIndexEntry[] = [];
    const projectItems = await this.readManifest(this.projectToolsDir);
    for (const item of projectItems) {
      out.push({
        name: item.name,
        purpose: item.purpose,
        path: path.relative(this.workspace, path.join(this.projectToolsDir, item.filename)),
        scope: 'project',
        uses: item.uses,
        lastUsedAt: item.lastUsedAt,
        lastExitCode: item.lastExitCode,
        pinned: item.pinned,
      });
    }

    if (this.sessionToolsDir) {
      const sessionItems = await this.readManifest(this.sessionToolsDir);
      for (const item of sessionItems) {
        if (out.some((x) => x.name === item.name)) continue;
        out.push({
          name: item.name,
          purpose: item.purpose,
          path: path.join(this.sessionToolsDir, item.filename),
          scope: 'session',
          uses: item.uses,
          lastUsedAt: item.lastUsedAt,
          lastExitCode: item.lastExitCode,
          pinned: item.pinned,
        });
      }
    }

    out.sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.uses - a.uses);
    return maxEntries !== undefined ? out.slice(0, maxEntries) : out;
  }

  async formatPromptIndex(maxIndexedTools: number, filterKeywords?: string[]): Promise<string> {
    const all = await this.listTools();
    if (all.length === 0) return '';

    let ranked = all;
    if (filterKeywords && filterKeywords.length > 0) {
      const needles = filterKeywords.map((k) => k.toLowerCase());
      ranked = [...all].sort((a, b) => {
        const score = (e: ToolIndexEntry) =>
          needles.reduce((s, n) => s + (e.name.toLowerCase().includes(n) || e.purpose.toLowerCase().includes(n) ? 1 : 0), 0);
        return score(b) - score(a) || b.lastUsedAt - a.lastUsedAt;
      });
    }

    const shown = ranked.slice(0, maxIndexedTools);
    const header =
      all.length > shown.length
        ? `TOOLS (top ${shown.length} of ${all.length}):`
        : 'TOOLS:';
    return [header, ...shown.map((t) => `${t.name}|${t.purpose}|${t.path}`)].join('\n');
  }

  /**
   * Saves a verified tool to session scope first; promotes to project .baton/tools/
   * once uses >= promotionUses (or pinned === true). Fails/rejects if exitCode !== 0.
   */
  async recordVerifiedTool(params: {
    name: string;
    purpose: string;
    code: string;
    language: 'ts' | 'js' | 'py';
    exitCode: number;
    pinned?: boolean;
    now?: number;
  }): Promise<{ saved: boolean; scope?: 'session' | 'project'; path?: string; reason?: string }> {
    const safeName = params.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeName) return { saved: false, reason: 'invalid tool name' };

    const now = params.now ?? Date.now();
    const filename = `${safeName}.${params.language}`;
    const commentPrefix = params.language === 'py' ? '#' : '//';
    const hasHeader = HEADER_RE.test(params.code.slice(0, 600));
    const finalCode = hasHeader
      ? params.code
      : `${commentPrefix} tool: ${safeName} | ${params.purpose.replace(/\s+/g, ' ').trim()}\n${params.code}`;
    const normalizedCode = finalCode.endsWith('\n') ? finalCode : `${finalCode}\n`;

    // If failing on an already-promoted project tool, mark/prune it.
    if (params.exitCode !== 0) {
      const proj = await this.readManifest(this.projectToolsDir);
      const existing = proj.find((p) => p.name === safeName);
      if (existing) {
        existing.lastExitCode = params.exitCode;
        existing.lastUsedAt = now;
        await this.writeManifest(this.projectToolsDir, proj);
        await this.pruneProjectTools(now);
      }
      return { saved: false, reason: `verification failed with exitCode=${params.exitCode}` };
    }

    // Check if already promoted at project level -> increment uses.
    const projManifest = await this.readManifest(this.projectToolsDir);
    const projExisting = projManifest.find((p) => p.name === safeName);
    if (projExisting) {
      projExisting.uses += 1;
      projExisting.lastUsedAt = now;
      projExisting.lastExitCode = 0;
      projExisting.purpose = params.purpose;
      if (params.pinned !== undefined) projExisting.pinned = params.pinned;
      await mkdir(this.projectToolsDir, { recursive: true });
      await writeFile(path.join(this.projectToolsDir, filename), normalizedCode, 'utf8');
      await this.writeManifest(this.projectToolsDir, projManifest);
      await this.pruneProjectTools(now);
      return {
        saved: true,
        scope: 'project',
        path: path.relative(this.workspace, path.join(this.projectToolsDir, filename)),
      };
    }

    // Otherwise record in session scope (or project if no sessionDir).
    const targetSessionDir = this.sessionToolsDir ?? this.projectToolsDir;
    const sessManifest = await this.readManifest(targetSessionDir);
    let sessEntry = sessManifest.find((s) => s.name === safeName);
    if (sessEntry) {
      sessEntry.uses += 1;
      sessEntry.lastUsedAt = now;
      sessEntry.lastExitCode = 0;
      sessEntry.purpose = params.purpose;
      if (params.pinned !== undefined) sessEntry.pinned = params.pinned;
    } else {
      sessEntry = {
        name: safeName,
        purpose: params.purpose,
        filename,
        language: params.language,
        uses: 1,
        lastUsedAt: now,
        lastExitCode: 0,
        pinned: params.pinned,
      };
      sessManifest.push(sessEntry);
    }

    const shouldPromote =
      !this.sessionToolsDir || Boolean(sessEntry.pinned) || sessEntry.uses >= this.policy.promotionUses;

    if (shouldPromote) {
      await mkdir(this.projectToolsDir, { recursive: true });
      await writeFile(path.join(this.projectToolsDir, filename), normalizedCode, 'utf8');
      projManifest.push(sessEntry);
      await this.writeManifest(this.projectToolsDir, projManifest);
      if (this.sessionToolsDir) {
        const remaining = sessManifest.filter((s) => s.name !== safeName);
        await this.writeManifest(this.sessionToolsDir, remaining);
        await rm(path.join(this.sessionToolsDir, filename), { force: true }).catch(() => undefined);
      }
      await this.pruneProjectTools(now);
      return {
        saved: true,
        scope: 'project',
        path: path.relative(this.workspace, path.join(this.projectToolsDir, filename)),
      };
    }

    await mkdir(targetSessionDir, { recursive: true });
    await writeFile(path.join(targetSessionDir, filename), normalizedCode, 'utf8');
    await this.writeManifest(targetSessionDir, sessManifest);
    return {
      saved: true,
      scope: 'session',
      path: path.join(targetSessionDir, filename),
    };
  }

  /**
   * Records a run of an existing tool path (promotes from session -> project on reuse, or prunes on failure).
   * If a script inside .baton/tools/ or session tools/ was authored directly (e.g. via write) and succeeded,
   * registers it automatically using its header or filename.
   */
  async recordToolRunByPath(toolPath: string, exitCode: number, now = Date.now()): Promise<void> {
    const abs = path.isAbsolute(toolPath) ? toolPath : path.resolve(this.workspace, toolPath);
    const filename = path.basename(abs);
    const name = path.basename(filename, path.extname(filename));

    const proj = await this.readManifest(this.projectToolsDir);
    const pHit = proj.find((p) => p.filename === filename || p.name === name);
    if (pHit) {
      pHit.uses += 1;
      pHit.lastUsedAt = now;
      pHit.lastExitCode = exitCode;
      await this.writeManifest(this.projectToolsDir, proj);
      await this.pruneProjectTools(now);
      return;
    }

    if (this.sessionToolsDir) {
      const sess = await this.readManifest(this.sessionToolsDir);
      const sHit = sess.find((s) => s.filename === filename || s.name === name);
      if (sHit) {
        if (exitCode !== 0) return;
        const code = await readFile(path.join(this.sessionToolsDir, sHit.filename), 'utf8').catch(() => '');
        if (code) {
          await this.recordVerifiedTool({
            name: sHit.name,
            purpose: sHit.purpose,
            code,
            language: sHit.language,
            exitCode,
            pinned: sHit.pinned,
            now,
          });
        }
        return;
      }
    }

    if (exitCode !== 0) return;
    const inProjectTools = abs.startsWith(`${path.resolve(this.projectToolsDir)}${path.sep}`);
    const inSessionTools = Boolean(this.sessionToolsDir && abs.startsWith(`${path.resolve(this.sessionToolsDir)}${path.sep}`));
    if (!inProjectTools && !inSessionTools) return;

    const code = await readFile(abs, 'utf8').catch(() => '');
    if (!code) return;
    const ext = path.extname(filename).toLowerCase();
    const language: 'ts' | 'js' | 'py' = ext === '.py' ? 'py' : ext === '.js' || ext === '.mjs' ? 'js' : 'ts';
    const header = HEADER_RE.exec(code.slice(0, 600));
    const toolName = header?.[1]?.trim() || name;
    const firstComment = code.split('\n').slice(0, 5).map((l) => l.trim()).find((l) => /^(?:\/\/|#)/.test(l))?.replace(/^(?:\/\/|#)\s*/, '');
    const purpose = header?.[2]?.trim() || firstComment || `CLI tool ${filename}`;
    await this.recordVerifiedTool({
      name: toolName,
      purpose,
      code,
      language,
      exitCode: 0,
      pinned: inProjectTools,
      now,
    });
  }

  /**
   * Detects references to session or project tool scripts inside a shell command.
   */
  extractToolPathsFromCommand(command: string): string[] {
    const matches = new Set<string>();
    const re = /(?:[^\s"'`]*?(?:\.baton\/tools|\/tools)\/[a-zA-Z0-9_-]+\.(?:ts|mts|js|mjs|py))/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(command)) !== null) {
      matches.add(m[0]);
    }
    return [...matches];
  }

  async cleanupSessionTools(): Promise<void> {
    if (!this.sessionToolsDir) return;
    await rm(this.sessionToolsDir, { recursive: true, force: true }).catch(() => undefined);
  }

  /**
   * Executes a saved session or project tool in the workspace and updates promotion/pruning metrics.
   */
  async runSavedTool(
    name: string,
    input?: unknown,
    timeoutMs = 30_000,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; output?: unknown }> {
    const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const all = await this.listTools();
    const hit = all.find((t) => t.name === name || t.name === safeName);
    if (!hit) {
      throw new Error(`Unknown saved tool: ${name}`);
    }
    const fullPath = hit.scope === 'project' ? path.resolve(this.workspace, hit.path) : hit.path;
    const isPy = fullPath.endsWith('.py');
    const serializedInput = JSON.stringify(input ?? null);

    let exitCode = 0;
    let stdout = '';
    let stderr = '';
    try {
      if (isPy) {
        const res = await execFileAsync('python3', [fullPath, serializedInput], {
          cwd: this.workspace,
          env: { ...process.env, BATON_WORKSPACE: this.workspace, BATON_TOOL_INPUT: serializedInput },
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        });
        stdout = res.stdout;
        stderr = res.stderr;
      } else {
        const runnerCode = [
          'import { pathToFileURL } from "node:url";',
          `const mod = await import(${JSON.stringify(pathToFileURL(fullPath).href)});`,
          'const input = JSON.parse(process.env.BATON_TOOL_INPUT || "null");',
          'const fn = typeof mod.default === "function" ? mod.default : typeof mod.run === "function" ? mod.run : (Object.values(mod).find((v) => typeof v === "function") ?? null);',
          'if (typeof fn === "function") {',
          '  const out = await fn(input);',
          '  if (out !== undefined) console.log("__BATON_TOOL_JSON__:" + JSON.stringify(out));',
          '} else {',
          '  console.error("NO_EXPORTED_FUNCTION: export default function(input) or export function run(input)");',
          '}',
        ].join(' ');
        const res = await execFileAsync(process.execPath, ['--input-type=module', '-e', runnerCode], {
          cwd: this.workspace,
          env: { ...process.env, BATON_WORKSPACE: this.workspace, BATON_TOOL_INPUT: serializedInput },
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        });
        stdout = res.stdout;
        stderr = res.stderr;
        if (stderr.includes('NO_EXPORTED_FUNCTION:') && !stdout.trim()) {
          exitCode = 1;
        }
      }
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      exitCode = typeof e.code === 'number' ? e.code : 1;
      stdout = typeof e.stdout === 'string' ? e.stdout : '';
      stderr = typeof e.stderr === 'string' ? e.stderr : (e.message ?? String(err));
    }

    await this.recordToolRunByPath(fullPath, exitCode);
    let output: unknown;
    const marker = /^__BATON_TOOL_JSON__:(.+)$/m.exec(stdout);
    if (marker) {
      try {
        output = JSON.parse(marker[1]!);
      } catch {
        output = marker[1];
      }
      stdout = stdout.replace(marker[0], '').trim();
    }
    return { exitCode, stdout, stderr, ...(output !== undefined ? { output } : {}) };
  }
}
