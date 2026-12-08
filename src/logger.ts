import type { ContextSnapshot } from './token-budget.ts';
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { SessionEvent, SessionMeta } from './types.ts';
import { TaskLedger } from './progress-ledger.ts';

export function slugifyWorkspace(workspace: string): string {
  const base = path.basename(path.resolve(workspace)) || 'workspace';
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'workspace';
}

export class ConversationLogger {
  private readonly logRoot: string;

  constructor(logRoot: string) {
    this.logRoot = logRoot;
  }

  getSessionDir(meta: Pick<SessionMeta, 'workspaceSlug' | 'date' | 'sessionId'>): string {
    return path.join(this.logRoot, meta.workspaceSlug, meta.date, meta.sessionId);
  }

  async createSession(params: {
    sessionId: string;
    workspace: string | null;
    goal: string;
    model: string;
    providerId?: string;
    promptCache?: SessionMeta['promptCache'];
    targetContextLimit: number;
    charsPerToken: number;
  }): Promise<{ dir: string; meta: SessionMeta }> {
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const meta: SessionMeta = {
      sessionId: params.sessionId,
      workspace: params.workspace === null ? null : path.resolve(params.workspace),
      workspaceSlug: params.workspace === null ? 'no-project' : slugifyWorkspace(params.workspace),
      date,
      goal: params.goal,
      status: 'active',
      model: params.model,
      providerId: params.providerId,
      promptCache: params.promptCache,
      targetContextLimit: params.targetContextLimit,
      charsPerToken: params.charsPerToken,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      resets: 0,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    const dir = this.getSessionDir(meta);
    await mkdir(path.join(dir, 'spill'), { recursive: true });
    await mkdir(path.join(dir, 'subagents'), { recursive: true });
    if (meta.workspace === null) await mkdir(path.join(dir, 'scratch'), { mode: 0o700, recursive: true });
    await this.writeMetaAtomic(dir, meta);
    return { dir, meta };
  }

  /**
   * Lock-free atomic meta.json update via temp file + rename so parallel sessions never corrupt state.
   */
  async writeMetaAtomic(sessionDir: string, meta: SessionMeta): Promise<void> {
    meta.updatedAt = new Date().toISOString();
    const metaPath = path.join(sessionDir, 'meta.json');
    const tmpPath = `${metaPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmpPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    await rename(tmpPath, metaPath);
  }

  async writeLedgerSnapshot(sessionDir: string, ledgerRaw: string): Promise<void> {
    const ledgerPath = path.join(sessionDir, 'ledger.txt');
    const tmpPath = `${ledgerPath}.tmp.${process.pid}`;
    await writeFile(tmpPath, ledgerRaw.endsWith('\n') ? ledgerRaw : `${ledgerRaw}\n`, 'utf8');
    await rename(tmpPath, ledgerPath);
  }

  async writeContext(dir: string, context: ContextSnapshot): Promise<void> {
    const temporary = path.join(dir, 'context.tmp');
    await writeFile(temporary, JSON.stringify(context), { mode: 0o600 });
    await rename(temporary, path.join(dir, 'context.json'));
  }

  async readContext(dir: string): Promise<ContextSnapshot | undefined> {
    try { return JSON.parse(await readFile(path.join(dir, 'context.json'), 'utf8')); }
    catch { return undefined; }
  }

  async appendEvent(sessionDir: string, event: SessionEvent): Promise<void> {
    const eventsPath = path.join(sessionDir, 'events.jsonl');
    await appendFile(eventsPath, JSON.stringify(event) + '\n', 'utf8');
  }

  async readSubagentEvents(sessionDir: string, workerId: string): Promise<unknown[] | null> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(workerId)) return null;
    try {
      const raw = await readFile(path.join(sessionDir, 'subagents', `${workerId}.jsonl`), 'utf8');
      return raw.split('\n').flatMap(line => {
        try { return line.trim() ? [JSON.parse(line)] : []; } catch { return [{ type: 'incomplete_record' }]; }
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return null;
    }
  }

  async listSubagentIds(sessionDir: string): Promise<string[]> {
    const entries = await readdir(path.join(sessionDir, 'subagents'), { withFileTypes: true })
      .catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return []; throw err; });
    return entries.filter(entry => entry.isFile() && /^[a-zA-Z0-9_-]{1,100}\.jsonl$/.test(entry.name))
      .map(entry => entry.name.slice(0, -6));
  }

  appendWorkerAction(sessionDir: string, workerId: string, event: object): void {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(workerId)) throw new Error('Invalid worker id');
    const dir = path.join(sessionDir, 'subagents');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(path.join(dir, `${workerId}.jsonl`), JSON.stringify(event) + '\n', { mode: 0o600, flush: true });
  }

  async appendSubagentEvent(sessionDir: string, workerId: string, event: Record<string, unknown>): Promise<void> {
    const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const subPath = path.join(sessionDir, 'subagents', `${safeId}.jsonl`);
    await mkdir(path.dirname(subPath), { recursive: true });
    await appendFile(subPath, JSON.stringify(event) + '\n', 'utf8');
  }

  /**
   * Lists sessions by scanning per-session meta.json files (zero shared index contention).
   */
  async listSessions(): Promise<Array<{ dir: string; meta: SessionMeta }>> {
    const results: Array<{ dir: string; meta: SessionMeta }> = [];
    let workspaces: string[];
    try {
      workspaces = await readdir(this.logRoot);
    } catch {
      return [];
    }

    for (const ws of workspaces) {
      const wsDir = path.join(this.logRoot, ws);
      let dates: string[];
      try {
        dates = await readdir(wsDir);
      } catch {
        continue;
      }
      for (const date of dates) {
        const dateDir = path.join(wsDir, date);
        let sessions: string[];
        try {
          sessions = await readdir(dateDir);
        } catch {
          continue;
        }
        for (const sid of sessions) {
          const sDir = path.join(dateDir, sid);
          try {
            const raw = await readFile(path.join(sDir, 'meta.json'), 'utf8');
            const meta = JSON.parse(raw) as SessionMeta;
            results.push({ dir: sDir, meta });
          } catch {
            continue;
          }
        }
      }
    }

    results.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
    return results;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const found = (await this.listSessions()).find((s) => s.meta.sessionId === sessionId);
    if (!found) return false;
    await rm(found.dir, { recursive: true, force: true });
    return true;
  }

  /**
   * Fast session resume: loads meta.json, ledger.txt, and events since the latest window_reset.
   */
  async resumeSession(sessionId: string): Promise<{
    dir: string;
    meta: SessionMeta;
    ledger: TaskLedger;
    postResetEvents: SessionEvent[];
    events: SessionEvent[];
    allEventsCount: number;
    lastStateSummary: string;
    lastGuideBlock: string;
    resetLiveTurns?: import('./types.ts').ChatMessage[];
  } | null> {
    const sessions = await this.listSessions();
    const found = sessions.find((s) => s.meta.sessionId === sessionId);
    if (!found) return null;

    let ledger = new TaskLedger(found.meta.goal);
    try {
      const ledgerRaw = await readFile(path.join(found.dir, 'ledger.txt'), 'utf8');
      if (ledgerRaw.trim()) ledger = TaskLedger.parseRaw(ledgerRaw);
    } catch {
      // Keep default ledger if not written yet.
    }

    const events: SessionEvent[] = [];
    try {
      const raw = await readFile(path.join(found.dir, 'events.jsonl'), 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line) as SessionEvent);
        } catch {
          continue;
        }
      }
    } catch {
      // Empty session.
    }

    let lastResetIdx = -1;
    let lastStateSummary = '';
    let lastGuideBlock = '';
    let resetLiveTurns: import('./types.ts').ChatMessage[] | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'window_reset') {
        lastResetIdx = i;
        const data = events[i]!.data;
        if (typeof data.stateSummary === 'string') lastStateSummary = data.stateSummary;
        if (typeof data.guideBlock === 'string') lastGuideBlock = data.guideBlock;
        if (Array.isArray(data.liveTurns)) resetLiveTurns = data.liveTurns as import('./types.ts').ChatMessage[];
        break;
      }
    }

    return {
      dir: found.dir,
      meta: found.meta,
      ledger,
      postResetEvents: lastResetIdx >= 0 ? events.slice(lastResetIdx + 1) : events,
      events,
      allEventsCount: events.length,
      lastStateSummary,
      lastGuideBlock,
      resetLiveTurns,
    };
  }
}
