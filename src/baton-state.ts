import { isDeepStrictEqual } from 'node:util';
import { link, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/* --------------------------------------------------------------------------
 * Baton State — durable, versioned, per-session baton bundle.
 *
 * Six parts (per openspec/changes/define-baton-state-and-handoffs):
 *  1. foundation   — stable system instructions, immutable original request,
 *                    versioned canonical goal.
 *  2. currentState — verified facts w/ evidence refs + labeled assumptions.
 *  3. ledger       — ordered checklist items w/ status & owner (completed kept).
 *  4. assignment   — agent/parent ids, scoped task, permitted actions/targets,
 *                    expected deliverable; names checkpoint revision + goal version.
 *  5. recent       — bounded verbatim recent conversation/tool results.
 *  6. history      — stable pointers into durable uncompacted records.
 *
 * Every accepted update is appended to durable history as a new checkpoint
 * revision. The immutable foundation/original request is never rewritten.
 *-------------------------------------------------------------------------*/

export type BatonRevision = number;

export type ChecklistStatus = 'done' | 'in-progress' | 'blocked';

export type GoalChangeSource = 'user' | 'restore';

export interface GoalRef {
  text: string;
  version: number;
}

/** 1. Foundation — stable instructions, immutable original request, versioned goal. */
export interface Foundation {
  systemInstructions: string;
  /** Immutable original request — never edited after creation. */
  originalRequest: string;
  canonicalGoal: GoalRef;
}

/** 2. Current state — verified vs assumption entries with evidence refs. */
export interface StateEntry {
  id: string;
  fact: string;
  /** Stable pointers into durable, uncompacted records. */
  evidenceRefs: string[];
  /** true = confirmed by observation/tool result; false = assumption. */
  verified: boolean;
  updatedAt: string;
}

export interface CurrentState {
  entries: StateEntry[];
  /** Drift surfaced on handoff (e.g. a fact no longer matches latest findings). */
  drift?: string;
}

/** 3. Checklist ledger — ordered items; completed items are marked, never deleted. */
export interface LedgerItem {
  id: string;
  text: string;
  status: ChecklistStatus;
  /** Agent id or 'unassigned'. */
  owner: string;
  updatedAt: string;
}

export interface ChecklistLedger {
  items: LedgerItem[];
}

/** 4. Agent assignment — scoped, revocable, names its checkpoint + goal version. */
export interface AgentAssignment {
  agentId: string;
  parentId: string | null;
  task: string;
  permittedActions: string[];
  permittedTargets: string[];
  expectedDeliverable: string;
  checkpointRevision: number;
  goalVersion: number;
}

/** 5. Bounded recent verbatim context. */
export interface RecentEntry {
  id: string;
  type: 'conversation' | 'tool_result';
  /** Verbatim content. */
  content: string;
  ts: string;
  /** Stable pointer into durable uncompacted records (e.g. events.jsonl#seq), if the entry originated from a logged event. */
  evidenceRef?: string;
}

export interface BoundedRecent {
  entries: RecentEntry[];
  limit: number;
  /** How many older items fell out of the bounded window. */
  omittedCount: number;
  /** Optional byte bound for the verbatim window (oldest dropped first to stay within it). */
  maxRecentBytes?: number;
  /** Pointer into full history for the oldest omitted item, if any. */
  oldestRef?: string;
}

/** 6. Inspectable history references. */
export interface HistoryRef {
  id: string;
  label: string;
  kind: 'event' | 'ledger' | 'spill' | 'window_reset' | 'omitted' | 'goal';
  /** Stable path/seq into a durable, uncompacted record. */
  pointer: string;
  retrievable: boolean;
}

export interface HistoryReferences {
  refs: HistoryRef[];
}

/** Explicit oversized record — never silently dropped or truncated. */
export interface OversizedRecord {
  id: string;
  reason: 'too_large' | 'giant_input' | 'omitted';
  /** Human description of what was omitted (e.g. "first N bytes", "middle"). */
  omittedWhat: string;
  /** Stable reference to retrieve the omitted portion. */
  retrieveRef: string;
  /** Whether the omitted input was later resolved/delivered. */
  resolved: boolean;
}

/** The complete six-part baton bundle. */
export interface BatonBundle {
  sessionId: string;
  revision: number;
  goalVersion: number;
  createdAt: string;
  updatedAt: string;
  foundation: Foundation;
  currentState: CurrentState;
  ledger: ChecklistLedger;
  assignment: AgentAssignment | null;
  recent: BoundedRecent;
  history: HistoryReferences;
  oversized: OversizedRecord[];
}

/** One durable checkpoint (immutable snapshot of everything except goal on restore). */
export interface CheckpointSnapshot {
  revision: number;
  goalVersion: number;
  updatedAt: string;
  foundation: Foundation;
  currentState: CurrentState;
  ledger: ChecklistLedger;
  assignment: AgentAssignment | null;
  recent: BoundedRecent;
  history: HistoryReferences;
  oversized: OversizedRecord[];
}

/** Result of applying an update. */
export interface UpdateResult {
  ok: boolean;
  /** Populated when ok === false. Describes the per-field conflict. */
  conflict?: {
    baseRevision: number;
    currentRevision: number;
    touchedFields: string[];
    conflictingFields: string[];
  };
  bundle: BatonBundle;
}

/** Result of delivering the verbatim original request. */
export interface OriginalRequestDelivery {
  kind: 'full' | 'omitted';
  /** Present when kind === 'full': the complete verbatim original request. */
  text?: string;
  /** Present when kind === 'omitted': what was left out. */
  omittedWhat?: string;
  /** Present when kind === 'omitted': reference to retrieve the omitted portion. */
  retrieveRef?: string;
  /** Whether the oversized input remains unresolved (explicitly, not dropped). */
  unresolved: boolean;
}

export interface BatonStateOptions {
  /** Max recent entries kept verbatim in the bounded window. Default 24. */
  maxRecentEntries?: number;
  /** Original requests longer than this are treated as oversized. Default 4000 chars. */
  maxOriginalChars?: number;
  /** Byte bound for the verbatim recent window. Defaults to 24 KiB. */
  maxRecentBytes?: number;
}

/**
 * Durable baton state for one session. Writes are serialized per session via a
 * module-level write queue keyed by session directory. Persistence is atomic
 * (temp file + rename) so concurrent sessions never corrupt state.
 */
export class CheckpointConflictError extends Error {
  constructor() { super('This chat’s checkpoint changed while saving. Saved history was not overwritten. Retry to resume from the saved checkpoint.'); }
}

export class BatonState {
  private readonly sessionId: string;
  private readonly sessionDir: string | null;
  private readonly maxRecentEntries: number;
  private readonly maxOriginalChars: number;
  private readonly maxRecentBytes: number | undefined;

  private bundle: BatonBundle;
  private readonly checkpoints: CheckpointSnapshot[];
  /** Last revision each top-level part was modified. */
  private readonly fieldVersions: Record<string, number>;
  private persistedRevision = 0;

  // Module-level serialization so multiple in-memory instances for the same
  // session directory cannot interleave writes.
  private static readonly sessionWriteQueues = new Map<string, Promise<void>>();

  /** Do the actual atomic write, invoked only as the tail of the shared queue. */
  private async doSave(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    const revisionsDir = path.join(dir, 'baton-checkpoints');
    await mkdir(revisionsDir, { recursive: true, mode: 0o700 });
    const snapshots = this.checkpoints.filter(snapshot => snapshot.revision > this.persistedRevision);
    const fieldVersions = { ...this.fieldVersions };
    for (const snapshot of snapshots) {
      const { systemInstructions, originalRequest, canonicalGoal } = snapshot.foundation;
      const payload = { ...snapshot, sessionId: this.sessionId, createdAt: this.bundle.createdAt, fieldVersions,
        foundation: snapshot.revision === 1 ? { systemInstructions, originalRequest, canonicalGoal } : { canonicalGoal } };
      const target = path.join(revisionsDir, `${snapshot.revision}.json`);
      const tmp = `${target}.${process.pid}.${BatonState.id()}.tmp`;
      await writeFile(tmp, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      try {
        await link(tmp, target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const { fieldVersions: _stored, ...stored } = JSON.parse(await readFile(target, 'utf8'));
        const { fieldVersions: _pending, ...pending } = payload;
        // A duplicate write of the same snapshot is already committed.
        // A different snapshot must never replace the immutable checkpoint.
        if (!isDeepStrictEqual(stored, JSON.parse(JSON.stringify(pending)))) throw new CheckpointConflictError();
      } finally { await unlink(tmp); }
      this.persistedRevision = Math.max(this.persistedRevision, snapshot.revision);
    }
  }

  private constructor(
    sessionId: string,
    sessionDir: string | null,
    bundle: BatonBundle,
    options: BatonStateOptions = {},
  ) {
    this.sessionId = sessionId;
    this.sessionDir = sessionDir;
    this.maxRecentEntries = options.maxRecentEntries ?? 24;
    this.maxOriginalChars = options.maxOriginalChars ?? 4000;
    this.maxRecentBytes = options.maxRecentBytes ?? 24 * 1024;
    this.bundle = bundle;
    this.checkpoints = [this.snapshot()];
    this.fieldVersions = this.initialFieldVersions();
  }

  private static getWriteQueue(sessionDir: string | null): Promise<void> {
    if (!sessionDir) return Promise.resolve();
    let q = BatonState.sessionWriteQueues.get(sessionDir);
    if (!q) {
      q = Promise.resolve();
      BatonState.sessionWriteQueues.set(sessionDir, q);
    }
    return q;
  }

  private static now(): string {
    return new Date().toISOString();
  }

  private static id(): string {
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  private static clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
  }

  private initialFieldVersions(): Record<string, number> {
    const r = this.bundle.revision;
    return {
      foundation: r,
      currentState: r,
      ledger: r,
      assignment: r,
      recent: r,
      history: r,
      oversized: r,
    };
  }

  private snapshot(): CheckpointSnapshot {
    return {
      revision: this.bundle.revision,
      goalVersion: this.bundle.goalVersion,
      updatedAt: this.bundle.updatedAt,
      // foundation (incl. the immutable original request) is never mutated after
      // creation, so checkpoints safely share the single reference instead of
      // re-cloning potentially huge text on every checkpoint.
      foundation: this.bundle.foundation,
      currentState: BatonState.clone(this.bundle.currentState),
      ledger: BatonState.clone(this.bundle.ledger),
      assignment: BatonState.clone(this.bundle.assignment),
      recent: BatonState.clone(this.bundle.recent),
      history: BatonState.clone(this.bundle.history),
      oversized: BatonState.clone(this.bundle.oversized),
    };
  }

  private readonlyBundle(): BatonBundle {
    return BatonState.clone(this.bundle);
  }

  /*..........................................................................*/
  /* Construction                                                           */
  /*..........................................................................*/

  /**
   * Create a new baton bundle. The foundation/original request is written
   * immutably at revision 1 and is never edited afterwards.
   */
  static create(params: {
    sessionId: string;
    sessionDir?: string | null;
    systemInstructions: string;
    originalRequest: string;
    goal: string;
    agentId: string;
    parentId?: string | null;
    task: string;
    permittedActions?: string[];
    permittedTargets?: string[];
    expectedDeliverable?: string;
    options?: BatonStateOptions;
  }): BatonState {
    const now = BatonState.now();
    const revision = 1;
    const goalVersion = 1;
    const bundle: BatonBundle = {
      sessionId: params.sessionId,
      revision,
      goalVersion,
      createdAt: now,
      updatedAt: now,
      foundation: {
        systemInstructions: params.systemInstructions,
        originalRequest: params.originalRequest,
        canonicalGoal: { text: params.goal, version: goalVersion },
      },
      currentState: { entries: [] },
      ledger: {
        items: [
          {
            id: BatonState.id(),
            text: params.task,
            status: 'in-progress',
            owner: params.agentId,
            updatedAt: now,
          },
        ],
      },
      assignment: {
        agentId: params.agentId,
        parentId: params.parentId ?? null,
        task: params.task,
        permittedActions: params.permittedActions ?? [],
        permittedTargets: params.permittedTargets ?? [],
        expectedDeliverable: params.expectedDeliverable ?? '',
        checkpointRevision: revision,
        goalVersion,
      },
      recent: { entries: [], limit: params.options?.maxRecentEntries ?? 24, omittedCount: 0 },
      history: { refs: [] },
      oversized: [],
    };
    return new BatonState(params.sessionId, params.sessionDir ?? null, bundle, params.options);
  }

  /**
   * Reload baton state from durable per-session storage. Returns null when no
   * stored baton exists for the directory.
   */
  static async load(sessionDir: string): Promise<BatonState | null> {
    const optionalRead = async (file: string) => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const raw = await optionalRead(path.join(sessionDir, 'baton-state.json'));
    const legacy = raw ? JSON.parse(raw) as BatonBundle & { checkpoints?: CheckpointSnapshot[]; fieldVersions?: Record<string, number> } : undefined;
    const dir = path.join(sessionDir, 'baton-checkpoints');
    const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const revisions = files.filter(file => /^\d+\.json$/.test(file)).sort((a, b) => parseInt(a) - parseInt(b));
    let latest = legacy;
    const checkpoints = new Map((legacy?.checkpoints ?? []).map(snapshot => [snapshot.revision, snapshot]));
    const first = revisions[0] ? JSON.parse(await readFile(path.join(dir, revisions[0]), 'utf8')) : undefined;
    const immutable = first?.foundation?.systemInstructions !== undefined ? first.foundation : legacy?.foundation;
    for (const file of revisions) {
      const snapshot = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
      if (!immutable) throw new Error('Baton foundation is missing');
      snapshot.foundation = { ...immutable, canonicalGoal: snapshot.foundation.canonicalGoal };
      checkpoints.set(snapshot.revision, snapshot);
      if (!latest || snapshot.revision >= latest.revision) latest = snapshot;
    }
    if (!latest) return null;
    const state = new BatonState(latest.sessionId, sessionDir, latest);
    if (checkpoints.size) state.checkpoints.splice(0, 1, ...[...checkpoints.values()].sort((a, b) => a.revision - b.revision));
    Object.assign(state.fieldVersions, latest.fieldVersions);
    state.persistedRevision = latest.revision;
    return state;
  }

  /** Persist the current bundle and history durably (atomic, serialized). */
  async save(): Promise<void> {
    if (!this.sessionDir) return;
    const dir = this.sessionDir;
    // Append to the module-level shared queue for this directory so all
    // BatonState instances (and concurrent calls) serialize on one chain.
    const prev = BatonState.sessionWriteQueues.get(dir) ?? Promise.resolve();
    const next = prev.then(() => this.doSave(dir));
    const settled = next.catch(() => undefined);
    BatonState.sessionWriteQueues.set(dir, settled);
    try { await next; } finally { if (BatonState.sessionWriteQueues.get(dir) === settled) BatonState.sessionWriteQueues.delete(dir); }
  }

  /*..........................................................................*/
  /* Read-only accessors                                                    */
  /*..........................................................................*/

  /** Current baton bundle (deep clone — callers cannot mutate internal state). */
  getBundle(): BatonBundle {
    return this.readonlyBundle();
  }

  getRevision(): number {
    return this.bundle.revision;
  }

  getGoalVersion(): number {
    return this.bundle.goalVersion;
  }

  getGoal(): string {
    return this.bundle.foundation.canonicalGoal.text;
  }

  getSystemInstructions(): string {
    return this.bundle.foundation.systemInstructions;
  }

  /** The immutable original request — never edited after creation. */
  getOriginalRequest(): string {
    return this.bundle.foundation.originalRequest;
  }

  getAssignment(): AgentAssignment | null {
    return this.bundle.assignment ? { ...this.bundle.assignment } : null;
  }

  getCheckpoints(): CheckpointSnapshot[] {
    return this.checkpoints.map((c) => BatonState.clone(c));
  }

  /** Retrieve a recent entry by id from the current bounded window or any immutable checkpoint. Returns a clone. */
  getRecentEntry(id: string): RecentEntry | null {
    const current = this.bundle.recent.entries.find((e) => e.id === id);
    if (current) return BatonState.clone(current);
    for (const checkpoint of this.checkpoints) {
      const found = checkpoint.recent.entries.find((e) => e.id === id);
      if (found) return BatonState.clone(found);
    }
    return null;
  }

  /** Is the working goal still in sync with the canonical goal version? */
  goalIsCanonical(goalVersion: number): boolean {
    return goalVersion === this.bundle.goalVersion;
  }

  /*..........................................................................*/
  /* Verbatim original request delivery (safe, never silently truncated)     */
  /*..........................................................................*/

  /**
   * Deliver the verbatim original request to an agent. When it cannot fit
   * within limits, report exactly what was omitted and give a reference to
   * retrieve it; never silently truncate.
   */
  deliverOriginalRequest(options: {
    maxOriginalChars?: number;
    fit?: (originalLength: number, limit: number) => boolean;
    retrieveRef?: string;
  } = {}): OriginalRequestDelivery {
    const original = this.bundle.foundation.originalRequest;
    const limit = options.maxOriginalChars ?? this.maxOriginalChars;
    const fits = options.fit
      ? options.fit(original.length, limit)
      : original.length <= limit;
    if (fits) {
      return { kind: 'full', text: original, unresolved: false };
    }
    const head = original.slice(0, Math.floor(limit * 0.45));
    const tail = original.slice(-Math.floor(limit * 0.45));
    const recordId = BatonState.id();
    const retrieveRef = options.retrieveRef ?? `baton://oversized/${recordId}`;
    this.recordOversizedRecord({ baseRevision: this.bundle.revision, reason: 'too_large',
      omittedWhat: `middle of a ${original.length}-character original request (head and tail shown)`, retrieveRef });
    return {
      kind: 'omitted',
      omittedWhat: `middle of original request (${original.length} chars; ${limit} inline)`,
      retrieveRef,
      unresolved: true,
      text: `${head}\n... [original request truncated in the middle — ${original.length} chars total; head+tail shown above] ...\n${tail}`,
    };
  }

  /** Mark a previously oversized record as resolved/delivered. */
  resolveOversized(recordId: string): boolean {
    const record = this.bundle.oversized.find((o) => o.id === recordId);
    if (!record) return false;
    return this.applyUpdate({ baseRevision: this.bundle.revision, touchedFields: ['oversized'],
      apply: () => { record.resolved = true; this.fieldVersions.oversized = this.bundle.revision; } }).ok;
  }

  getOversizedRecords(): OversizedRecord[] {
    return this.bundle.oversized.map((o) => ({ ...o }));
  }

  /**
   * Explicitly record an oversized/giant input for a first or later user message
   * (e.g. spilled to `spill/original-request.txt` for model retrieval). Never
   * dropped silently.
   */
  recordOversizedRecord(params: {
    baseRevision: number;
    reason: 'too_large' | 'giant_input' | 'omitted';
    omittedWhat: string;
    retrieveRef: string;
    resolved?: boolean;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['oversized'],
      apply: (nextRevision) => {
        this.bundle.oversized.push({
          id: BatonState.id(),
          reason: params.reason,
          omittedWhat: params.omittedWhat,
          retrieveRef: params.retrieveRef,
          resolved: params.resolved ?? false,
        });
        this.fieldVersions.oversized = nextRevision;
        return true;
      },
    });
  }

  /*..........................................................................*/
  /* Goal revision (only a user goal change bumps the goal version)         */
  /*..........................................................................*/

  /**
   * Revise the canonical goal. Creates a new checkpoint revision and bumps the
   * goal version. The immutable original request and system instructions stay
   * stable.
   */
  /** Derive a readable initial goal without changing the immutable source or goal version. */
  distillInitialGoal(goal: string): void {
    this.bundle.revision += 1;
    this.bundle.updatedAt = BatonState.now();
    this.bundle.foundation = { ...this.bundle.foundation, canonicalGoal: { text: goal, version: this.bundle.goalVersion } };
    this.fieldVersions.foundation = this.bundle.revision;
    this.checkpoints.push(this.snapshot());
  }

  reviseGoal(newGoal: string, source: GoalChangeSource = 'user'): BatonBundle {
    const now = BatonState.now();
    this.bundle.revision += 1;
    this.bundle.goalVersion += 1;
    this.bundle.updatedAt = now;
    this.bundle.foundation = { ...this.bundle.foundation, canonicalGoal: { text: newGoal, version: this.bundle.goalVersion } };
    this.fieldVersions.foundation = this.bundle.revision;
    this.recordHistoryRefUnchecked({
      label: `Canonical goal revised (v${this.bundle.goalVersion})`,
      kind: 'goal',
      pointer: `revision:${this.bundle.revision}`,
      retrievable: true,
    });
    this.checkpoints.push(this.snapshot());
    return this.readonlyBundle();
  }

  /*..........................................................................*/
  /* Current state — verification / drift                                   */
  /*..........................................................................*/

  /**
   * Replace current-state entries. Each entry is explicitly labeled verified
   * (confirmed by observation/tool result) or assumption (not yet confirmed).
   * Returns an update result so callers can detect conflicts.
   */
  setCurrentState(params: {
    baseRevision: number;
    entries: StateEntry[];
    drift?: string;
  }): UpdateResult {
    const result = this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['currentState'],
      apply: (nextRevision) => {
        this.bundle.currentState = {
          entries: params.entries.map((e) => ({ ...e, updatedAt: e.updatedAt || BatonState.now() })),
          drift: params.drift,
        };
        this.fieldVersions.currentState = nextRevision;
        return true;
      },
    });
    return result;
  }

  /** Mark a single state entry verified/unverified with an evidence ref. */
  setEntryVerified(entryId: string, verified: boolean, evidenceRef?: string): UpdateResult {
    const entry = this.bundle.currentState.entries.find((e) => e.id === entryId);
    if (!entry) {
      return { ok: false, bundle: this.readonlyBundle() };
    }
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['currentState'],
      apply: (nextRevision) => {
        entry.verified = verified;
        if (evidenceRef) entry.evidenceRefs = Array.from(new Set([...entry.evidenceRefs, evidenceRef]));
        entry.updatedAt = BatonState.now();
        this.fieldVersions.currentState = nextRevision;
        return true;
      },
    });
  }

  surfaceDrift(drift: string): UpdateResult {
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['currentState'],
      apply: (nextRevision) => {
        this.bundle.currentState.drift = drift;
        this.fieldVersions.currentState = nextRevision;
        return true;
      },
    });
  }

  /*..........................................................................*/
  /* Checklist ledger — completed items retained, never deleted            */
  /*..........................................................................*/

  addLedgerItem(params: {
    baseRevision: number;
    text: string;
    status?: ChecklistStatus;
    owner?: string;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['ledger'],
      apply: (nextRevision) => {
        const item: LedgerItem = {
          id: BatonState.id(),
          text: params.text,
          status: params.status ?? 'in-progress',
          owner: params.owner ?? 'unassigned',
          updatedAt: BatonState.now(),
        };
        this.bundle.ledger.items.push(item);
        this.fieldVersions.ledger = nextRevision;
        return true;
      },
    });
  }

  markLedgerDone(itemId: string, note?: string): UpdateResult {
    const item = this.bundle.ledger.items.find((i) => i.id === itemId);
    if (!item) return { ok: false, bundle: this.readonlyBundle() };
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['ledger'],
      apply: (nextRevision) => {
        item.status = 'done';
        if (note) item.text = `${item.text} — ${note}`;
        item.updatedAt = BatonState.now();
        this.fieldVersions.ledger = nextRevision;
        return true;
      },
    });
  }

  setLedgerItemOwner(itemId: string, owner: string): UpdateResult {
    const item = this.bundle.ledger.items.find((i) => i.id === itemId);
    if (!item) return { ok: false, bundle: this.readonlyBundle() };
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['ledger'],
      apply: (nextRevision) => {
        item.owner = owner;
        item.updatedAt = BatonState.now();
        this.fieldVersions.ledger = nextRevision;
        return true;
      },
    });
  }

  /** Never deletes completed items; only archives status changes. */
  getLedgerItems(): LedgerItem[] {
    return this.bundle.ledger.items.map((i) => ({ ...i }));
  }

  /**
   * Replace/sync the ledger with the supplied items while preserving every
   * completed item (completed items are marked, never deleted).
   *
   * Items may carry a stable `id` (e.g. a TaskLedger id). Items are deduplicated
   * against the existing ledger by stable id, then by text, so later tasks that
   * reuse ids/text do not create duplicates. Returns no diff (no revision bump
   * or checkpoint) when nothing changed.
   */
  syncLedger(params: {
    baseRevision: number;
    items: Array<{ id?: string; text: string; status?: ChecklistStatus; owner?: string }>;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['ledger'],
      apply: (nextRevision) => {
        const done = this.bundle.ledger.items.filter((i) => i.status === 'done');
        const now = BatonState.now();
        const next: LedgerItem[] = [...done];
        let changed = next.length !== this.bundle.ledger.items.length;
        for (const it of params.items) {
          const exists = this.bundle.ledger.items.some(
            (i) => (it.id && i.id === it.id) || (!it.id && i.text === it.text),
          );
          if (exists) continue;
          next.push({
            id: it.id ?? BatonState.id(),
            text: it.text,
            status: it.status ?? 'in-progress',
            owner: it.owner ?? 'unassigned',
            updatedAt: now,
          });
          changed = true;
        }
        this.bundle.ledger.items = next;
        this.fieldVersions.ledger = nextRevision;
        return changed;
      },
    });
  }

  /*..........................................................................*/
  /* Agent assignment — scoped, names checkpoint revision + goal version   */
  /*..........................................................................*/

  setAssignment(params: {
    baseRevision: number;
    agentId: string;
    parentId?: string | null;
    task: string;
    permittedActions?: string[];
    permittedTargets?: string[];
    expectedDeliverable?: string;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['assignment'],
      apply: (nextRevision) => {
        this.bundle.assignment = {
          agentId: params.agentId,
          parentId: params.parentId ?? null,
          task: params.task,
          permittedActions: params.permittedActions ?? [],
          permittedTargets: params.permittedTargets ?? [],
          expectedDeliverable: params.expectedDeliverable ?? '',
          checkpointRevision: nextRevision,
          goalVersion: this.bundle.goalVersion,
        };
        this.fieldVersions.assignment = nextRevision;
        return true;
      },
    });
  }

  /*..........................................................................*/
  /* Bounded recent verbatim context                                       */
  /*..........................................................................*/

  addRecentEntry(params: {
    baseRevision: number;
    type: 'conversation' | 'tool_result';
    content: string;
    evidenceRef?: string;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: params.baseRevision,
      touchedFields: ['recent'],
      apply: (nextRevision) => {
        const entry: RecentEntry = {
          id: BatonState.id(),
          type: params.type,
          content: params.content,
          ts: BatonState.now(),
          ...(params.evidenceRef ? { evidenceRef: params.evidenceRef } : {}),
        };
        this.bundle.recent.entries.push(entry);
        const maxBytes = this.bundle.recent.maxRecentBytes ?? this.maxRecentBytes;
        while (
          this.bundle.recent.entries.length > this.bundle.recent.limit ||
          (maxBytes != null &&
            this.bundle.recent.entries.reduce((sum, e) => sum + Buffer.byteLength(e.content), 0) >
              maxBytes)
        ) {
          const dropped = this.bundle.recent.entries.shift()!;
          this.bundle.recent.omittedCount += 1;
          this.recordHistoryRefUnchecked({
            label: `Omitted recent entry ${dropped.id}`,
            kind: 'omitted',
            pointer: dropped.evidenceRef ?? `recent:${dropped.id}`,
            retrievable: Boolean(dropped.evidenceRef),
          });
        }
        this.fieldVersions.recent = nextRevision;
        return true;
      },
    });
  }

  setRecentLimit(limit: number): UpdateResult {
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['recent'],
      apply: (nextRevision) => {
        this.bundle.recent.limit = Math.max(1, limit);
        while (this.bundle.recent.entries.length > this.bundle.recent.limit) {
          const dropped = this.bundle.recent.entries.shift()!;
          this.bundle.recent.omittedCount += 1;
          this.recordHistoryRefUnchecked({
            label: `Omitted recent entry ${dropped.id}`,
            kind: 'omitted',
            pointer: dropped.evidenceRef ?? `recent:${dropped.id}`,
            retrievable: Boolean(dropped.evidenceRef),
          });
        }
        this.fieldVersions.recent = nextRevision;
        return true;
      },
    });
  }

  /*..........................................................................*/
  /* History references — stable pointers into durable uncompacted records  */
  /*..........................................................................*/

  recordHistoryRef(params: {
    label: string;
    kind: HistoryRef['kind'];
    pointer: string;
    retrievable?: boolean;
  }): UpdateResult {
    return this.applyUpdate({
      baseRevision: this.bundle.revision,
      touchedFields: ['history'],
      apply: (nextRevision) => {
        this.recordHistoryRefUnchecked(params);
        this.fieldVersions.history = nextRevision;
        return true;
      },
    });
  }

  private recordHistoryRefUnchecked(params: {
    label: string;
    kind: HistoryRef['kind'];
    pointer: string;
    retrievable?: boolean;
  }): void {
    this.bundle.history.refs.push({
      id: BatonState.id(),
      label: params.label,
      kind: params.kind,
      pointer: params.pointer,
      retrievable: params.retrievable ?? true,
    });
  }

  getHistoryRefs(): HistoryRef[] {
    return this.bundle.history.refs.map((r) => ({ ...r }));
  }

  /*..........................................................................*/
  /* Update application with per-field conflict detection                   */
  /*..........................................................................*/

  private applyUpdate(params: {
    baseRevision: number;
    touchedFields: string[];
    /**
     * Apply the mutation. Receives the next revision number so that
     * fieldVersions / checkpointRevision capture the new (post-bump) revision.
     * Return false when the update made no diff (skip revision bump + checkpoint).
     */
    apply: (nextRevision: number) => boolean;
  }): UpdateResult {
    const { baseRevision, touchedFields } = params;
    const current = this.bundle.revision;
    const nextRevision = current + 1;

    // Conflict detection per touched field: a touched field conflicts if it was
    // modified after the base revision the proposal was built on. Edits to
    // non-touched fields (even on a stale base) can still merge.
    const conflictingFields = touchedFields.filter((f) => {
      const last = this.fieldVersions[f];
      return typeof last === 'number' && last > baseRevision;
    });

    if (conflictingFields.length > 0) {
      return {
        ok: false,
        conflict: {
          baseRevision,
          currentRevision: current,
          touchedFields,
          conflictingFields,
        },
        bundle: this.readonlyBundle(),
      };
    }

    const changed = params.apply(nextRevision);
    if (!changed) {
      // No diff: no revision bump, no checkpoint, no save.
      return { ok: true, bundle: this.readonlyBundle() };
    }

    this.bundle.revision = nextRevision;
    this.bundle.updatedAt = BatonState.now();
    this.checkpoints.push(this.snapshot());
    // Persistence is explicit: callers (root) await save(). No fire-and-forget.
    return { ok: true, bundle: this.readonlyBundle() };
  }

  /*..........................................................................*/
  /* Restore — new revision preserving the current goal                     */
  /*..........................................................................*/

  /**
   * Restore an old checkpoint as a new revision. History is never rewritten and
   * the current canonical goal is preserved (an old goal is never silently
   * reinstated). Returns the new bundle.
   */
  restoreRevision(targetRevision: number): BatonBundle {
    const target = this.checkpoints.find((c) => c.revision === targetRevision);
    if (!target) throw new Error(`Unknown baton checkpoint revision ${targetRevision}`);

    const now = BatonState.now();
    this.bundle.revision += 1;
    this.bundle.updatedAt = now;
    // Preserve the current canonical goal — do not reinstate an old goal.
    const preservedGoal = this.bundle.foundation.canonicalGoal;
    const preservedGoalVersion = this.bundle.goalVersion;

    this.bundle.foundation = { ...target.foundation, canonicalGoal: preservedGoal };
    this.bundle.currentState = BatonState.clone(target.currentState);
    this.bundle.ledger = BatonState.clone(target.ledger);
    this.bundle.assignment = target.assignment
      ? { ...target.assignment, checkpointRevision: this.bundle.revision, goalVersion: preservedGoalVersion }
      : null;
    this.bundle.recent = BatonState.clone(target.recent);
    this.bundle.history = BatonState.clone(target.history);
    this.bundle.oversized = BatonState.clone(target.oversized);
    this.bundle.goalVersion = preservedGoalVersion;

    this.fieldVersions.foundation = this.bundle.revision;
    this.fieldVersions.currentState = this.bundle.revision;
    this.fieldVersions.ledger = this.bundle.revision;
    this.fieldVersions.assignment = this.bundle.revision;
    this.fieldVersions.recent = this.bundle.revision;
    this.fieldVersions.history = this.bundle.revision;
    this.fieldVersions.oversized = this.bundle.revision;

    this.recordHistoryRefUnchecked({
      label: `Restored checkpoint revision ${targetRevision} as new revision ${this.bundle.revision} (goal v${preservedGoalVersion} preserved)`,
      kind: 'goal',
      pointer: `revision:${this.bundle.revision}`,
      retrievable: true,
    });
    this.checkpoints.push(this.snapshot());
    return this.readonlyBundle();
  }
}
