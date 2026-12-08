import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  BatonConfig,
  ProviderConfig,
  SubagentOutcome,
  SubagentRequest,
  WorkerAssignment,
  WorkerEvent,
  WorkerInfo,
  PoolConfig,
  PoolStatus,
  QueuedPoolAction,
  WorkerStatus,
} from './types.ts';
import { ResourcePoolScheduler } from './subagents.ts';

/** Read-only Pi actions that a restricted worker may perform. */
const READ_ONLY_ACTIONS = new Set(['read', 'render_artifact']);

function isReadOnlyAssignment(assignment: WorkerAssignment): boolean {
  return Boolean(assignment.restricted) ||
    (assignment.permittedActions.length > 0 &&
      assignment.permittedActions.every((a) => READ_ONLY_ACTIONS.has(a)));
}

/** Enforces read-only execution: returns false if any disallowed action is requested. */
export function isActionPermitted(assignment: WorkerAssignment, action: string): boolean {
  if (assignment.mode === 'edit') return (action === 'read' || action === 'edit') && assignment.permittedActions.includes(action);
  if (!isReadOnlyAssignment(assignment)) return true;
  return READ_ONLY_ACTIONS.has(action) && assignment.permittedActions.includes(action);
}

/**
 * Resolves a requested path against the worker's scoped root and returns the
 * realpath if it lies within scope, otherwise null. Uses realpath so symlinks
 * cannot escape the scoped directory. The artifact action (render_artifact) is
 * handled separately from read (see isActionPermitted).
 */
export function resolveScopedPath(assignment: WorkerAssignment, requestedPath: string, workspace = assignment.scope): string | null {
  try {
    const scopeRoot = realpathSync(workspace);
    const resolved = realpathSync(path.resolve(scopeRoot, requestedPath));
    if (resolved === scopeRoot || resolved.startsWith(`${scopeRoot}${path.sep}`)) {
      if (assignment.files && !assignment.files.some(entry => {
        try { return realpathSync(path.resolve(scopeRoot, entry.path)) === resolved; } catch { return false; }
      })) return null;
      return resolved;
    }
  } catch {
    // Scope root or target does not resolve -> out of scope.
  }
  return null;
}

/**
 * WorkerPool manages the lifecycle of subagent workers.
 *
 * Coordination invariants (from the OpenSpec subagent-orchestration delta):
 * - The harness (pool) makes all delegation / resume / redirect / stop / add
 *   decisions; no separate decision model is introduced.
 * - Workers use the same selected model as the caller initially.
 * - Every worker action is recorded durably via an event callback.
 * - Work pauses on a material goal change / ambiguity; no new action starts
 *   while paused. In-flight actions are softly drained (allowed to finish
 *   safely; no rollback assumed).
 * - Resume / redirect / stop / add are queued and validated against the
 *   current baton revision and goal version. Stale results are retained as
 *   evidence but not accepted as current without review.
 * - Uncertain routing is broadcast to active agents and the parent is notified.
 * - The shared pool counts main too (root registers main); a weighted cap plus
 *   active count bounds concurrency and avoids unbounded waits when main awaits
 *   a worker.
 */
export class WorkerPool {
  private readonly config: PoolConfig;
  private readonly scheduler: ResourcePoolScheduler;
  private readonly workers = new Map<string, WorkerInfo>();
  private readonly assignments = new Map<string, WorkerAssignment>();
  private readonly executors = new Map<string, (workerId: string, assignment: WorkerAssignment, signal: AbortSignal) => Promise<SubagentOutcome>>();
  /** Per-attempt abort controllers: stop interrupts cancellable in-flight actions. */
  private readonly controllers = new Map<string, AbortController>();
  private readonly stopRequested = new Set<string>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly eventCallbacks = new Set<(ev: WorkerEvent) => void>();
  private readonly events: WorkerEvent[] = [];
  /** Durable event sink (e.g. root appendFileSync). Invoked synchronously,
   *  without swallowing errors, before/at each dispatch gate. */
  private readonly eventSinks = new Set<(ev: WorkerEvent) => void>();
  private readonly queue: QueuedPoolAction[] = [];
  private readonly pendingAdds = new Map<string, { assignment: WorkerAssignment; queuedAt: string }>();
  private readonly outcomes = new Map<string, SubagentOutcome>();
  private readonly settlements = new Map<string, {
    promise: Promise<SubagentOutcome>;
    resolve: (o: SubagentOutcome) => void;
    reject: (err: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();

  private goalVersion = 0;
  private batonRevision = randomUUID();
  private paused = false;
  private pauseReason = '';
  /** Incremented on every pause so in-flight workers started before a pause
   *  are treated as stale once they resolve. */
  private pauseGeneration = 0;
  private mainRegistered = false;
  /** Generation at which each worker was started; used to invalidate old results. */
  private readonly workerGeneration = new Map<string, number>();

  constructor(config: PoolConfig, scheduler?: ResourcePoolScheduler) {
    this.config = {
      totalBudget: Math.max(4096, config.totalBudget),
      workerReserve: Math.max(0, config.workerReserve ?? 0),
      maxConcurrentWorkers: Math.max(1, config.maxConcurrentWorkers ?? 4),
      mainReserve: Math.max(0, config.mainReserve ?? 0),
      weightPerWorker: Math.max(1, config.weightPerWorker ?? 1),
    };
    this.scheduler =
      scheduler ??
      new ResourcePoolScheduler(this.config.totalBudget - this.config.mainReserve);
  }

  /* ------------------------------------------------------------------ */
  /* Version / goal coordination                                        */
  /* ------------------------------------------------------------------ */

  setGoalVersion(version: number): void {
    this.goalVersion = Math.max(0, version);
    this.dropStalePendingAdds();
  }

  getGoalVersion(): number {
    return this.goalVersion;
  }

  setBatonRevision(revision: string): void {
    this.batonRevision = revision || randomUUID();
    this.dropStalePendingAdds();
  }

  getBatonRevision(): string {
    return this.batonRevision;
  }

  /**
   * Drop queued 'add' assignments whose snapshot no longer matches the current
   * pool version. Running/in-flight workers keep their own assignment snapshot,
   * so routine log/checklist progress does not invalidate concurrent
   * independent work.
   */
  private dropStalePendingAdds(): void {
    for (const [id, entry] of this.pendingAdds.entries()) {
      if (
        entry.assignment.checkpointRevision !== this.batonRevision ||
        entry.assignment.goalVersion !== this.goalVersion
      ) {
        this.pendingAdds.delete(id);
      }
    }
  }

  /** Returns true if an assignment's revision+goal still match the pool. */
  assignmentIsCurrent(assignment: WorkerAssignment): boolean {
    return (
      assignment.checkpointRevision === this.batonRevision &&
      assignment.goalVersion === this.goalVersion
    );
  }

  /** Running workers keep their own checkpoint snapshot: routine checkpoint
   *  progress does not invalidate them, only a canonical goal change does. */
  private runningAssignmentIsCurrent(assignment: WorkerAssignment): boolean {
    return assignment.goalVersion === this.goalVersion;
  }

  /* ------------------------------------------------------------------ */
  /* Pause / resume                                                     */
  /* ------------------------------------------------------------------ */

  pause(reason = 'unspecified'): void {
    this.paused = true;
    this.pauseReason = reason;
    this.pauseGeneration += 1;
    this.broadcast({
      type: 'paused',
      data: { reason, at: new Date().toISOString(), generation: this.pauseGeneration },
    });
  }

  resume(): void {
    this.paused = false;
    this.pauseReason = '';
    this.broadcast({ type: 'resumed', data: { at: new Date().toISOString() } });
    this.processQueue();
    this.startDeferred();
  }

  private goalReviewHolds = 0;

  isGoalReviewPending(): boolean { return this.goalReviewHolds > 0; }

  /** Temporary gate without invalidating running assignments or clearing manual pauses. */
  holdForGoalReview(): () => void {
    this.goalReviewHolds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.goalReviewHolds--;
      if (!this.goalReviewHolds && !this.paused) {
        this.processQueue();
        this.startDeferred();
      }
    };
  }

  isPaused(): boolean {
    return this.paused;
  }

  /* ------------------------------------------------------------------ */
  /* Main registration (root integration)                               */
  /* ------------------------------------------------------------------ */

  registerMain(): void {
    this.mainRegistered = true;
  }

  unregisterMain(): void {
    this.mainRegistered = false;
  }

  isMainRegistered(): boolean {
    return this.mainRegistered;
  }

  /* ------------------------------------------------------------------ */
  /* Pause gate (checked before new model/tool actions)                 */
  /* ------------------------------------------------------------------ */

  mayAct(workerId: string, assignment: WorkerAssignment): boolean {
    return !this.paused && !this.goalReviewHolds && this.workerGeneration.get(workerId) === this.pauseGeneration &&
      this.workers.get(workerId)?.status === 'running' && this.runningAssignmentIsCurrent(assignment) &&
      this.assignments.get(workerId) === assignment;
  }

  checkGate(): { allowed: boolean; reason?: string; paused: boolean } {
    if (this.goalReviewHolds) return { allowed: false, reason: 'Reviewing follow-up goal', paused: true };
    if (this.paused) {
      return { allowed: false, reason: this.pauseReason || 'paused', paused: true };
    }
    return { allowed: true, paused: false };
  }

  /** True when a new worker may start now (not paused, under concurrency/budget cap). */
  private canStartNow(): boolean {
    return !this.goalReviewHolds && this.getStatus().canDispatch;
  }

  /**
   * Soft drain: mark in-flight executors so they may complete safely.
   * New dispatches are still blocked while paused; only already-running
   * workers finish. Returns the set of worker ids that are in flight.
   */
  /** Workers that are running or could still be resumed (not stopped/failed/finished). */
  liveWorkers(): string[] {
    return [...this.workers.values()].filter(w => w.status === 'running' || w.status === 'idle' ||
      (w.status === 'paused' && !this.outcomes.has(w.id)) || this.running.has(w.id)).map(w => w.id);
  }

  softDrain(): string[] {
    return [...this.running.keys()];
  }

  /* ------------------------------------------------------------------ */
  /* Event callback (durable)                                           */
  /* ------------------------------------------------------------------ */

  onWorkerEvent(cb: (ev: WorkerEvent) => void): () => void {
    this.eventCallbacks.add(cb);
    return () => this.eventCallbacks.delete(cb);
  }

  /** Register a durable event sink invoked synchronously (errors are NOT swallowed).
   *  Root uses this for appendFileSync-style durable recording of worker actions. */
  setEventSink(cb: (ev: WorkerEvent) => void): () => void {
    this.eventSinks.add(cb);
    return () => this.eventSinks.delete(cb);
  }

  private broadcast(ev: Omit<WorkerEvent, 'ts' | 'workerId'> & { workerId?: string }): void {
    const event: WorkerEvent = {
      ts: new Date().toISOString(),
      workerId: ev.workerId ?? '',
      type: ev.type,
      data: ev.data,
    };
    this.events.push(event);
    for (const cb of this.eventCallbacks) {
      try {
        cb(event);
      } catch {
        // A consumer callback must not break the pool.
      }
    }
    // Durable sink: synchronous, no error swallowing (fail closed on record).
    for (const sink of this.eventSinks) {
      sink(event);
    }
  }

  /** Report a durable worker event (tool calls / results / actions / progress). */
  reportEvent(workerId: string, type: WorkerEvent['type'], data: Record<string, unknown>): void {
    this.broadcast({ workerId, type, data });
  }

  getEvents(): WorkerEvent[] {
    return [...this.events];
  }

  /* ------------------------------------------------------------------ */
  /* Dispatch                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Dispatch a bounded task to a worker with a qualified scoped assignment.
   * The executor receives `(workerId, assignment)` and returns the worker outcome.
   * Returns the worker id. Use `awaitSettlement(workerId)` to wait for the result.
   * If the pool is paused or at concurrency/budget cap, the worker is left paused
   * and settles (with a paused outcome) once resumed or on await timeout.
   */
  dispatch(
    assignment: Omit<WorkerAssignment, 'workerId'>,
    executor: (workerId: string, assignment: WorkerAssignment, signal: AbortSignal) => Promise<SubagentOutcome>,
  ): string {
    const workerId = randomUUID();
    const qualified: WorkerAssignment = {
      ...assignment,
      workerId,
      model: assignment.model, // same selected model as caller (root invariant)
      checkpointRevision: this.batonRevision,
      goalVersion: this.goalVersion,
    };
    this.assignments.set(workerId, qualified);
    this.executors.set(workerId, executor);

    const info: WorkerInfo = {
      id: workerId,
      status: 'idle',
      task: qualified.task,
      model: qualified.model,
      tokens: 0,
      steps: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      assignment: qualified,
    };
    this.workers.set(workerId, info);

    // Durable 'dispatched' event is recorded before the worker starts.
    this.broadcast({ workerId, type: 'dispatched', data: { task: qualified.task, scope: qualified.scope } });

    this.createSettlement(workerId);

    if (!this.paused && this.canStartNow()) {
      this.startWorker(workerId);
    } else {
      info.status = 'paused';
      info.updatedAt = new Date().toISOString();
    }
    return workerId;
  }

  /** Create (or return) a settlement promise for a worker. */
  private createSettlement(workerId: string): Promise<SubagentOutcome> {
    const existing = this.settlements.get(workerId);
    if (existing) return existing.promise;
    let resolve!: (o: SubagentOutcome) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<SubagentOutcome>((res, rej) => { resolve = res; reject = rej; });
    this.settlements.set(workerId, { promise, resolve, reject });
    return promise;
  }

  /** Resolve a pending settlement with an outcome. */
  private settle(workerId: string, outcome: SubagentOutcome): void {
    const s = this.settlements.get(workerId);
    if (s) {
      if (s.timer) clearTimeout(s.timer);
      s.resolve(outcome);
      this.settlements.delete(workerId);
    }
    this.outcomes.set(workerId, outcome);
  }

  /**
   * Await a worker's settlement. Resolves on completion/failure, or with a
   * 'paused' outcome if the worker never starts (e.g. pool paused) within the
   * timeout — so main can await without blocking forever.
   */
  awaitSettlement(workerId: string, timeoutMs = 30000): Promise<SubagentOutcome> {
    const settled = this.outcomes.get(workerId);
    if (settled) return Promise.resolve(settled);
    const existing = this.settlements.get(workerId);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = setTimeout(() => {
        const info = this.workers.get(workerId);
        const outcome: SubagentOutcome = {
          workerId,
          status: info?.status === 'running' ? 'partial' : 'paused',
          summary: 'Worker did not settle within timeout (pool paused or stalled).',
          filesChanged: [],
          spillPaths: [],
          tierAllocated: 0,
        };
        this.settle(workerId, outcome);
      }, timeoutMs);
      return existing.promise;
    }
    // No executor/schedule: worker unknown or already terminal without outcome.
    return Promise.resolve({
      workerId,
      status: 'failed',
      summary: 'Unknown worker.',
      filesChanged: [],
      spillPaths: [],
      tierAllocated: 0,
    });
  }

  /** Resume processing after a pause (alias for clarity in root APIs). */
  resolve(): void {
    this.resume();
  }

  private startDeferred(): void {
    for (const [id, info] of this.workers) {
      if (!this.canStartNow()) break;
      if (info.status === 'idle' || (info.status === 'paused' && !this.workerGeneration.has(id))) void this.startWorker(id);
    }
  }

  private async startWorker(workerId: string): Promise<void> {
    const info = this.workers.get(workerId);
    const executor = this.executors.get(workerId);
    const assignment = this.assignments.get(workerId);
    if (!info || !executor || !assignment || this.running.has(workerId) || !this.canStartNow()) return;

    // Version validation before starting: stale assignment is not accepted.
    if (!this.assignmentIsCurrent(assignment)) {
      this.failWorker(workerId, `stale assignment (revision=${assignment.checkpointRevision}, goal=${assignment.goalVersion})`);
      return;
    }

    // Each attempt has its own result; a resumed/redirected attempt cannot reuse a stale settlement.
    this.outcomes.delete(workerId);
    this.createSettlement(workerId);
    // Record the pause generation at start so a later pause invalidates this result.
    this.workerGeneration.set(workerId, this.pauseGeneration);

    info.status = 'running';
    info.updatedAt = new Date().toISOString();
    this.broadcast({ workerId, type: 'progress', data: { status: 'running', tokens: info.tokens, steps: info.steps } });

    this.stopRequested.delete(workerId);
    const controller = new AbortController();
    this.controllers.set(workerId, controller);
    const run = (async () => {
      try {
        const outcome = await executor(workerId, assignment, controller.signal);
        if (this.stopRequested.has(workerId)) {
          this.recordStopOutcome(workerId, outcome);
          return;
        }
        this.workerDone(workerId, outcome);
      } catch (err) {
        if (this.stopRequested.has(workerId)) {
          this.recordStopOutcome(workerId, { workerId, status: 'failed', summary: err instanceof Error ? err.message : String(err), filesChanged: [], spillPaths: [], tierAllocated: 0 });
          return;
        }
        try { this.failWorker(workerId, err instanceof Error ? err.message : String(err)); } catch { /* An unavailable trace sink must never enable more actions. */ }
        this.settle(workerId, {
          workerId,
          status: 'failed',
          summary: err instanceof Error ? err.message : String(err),
          filesChanged: [],
          spillPaths: [],
          tierAllocated: 0,
        });
      } finally {
        this.running.delete(workerId);
        if (this.controllers.get(workerId) === controller) this.controllers.delete(workerId);
        // Kick off any queued work now that a slot freed.
        this.processQueue();
        this.startDeferred();
      }
    })();
    this.running.set(workerId, run);
  }

  private workerDone(workerId: string, outcome: SubagentOutcome): void {
    const info = this.workers.get(workerId);
    const assignment = this.assignments.get(workerId);
    if (!info || !assignment) return;

    // Stale results are retained as evidence but not accepted as current. A
    // result is current only if its assignment still matches the pool version
    // AND it was started after the most recent pause (pause invalidates the
    // generation so old in-flight results cannot proceed after resolve).
    const startedGeneration = this.workerGeneration.get(workerId) ?? this.pauseGeneration;
    const current = this.runningAssignmentIsCurrent(assignment) && startedGeneration === this.pauseGeneration && info.status === 'running';
    info.status = 'stopped';
    info.tokens = outcome.tierAllocated ?? info.tokens;
    info.steps = outcome.steps ?? info.steps;
    info.updatedAt = new Date().toISOString();

    this.broadcast({
      workerId,
      type: 'done',
      data: {
        status: outcome.status,
        summary: outcome.summary,
        filesChanged: outcome.filesChanged,
        spillPaths: outcome.spillPaths,
        tierAllocated: outcome.tierAllocated,
        steps: outcome.steps,
        acceptedAsCurrent: current,
      },
    });

    if (current) {
      this.settle(workerId, outcome);
    } else {
      // Do not accept the stale outcome as current; resolve as withheld so main
      // can review it without treating it as a finished worker result.
      this.settle(workerId, {
        ...outcome,
        status: 'paused',
        summary: `Result withheld pending pool review. See worker trace ${workerId}.`,
        filesChanged: [], spillPaths: [],
      });
    }
  }

  private failWorker(workerId: string, reason: string): void {
    const info = this.workers.get(workerId);
    if (!info) return;
    info.status = 'failed';
    info.updatedAt = new Date().toISOString();
    this.broadcast({ workerId, type: 'failed', data: { reason } });
  }

  /* ------------------------------------------------------------------ */
  /* Queued pool actions (resume / redirect / stop / add)               */
  /* ------------------------------------------------------------------ */

  queueResume(workerId: string): void {
    this.queue.push({
      kind: 'resume',
      workerId,
      goalVersion: this.goalVersion,
      batonRevision: this.batonRevision,
      ts: new Date().toISOString(),
    });
    this.broadcast({ workerId, type: 'progress', data: { queued: 'resume' } });
    if (!this.paused) this.processQueue();
  }

  queueRedirect(workerId: string, assignment: Partial<WorkerAssignment>): void {
    const worker = this.workers.get(workerId);
    // Revoke the old run's action gate immediately; the replacement waits for drain.
    if (worker && this.running.has(workerId)) {
      worker.status = 'paused';
      // Interrupt cancellable in-flight work; the replacement starts only after drain.
      this.controllers.get(workerId)?.abort(new Error('Redirected.'));
    }
    this.queue.push({
      kind: 'redirect',
      workerId,
      assignment: assignment as WorkerAssignment,
      goalVersion: this.goalVersion,
      batonRevision: this.batonRevision,
      ts: new Date().toISOString(),
    });
    this.broadcast({ workerId, type: 'progress', data: { queued: 'redirect' } });
    if (!this.paused) this.processQueue();
  }

  queueStop(workerId: string): void {
    this.queue.push({
      kind: 'stop',
      workerId,
      goalVersion: this.goalVersion,
      batonRevision: this.batonRevision,
      ts: new Date().toISOString(),
    });
    this.broadcast({ workerId, type: 'progress', data: { queued: 'stop' } });
    if (!this.paused) this.processQueue();
  }

  queueAdd(assignment: Omit<WorkerAssignment, 'workerId'>): void {
    this.queue.push({
      kind: 'add',
      assignment,
      goalVersion: this.goalVersion,
      batonRevision: this.batonRevision,
      ts: new Date().toISOString(),
    });
    this.broadcast({ type: 'progress', data: { queued: 'add' } });
    if (!this.paused) this.processQueue();
  }

  /**
   * Process queued actions. Each is validated against the current baton
   * revision and goal version; stale queued actions are dropped.
   */
  processQueue(): void {
    if (this.paused || this.goalReviewHolds) return;
    let processed = 0;
    const pending = this.queue.length;
    while (this.queue.length > 0 && processed < pending) {
      processed += 1;
      const action = this.queue.shift()!;
      if (!this.actionIsValid(action)) continue;
      if (action.workerId && (action.kind === 'resume' || action.kind === 'redirect') && this.running.has(action.workerId)) {
        this.queue.push(action);
        continue;
      }
      switch (action.kind) {
        case 'resume':
          if (action.workerId && this.workers.has(action.workerId)) {
            const info = this.workers.get(action.workerId)!;
            if ((info.status === 'paused' || (info.status === 'stopped' && this.outcomes.get(action.workerId)?.status === 'paused'))) {
              info.status = 'idle';
              info.updatedAt = new Date().toISOString();
              const executor = this.executors.get(action.workerId);
              if (executor) this.startWorker(action.workerId);
              this.broadcast({ workerId: action.workerId, type: 'resumed', data: {} });
            }
          }
          break;
        case 'redirect': {
          if (action.workerId && action.assignment && this.workers.has(action.workerId)) {
            const info = this.workers.get(action.workerId)!;
            const current = this.assignments.get(action.workerId);
            const next: WorkerAssignment = {
              ...(current ?? {}),
              ...action.assignment,
              workerId: action.workerId,
              checkpointRevision: this.batonRevision,
              goalVersion: this.goalVersion,
            };
            this.assignments.set(action.workerId, next);
            info.task = next.task;
            info.model = next.model;
            info.assignment = next;
            info.status = 'idle';
            info.updatedAt = new Date().toISOString();
            this.broadcast({ workerId: action.workerId, type: 'redirected', data: { task: next.task } });
            const executor = this.executors.get(action.workerId);
            if (executor) this.startWorker(action.workerId);
          }
          break;
        }
        case 'stop':
          if (action.workerId) {
            const info = this.workers.get(action.workerId);
            if (info && info.status !== 'stopped' && info.status !== 'failed') {
              info.status = 'stopped';
              info.updatedAt = new Date().toISOString();
              this.broadcast({ workerId: action.workerId, type: 'stopped', data: {} });
            }
          }
          break;
        case 'add':
          if (action.assignment) {
            const id = randomUUID();
            const qualified: WorkerAssignment = {
              ...action.assignment,
              workerId: id,
              checkpointRevision: this.batonRevision,
              goalVersion: this.goalVersion,
            };
            this.pendingAdds.set(id, { assignment: qualified, queuedAt: new Date().toISOString() });
            this.broadcast({ type: 'progress', data: { queued: 'add', addId: id } });
          }
          break;
      }
    }
  }

  private actionIsValid(action: QueuedPoolAction): boolean {
    return (
      action.batonRevision === this.batonRevision &&
      action.goalVersion === this.goalVersion
    );
  }

  /* ------------------------------------------------------------------ */
  /* Direct lifecycle control                                           */
  /* ------------------------------------------------------------------ */

  redirect(workerId: string, assignment: Partial<WorkerAssignment>): boolean {
    const info = this.workers.get(workerId);
    const current = this.assignments.get(workerId);
    if (!info || !current) return false;
    if (this.running.has(workerId)) { this.queueRedirect(workerId, assignment); return true; }
    const next: WorkerAssignment = {
      ...current,
      ...assignment,
      workerId,
      checkpointRevision: this.batonRevision,
      goalVersion: this.goalVersion,
    };
    this.assignments.set(workerId, next);
    info.task = next.task;
    info.model = next.model;
    info.assignment = next;
    info.updatedAt = new Date().toISOString();
    this.broadcast({ workerId, type: 'redirected', data: { task: next.task } });
    return true;
  }

  /**
   * Stop a worker. No new action may start once stop is requested (the action
   * gate closes immediately). A running attempt is interrupted through its
   * abort signal: cancellable actions (model streams, child processes) are
   * killed; non-cancellable actions (e.g. a file write already in progress)
   * complete. The actual outcome, including side effects already produced, is
   * recorded when the attempt drains; nothing is assumed to be rolled back.
   */
  stop(workerId: string, reason = 'Stopped by user.'): boolean {
    const info = this.workers.get(workerId);
    if (!info) return false;
    const inFlight = this.running.has(workerId);
    info.status = 'stopped';
    for (let i = this.queue.length - 1; i >= 0; --i) if (this.queue[i]?.workerId === workerId) this.queue.splice(i, 1);
    info.updatedAt = new Date().toISOString();
    this.broadcast({ workerId, type: 'stopped', data: { phase: inFlight ? 'requested' : 'final', reason, inFlight } });
    if (inFlight) {
      this.stopRequested.add(workerId);
      this.controllers.get(workerId)?.abort(new Error(reason));
    } else if (this.settlements.has(workerId)) {
      this.settle(workerId, { workerId, status: 'partial', summary: `Worker stopped before starting. ${reason}`, filesChanged: [], spillPaths: [], tierAllocated: 0 });
    }
    return true;
  }

  /** True while an attempt for this worker is still draining. */
  isInFlight(workerId: string): boolean {
    return this.running.has(workerId);
  }

  /** Wait until a worker's in-flight attempt has drained (or been interrupted). */
  async drained(workerId: string): Promise<void> {
    await this.running.get(workerId)?.catch(() => undefined);
  }

  private recordStopOutcome(workerId: string, outcome: SubagentOutcome): void {
    this.stopRequested.delete(workerId);
    const info = this.workers.get(workerId);
    if (info) { info.status = 'stopped'; info.updatedAt = new Date().toISOString(); }
    const sideEffects = outcome.filesChanged ?? [];
    this.broadcast({ workerId, type: 'stopped', data: {
      phase: 'drained',
      attemptStatus: outcome.status,
      summary: outcome.summary,
      sideEffects,
      rolledBack: false,
      note: sideEffects.length ? 'Side effects completed before stop took effect; they were NOT rolled back.' : 'No recorded side effects.',
    } });
    this.settle(workerId, { ...outcome, status: 'partial', summary: `Stopped. Attempt ended as ${outcome.status}: ${outcome.summary}`, filesChanged: sideEffects });
  }

  /** Root claims a pending 'add' assignment to dispatch it with an executor. */
  getPendingAdds(): Array<{ id: string; assignment: WorkerAssignment; queuedAt: string }> {
    return [...this.pendingAdds.entries()].map(([id, v]) => ({ id, assignment: v.assignment, queuedAt: v.queuedAt }));
  }

  /**
   * Claims and removes a pending add assignment by id so root can dispatch it
   * with its own executor. Returns null if not found.
   */
  claimAdd(id: string): WorkerAssignment | null {
    const entry = this.pendingAdds.get(id);
    if (!entry) return null;
    this.pendingAdds.delete(id);
    return entry.assignment;
  }

  /* ------------------------------------------------------------------ */
  /* Budget / reserve coordination (provider-aware)                     */
  /* ------------------------------------------------------------------ */

  /**
   * Try to reserve budget for a worker. Provider-aware: local providers may
   * draw on a different reserve than cloud providers. Coordinates with the
   * shared scheduler (which reserves main's portion).
   */
  tryReserveForWorker(tokens: number, provider?: ProviderConfig): boolean {
    if (tokens <= 0) return false;
    const status = this.scheduler.getStatus();
    const headroom = Math.max(0, this.config.workerReserve - status.usedBudget);
    if (headroom < tokens) return false;
    // Non-blocking reservation against the shared scheduler.
    const release = this.scheduler.tryReserveExtra(tokens);
    return Boolean(release);
  }

  releaseWorkerBudget(tokens: number): void {
    // Budget is released when the worker finishes via the scheduler release
    // captured in runDynamicSubagent; this is a no-op hook for external callers.
    void tokens;
  }

  getWorkerBudgetStatus(): {
    totalBudget: number;
    usedBudget: number;
    availableBudget: number;
    workerReserve: number;
    mainReserve: number;
  } {
    const status = this.scheduler.getStatus();
    return {
      totalBudget: status.totalBudget,
      usedBudget: status.usedBudget,
      availableBudget: status.availableBudget,
      workerReserve: this.config.workerReserve,
      mainReserve: this.config.mainReserve,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Status / progress                                                  */
  /* ------------------------------------------------------------------ */

  getWorker(workerId: string): WorkerInfo | undefined {
    return this.workers.get(workerId);
  }

  getWorkers(): WorkerInfo[] {
    return [...this.workers.values()];
  }

  getStatus(): PoolStatus {
    const scheduler = this.scheduler.getStatus();
    const workers = this.getWorkers();
    const runningCount = workers.filter((w) => w.status === 'running').length;
    const pausedCount = workers.filter((w) => w.status === 'paused').length;
    const stoppedCount = workers.filter((w) => w.status === 'stopped').length;
    const failedCount = workers.filter((w) => w.status === 'failed').length;
    const workerWeight = runningCount * this.config.weightPerWorker;
    const activeCount = workerWeight + (this.mainRegistered ? this.config.weightPerWorker : 0);
    const weightCap = this.config.maxConcurrentWorkers * this.config.weightPerWorker;
    return {
      totalBudget: scheduler.totalBudget,
      usedBudget: scheduler.usedBudget,
      availableBudget: scheduler.availableBudget,
      mainRegistered: this.mainRegistered,
      workerCount: workers.length,
      runningCount,
      pausedCount,
      stoppedCount,
      failedCount,
      paused: this.paused,
      weightCap,
      activeCount,
      canDispatch: !this.paused && activeCount < weightCap && scheduler.availableBudget > 0,
    };
  }

  getProgress(): {
    workers: WorkerInfo[];
    paused: boolean;
    poolStatus: PoolStatus;
    goalVersion: number;
    batonRevision: string;
  } {
    return {
      workers: this.getWorkers(),
      paused: this.paused,
      poolStatus: this.getStatus(),
      goalVersion: this.goalVersion,
      batonRevision: this.batonRevision,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Uncertainty broadcast / conflict escalation                        */
  /* ------------------------------------------------------------------ */

  /**
   * Broadcast uncertainty to active agents and notify the parent. Used when
   * routing for a subagent action is uncertain.
   */
  broadcastUncertainty(workerId: string, detail: string, parentId?: string): void {
    this.broadcast({
      workerId,
      type: 'uncertainty',
      data: { detail, at: new Date().toISOString(), parentId },
    });
    for (const id of this.running.keys()) {
      if (id !== workerId && id !== parentId) this.broadcast({ workerId: id, type: 'uncertainty', data: { detail, forWorker: workerId } });
    }
    if (parentId && parentId !== workerId) {
      this.broadcast({
        workerId: parentId,
        type: 'uncertainty',
        data: { detail, forWorker: workerId, at: new Date().toISOString() },
      });
    }
  }

  /**
   * Record a conflict between worker outputs/goals/routes for harness
   * arbitration. Conflicts that cannot be resolved by policy are flagged for
   * human escalation.
   */
  recordConflict(workerId: string, detail: string, resolvableByPolicy = false): void {
    if (!resolvableByPolicy) {
      this.pause(`Worker conflict: ${detail}. Human review required.`);
      this.broadcastUncertainty(workerId, detail, 'main');
    }
    this.broadcast({
      workerId,
      type: 'conflict',
      data: { detail, resolvableByPolicy, at: new Date().toISOString() },
    });
  }

  /**
   * Route a minor correction through the harness. If a specific target worker
   * is known (or only one worker is active), route directly; otherwise
   * broadcast uncertainty to active workers and notify main.
   */
  routeCorrection(params: {
    targetWorkerId?: string;
    correction: string;
    batonRevision: string;
  }): { routed: boolean; targetWorkerId?: string; broadcast: boolean } {
    const active = this.getWorkers().filter((w) => w.status === 'running' || w.status === 'paused' || w.status === 'idle');
    const explicit = params.targetWorkerId && this.workers.has(params.targetWorkerId) ? params.targetWorkerId : undefined;
    const inferred = !explicit && active.length === 1 ? active[0]!.id : undefined;
    const target = explicit ?? inferred;
    if (target) {
      this.broadcast({
        workerId: target,
        type: 'progress',
        data: { correction: params.correction, batonRevision: params.batonRevision },
      });
      this.broadcast({
        workerId: 'main',
        type: 'progress',
        data: { routedCorrectionTo: target, correction: params.correction, batonRevision: params.batonRevision },
      });
      return { routed: true, targetWorkerId: target, broadcast: false };
    }
    this.broadcastUncertainty('pool', params.correction, 'main');
    return { routed: false, broadcast: true };
  }
}
