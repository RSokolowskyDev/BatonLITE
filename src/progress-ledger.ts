import type { TaskItem, TaskStatus } from './types.ts';

export class TaskLedger {
  private goal: string;
  private tasks: TaskItem[];
  private collapsedPhases: string[] = [];

  constructor(goal: string, initialTasks?: TaskItem[]) {
    this.goal = goal.replace(/\s+/g, ' ').trim();
    this.tasks = initialTasks && initialTasks.length > 0
      ? initialTasks
      : [{ id: '1', status: 'now', step: this.goal, files: [] }];
  }

  getGoal(): string {
    return this.goal;
  }

  setGoal(goal: string): void {
    this.goal = goal.replace(/\s+/g, ' ').trim();
  }

  getTasks(): TaskItem[] {
    return this.tasks.map((t) => ({ ...t, files: [...t.files] }));
  }

  getActiveTask(): TaskItem | undefined {
    return this.tasks.find((t) => t.status === 'now' || t.status === 'stalled') ?? this.tasks.find((t) => t.status === 'todo');
  }

  allDone(): boolean {
    return this.tasks.length > 0 && this.tasks.every((t) => t.status === 'done');
  }

  /**
   * Splits or replaces pending plan items (via baton.plan([...])).
   */
  setPlan(items: Array<{ id?: string; step: string; files?: string[] }>): void {
    const done = this.tasks.filter((t) => t.status === 'done');
    const nextStart = done.length + 1;
    const planned: TaskItem[] = items.map((item, idx) => ({
      id: item.id || String(nextStart + idx),
      status: idx === 0 ? 'now' : 'todo',
      step: item.step.replace(/\|/g, '/').trim(),
      files: item.files ?? [],
    }));
    this.tasks = [...done, ...planned];
    this.rollCompletedPhasesIfNeeded();
  }

  replaceFromBatonItems(items: Array<{ id: string; text: string; status: 'done' | 'in-progress' | 'blocked' }>): void {
    if (!items.length) {
      this.tasks = [{ id: '1', status: 'now', step: this.goal, files: [] }];
      this.collapsedPhases = [];
      return;
    }
    let sawNow = false;
    this.tasks = items.map((item) => {
      let status: TaskStatus;
      if (item.status === 'done') status = 'done';
      else if (item.status === 'blocked') status = 'stalled';
      else if (!sawNow) {
        status = 'now';
        sawNow = true;
      } else {
        status = 'todo';
      }
      return { id: item.id, status, step: item.text.replace(/\|/g, '/').trim(), files: [] };
    });
    this.collapsedPhases = [];
    this.rollCompletedPhasesIfNeeded();
  }

  markDone(id: string | undefined, note?: string, files?: string[]): void {
    const target = id ? this.tasks.find((t) => t.id === id) : this.getActiveTask();
    if (!target) return;
    target.status = 'done';
    if (note) target.note = note.replace(/\|/g, '/').trim();
    if (files) {
      target.files = Array.from(new Set([...target.files, ...files]));
    }
    const nextTodo = this.tasks.find((t) => t.status === 'todo');
    if (nextTodo) nextTodo.status = 'now';
    this.rollCompletedPhasesIfNeeded();
  }

  recordExecutionOutcome(params: {
    exitCode: number;
    filesChanged: string[];
    errorSignature?: string;
    stalled?: boolean;
  }): void {
    const active = this.getActiveTask();
    if (!active) return;
    if (params.filesChanged.length > 0) {
      active.files = Array.from(new Set([...active.files, ...params.filesChanged]));
    }
    if (params.exitCode !== 0 && params.errorSignature) {
      active.note = `err: ${params.errorSignature.slice(0, 120).replace(/\|/g, '/')}`;
      if (params.stalled) active.status = 'stalled';
    } else if (params.exitCode === 0 && active.status === 'stalled') {
      active.status = 'now';
      active.note = undefined;
    }
  }

  private rollCompletedPhasesIfNeeded(): void {
    const donePrefix: TaskItem[] = [];
    for (const t of this.tasks) {
      if (t.status === 'done') donePrefix.push(t);
      else break;
    }
    if (donePrefix.length >= 6) {
      const batch = donePrefix.slice(0, 5);
      const firstId = batch[0]!.id;
      const lastId = batch[batch.length - 1]!.id;
      const steps = batch.map((b) => b.step).slice(0, 3).join(', ');
      const fileCount = new Set(batch.flatMap((b) => b.files)).size;
      this.collapsedPhases.push(
        `DONE_PHASE(${firstId}-${lastId}): ${steps}|${fileCount} files`,
      );
      this.tasks = this.tasks.slice(5);
    }
  }

  /**
   * Formats zero-markdown raw pipe-delimited ledger text.
   */
  formatRaw(): string {
    const lines: string[] = [`GOAL: ${this.goal}`];
    for (const phase of this.collapsedPhases) {
      lines.push(phase);
    }
    for (const t of this.tasks) {
      const filesPart = t.files.length > 0 ? t.files.slice(0, 4).join(',') : '-';
      const parts = [t.id, t.status, t.step, filesPart];
      if (t.note) parts.push(t.note);
      lines.push(parts.join('|'));
    }
    return lines.join('\n');
  }

  static parseRaw(raw: string): TaskLedger {
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    let goal = 'resumed task';
    const collapsed: string[] = [];
    const tasks: TaskItem[] = [];

    for (const line of lines) {
      if (line.startsWith('GOAL:')) {
        goal = line.slice(5).trim();
      } else if (line.startsWith('DONE_PHASE')) {
        collapsed.push(line);
      } else {
        const [id, status, step, filesRaw, ...rest] = line.split('|');
        if (id && status && step) {
          tasks.push({
            id,
            status: (status as TaskStatus) || 'todo',
            step,
            files: filesRaw && filesRaw !== '-' ? filesRaw.split(',').filter(Boolean) : [],
            note: rest.length > 0 ? rest.join('/') : undefined,
          });
        }
      }
    }
    const ledger = new TaskLedger(goal, tasks.length > 0 ? tasks : undefined);
    ledger.collapsedPhases = collapsed;
    return ledger;
  }
}

export type StallAction = 'none' | 'stage_1_guide_and_reset' | 'pause_for_user';

export class StallDetector {
  private readonly threshold: number;
  private lastSignature = '';
  private lastOutputSignature = '';
  private sameErrorStreak = 0;
  private noProgressStreak = 0;
  private stage1TriggeredForTask = false;
  private trackedTaskId = '';

  constructor(threshold = 2) {
    this.threshold = Math.max(2, threshold);
  }

  resetForTask(taskId: string): void {
    if (this.trackedTaskId === taskId) return;
    this.trackedTaskId = taskId;
    this.lastSignature = '';
    this.lastOutputSignature = '';
    this.sameErrorStreak = 0;
    this.noProgressStreak = 0;
    this.stage1TriggeredForTask = false;
  }

  observeStep(params: {
    taskId: string;
    exitCode: number;
    errorSignature?: string;
    outputSignature?: string;
    filesChangedCount: number;
    taskCompleted: boolean;
  }): StallAction {
    this.resetForTask(params.taskId);

    if (params.taskCompleted) {
      this.sameErrorStreak = 0;
      this.noProgressStreak = 0;
      return 'none';
    }

    const sig = (params.errorSignature ?? '').trim();
    const outSig = (params.outputSignature ?? '').trim();
    if (params.exitCode !== 0 && sig) {
      this.sameErrorStreak = sig === this.lastSignature ? this.sameErrorStreak + 1 : 1;
      this.lastSignature = sig;
    } else if (params.exitCode === 0) {
      this.sameErrorStreak = 0;
      this.lastSignature = '';
    }

    if (params.filesChangedCount === 0 && params.exitCode !== 0) {
      this.noProgressStreak++;
    } else if (params.filesChangedCount > 0 && params.exitCode === 0) {
      this.noProgressStreak = 0;
    } else if (params.exitCode === 0 && outSig && outSig !== this.lastOutputSignature) {
      // Read-only / inspection steps that produce new non-empty output are making forward progress.
      this.noProgressStreak = 0;
    } else if (params.filesChangedCount === 0) {
      this.noProgressStreak++;
    }
    if (outSig) this.lastOutputSignature = outSig;

    const hitThreshold =
      this.sameErrorStreak >= this.threshold || this.noProgressStreak >= this.threshold + 1;

    if (!hitThreshold) return 'none';

    if (!this.stage1TriggeredForTask) {
      this.stage1TriggeredForTask = true;
      this.sameErrorStreak = 0;
      this.noProgressStreak = 0;
      return 'stage_1_guide_and_reset';
    }

    return 'pause_for_user';
  }
}
