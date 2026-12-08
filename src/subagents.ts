import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  BatonConfig,
  ChatMessage,
  SubagentOutcome,
  SubagentRequest,
  WorkerAssignment,
  WorkerEvent,
} from './types.ts';
import type { LlmClient } from './llm-client.ts';
import { ConversationLogger } from './logger.ts';
import { AGENT_TOOLS, executeAgentTool, parseTextToolCalls } from './pi-tools.ts';
import { isPathInsideWorkspace, SandboxRunner, stripModelReasoningTags } from './sandbox.ts';
import { spillIfOversized } from './spill.ts';
import { TokenBudgeter } from './token-budget.ts';
import { ToolsRegistry } from './tools-registry.ts';
import { WorkerPool, isActionPermitted, resolveScopedPath } from './worker-pool.ts';

/**
 * Dynamically allocates subagent context tiers against a total memory/context budget
 * with no fixed concurrency count (e.g. 8x4k or 2x16k or mixed).
 */
export class ResourcePoolScheduler {
  private totalBudget: number;
  private usedBudget = 0;
  private readonly waiters: Array<() => void> = [];

  private localTail: Promise<void> = Promise.resolve();

  /** Serialize adaptive inference, not whole assignments or parent tool calls. */
  async localCall<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
    const previous = this.localTail;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    this.localTail = previous.then(() => hold);
    let notify: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      if (signal) {
        const cancelled = new Promise<never>((_, reject) => {
          notify = () => reject(signal.reason);
          signal.addEventListener('abort', notify, { once: true });
        });
        await Promise.race([previous, cancelled]);
      } else await previous;
      signal?.throwIfAborted();
      return await call();
    } finally {
      if (notify) signal?.removeEventListener('abort', notify);
      release();
    }
  }

  constructor(totalBudget: number) {
    this.totalBudget = Math.max(4096, totalBudget);
  }

  setTotalBudget(totalBudget: number): void {
    this.totalBudget = Math.max(4096, totalBudget);
    while (this.waiters.length > 0 && this.usedBudget < this.totalBudget) {
      const next = this.waiters.shift();
      next?.();
    }
  }

  getStatus(): { totalBudget: number; usedBudget: number; availableBudget: number } {
    return {
      totalBudget: this.totalBudget,
      usedBudget: this.usedBudget,
      availableBudget: Math.max(0, this.totalBudget - this.usedBudget),
    };
  }

  async acquire(requestedTier: number): Promise<() => void> {
    const needed = Math.min(requestedTier, this.totalBudget);
    while (this.usedBudget + needed > this.totalBudget) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.usedBudget += needed;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.usedBudget = Math.max(0, this.usedBudget - needed);
      const next = this.waiters.shift();
      next?.();
    };
  }

  /**
   * Non-blocking elastic top-up for a running worker that underestimated its budget.
   */
  tryReserveExtra(extraTokens: number): (() => void) | null {
    if (extraTokens <= 0 || this.usedBudget + extraTokens > this.totalBudget) {
      return null;
    }
    this.usedBudget += extraTokens;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.usedBudget = Math.max(0, this.usedBudget - extraTokens);
      const next = this.waiters.shift();
      next?.();
    };
  }

  /**
   * Synchronous non-blocking acquire for the main agent so independent turns do
   * not hang waiting on the pool. Returns a release function or null when the
   * budget is currently exhausted.
   */
  tryAcquire(tokens: number): (() => void) | null {
    const needed = Math.max(1, Math.min(tokens, this.totalBudget));
    if (this.usedBudget + needed > this.totalBudget) return null;
    this.usedBudget += needed;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.usedBudget = Math.max(0, this.usedBudget - needed);
      const next = this.waiters.shift();
      next?.();
    };
  }
}

export async function buildTailoredFileSlices(
  workspace: string,
  files?: Array<{ path: string; startLine?: number; endLine?: number }>,
  maxSliceChars = 6000,
): Promise<string> {
  if (!files || files.length === 0) return '';
  const blocks: string[] = [];

  for (const spec of files) {
    if (!isPathInsideWorkspace(workspace, spec.path)) continue;
    const full = path.resolve(workspace, spec.path);
    try {
      const raw = await readFile(full, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, spec.startLine ?? 1);
      const end = Math.min(lines.length, spec.endLine ?? Math.min(lines.length, start + 120));
      let slice = lines.slice(start - 1, end).join('\n');
      if (slice.length > maxSliceChars) {
        slice = `${slice.slice(0, maxSliceChars)}\n... [truncated]`;
      }
      blocks.push(`FILE ${spec.path}:${start}-${end}\n${slice}`);
    } catch {
      blocks.push(`FILE ${spec.path}: [unreadable]`);
    }
  }
  return blocks.join('\n\n');
}

const WORKER_SYSTEM_PROMPT = `Complete ONLY the assigned subtask using read, write, edit, bash, exec_ts, or render_artifact. Report any artifact IDs in your result.
Edit only relevant target files. Keep commands and edits concise.
When finished, reply concisely without calling tools (or FINAL: <1-line summary>).`;


export async function runDynamicSubagent(params: {
  workerId: string;
  request: SubagentRequest;
  workspace: string;
  sessionDir: string;
  config: BatonConfig;
  llm: LlmClient;
  sequentialLocal?: boolean;
  budgeter: TokenBudgeter;
  scheduler: ResourcePoolScheduler;
  sandbox: SandboxRunner;
  logger: ConversationLogger;
  tools: ToolsRegistry;
  onRequestApproval: (req: { action: string; target: string; reason: string }) => Promise<boolean>;
  signal?: AbortSignal;
  /** Optional worker pool for lifecycle integration (durable events, pause gate, budget). */
  pool?: WorkerPool;
  /** Optional durable event callback for worker actions (tool calls / results / actions). */
  eventCallback?: (ev: WorkerEvent) => void;
  /** Qualified scoped assignment, used for version validation before accepting results. */
  assignment?: WorkerAssignment;
  /** Stable foundation (system instructions, immutable original request, canonical goal). */
  foundation?: {
    systemInstructions: string;
    originalRequest: string;
    canonicalGoal: { text: string; version: number };
    context?: string;
    assignment?: WorkerAssignment;
  };
  /** Durable oversized-input callback: tells the root API when input is omitted. */
  onOversizedInput?: (text: string, retrieveRef: string) => Promise<void>;
}): Promise<SubagentOutcome> {
  const depth = params.request.depth ?? 1;
  if (depth > params.config.maxDepth) {
    return {
      workerId: params.workerId,
      status: 'failed',
      summary: `Recursion blocked: depth ${depth} exceeds maxDepth=${params.config.maxDepth}`,
      filesChanged: [],
      spillPaths: [],
      tierAllocated: 0,
    };
  }

  const activeTools = params.assignment ? AGENT_TOOLS.filter(tool => isActionPermitted(params.assignment!, tool.name)) : AGENT_TOOLS;
  const system = params.assignment?.mode === 'scout'
    ? (params.foundation?.systemInstructions ?? WORKER_SYSTEM_PROMPT) + '\nYou are a read-only codebase scout. Inspect only the assigned candidate files, using small read windows. Answer only the scoped question. Return a short finding with file and line evidence, distinguish verified facts from guesses, and note unresolved leads. Do not implement changes.'
    : params.foundation?.systemInstructions ?? WORKER_SYSTEM_PROMPT;
  const available = params.scheduler.getStatus();
  const configured = params.request.contextLimit ?? params.assignment?.contextLimit ?? params.config.subagentCeiling ?? 8192;
  // The task estimate is only the starting ceiling. The worker may grow from the
  // shared pool up to hardCeiling when it needs more (spec: adjustable ceilings).
  const hardCeiling = Math.min(params.config.mainMaxTokens ?? params.config.targetContextLimit, params.config.targetContextLimit, available.totalBudget);
  const startCeiling = Math.min(configured, hardCeiling);
  const minOutput = Math.min(params.config.minOutputTokens, Math.floor(startCeiling / 4));
  const compactionReserve = Math.min(params.config.compactionReserve, Math.floor(hardCeiling / 8));
  const brief = `Scoped task (do not execute the parent task): ${params.request.task}\n${params.foundation?.context ?? ''}`;
  const initialTurns: ChatMessage[] = [...(params.foundation ? [{ role: 'user' as const, content: params.foundation.originalRequest }] : []), { role: 'user', content: brief }];
  const canAct = () => !params.signal?.aborted && (!params.pool || !params.assignment || params.pool.mayAct(params.workerId, params.assignment));
  const waitForGoalReview = async () => {
    while (params.pool?.isGoalReviewPending() && !params.signal?.aborted) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const outcome = (status: SubagentOutcome['status'], summary: string): SubagentOutcome => ({ workerId: params.workerId, status, summary, filesChanged: [], spillPaths: [], tierAllocated: 0 });
  if (params.assignment && params.config.provider.model !== params.assignment.model) return outcome('failed', 'Worker model differs from its qualified assignment.');
  await waitForGoalReview();
  if (!canAct()) return outcome('paused', 'Worker paused before dispatch.');
  const prefillTokens = params.budgeter.estimateMessagesTokens([{ role: 'system', content: system }, ...initialTurns], activeTools);
  const required = prefillTokens + minOutput + params.config.safetyMargin + compactionReserve;
  if (required > hardCeiling) {
    const detail = `The worker assignment and complete original request (${required} tokens with reserves) do not fit even the ${hardCeiling}-token hard ceiling. No request dispatched; original is retained in the revision-1 checkpoint. Split the task or give the worker a smaller scope.`;
    await params.onOversizedInput?.(detail, path.join(params.sessionDir, 'baton-checkpoints', '1.json'));
    return outcome('paused', detail);
  }
  let tierAllocated = Math.min(hardCeiling, Math.max(startCeiling, Math.ceil(required / 512) * 512));
  const release = params.scheduler.tryAcquire(tierAllocated);
  if (!release) return outcome('paused', 'Shared context budget unavailable; retry after review.');
  const extraReleases: Array<() => void> = [];
  const filesChanged = new Set<string>();
  const spillPaths: string[] = [];
  const turns: ChatMessage[] = [...initialTurns];
  let finishedSummary: string | undefined;
  let peakInputTokens = 0;
  let stepsExecuted = 0;
  let expansions = 0;
  let compactions = 0;
  let truncatedRetries = 0;
  let repetitionRetries = 0;

  try {
    for (let step = 1; ; step++) {
      stepsExecuted = step;
      await waitForGoalReview();
      if (!canAct()) {
        return {
          workerId: params.workerId,
          status: 'partial',
          summary: 'Subagent aborted by parent/user.',
          filesChanged: [...filesChanged],
          spillPaths,
          tierAllocated,
          peakInputTokens,
          steps: stepsExecuted - 1,
          expansions,
          compactions,
        };
      }

      const projectedTokens = () =>
        params.budgeter.estimateMessagesTokens([{ role: 'system', content: system }, ...turns], activeTools) +
        minOutput +
        params.config.safetyMargin + compactionReserve;

      // Grow the worker budget from the shared pool when a reply would be short on room
      // (spec: the estimate is a starting ceiling, not a wall). Target: enough for a
      // full-size reply; fall back to compaction, then escalation, if the pool is full.
      const wantRoom = Math.max(minOutput, Math.min(params.config.runawayGuardTokens, Math.floor(hardCeiling / 2)));
      const roomNow = tierAllocated - (projectedTokens() - minOutput);
      if (roomNow < wantRoom && tierAllocated < hardCeiling) {
        const delta = Math.min(hardCeiling - tierAllocated, Math.ceil((wantRoom - roomNow) / 512) * 512);
        const extra = delta > 0 ? params.scheduler.tryReserveExtra(delta) : null;
        if (extra) {
          extraReleases.push(extra); tierAllocated += delta; expansions += 1;
          await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, { ts: new Date().toISOString(), step, role: 'budget_expanded', added: delta, tierAllocated, reason: 'reply_room' });
        }
      }
      // Still over after growth: promote further if possible, else compact prior turns.
      if (turns.length > initialTurns.length && projectedTokens() > tierAllocated) {
        const neededDelta = Math.ceil((projectedTokens() - tierAllocated + 512) / 512) * 512;
        const stepUp = Math.min(Math.max(1024, neededDelta), Math.max(0, hardCeiling - tierAllocated));
        const releaseExtra = stepUp > 0 ? params.scheduler.tryReserveExtra(stepUp) : null;
        if (releaseExtra) {
          extraReleases.push(releaseExtra);
          tierAllocated += stepUp;
          expansions += 1;
          await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
            ts: new Date().toISOString(),
            step,
            role: 'budget_expanded',
            added: stepUp,
            tierAllocated,
          });
        }
      }

      if (turns.length > initialTurns.length && projectedTokens() > tierAllocated) {
        const compactedLines = turns
          .slice(initialTurns.length)
          .slice(-6)
          .map((t) => {
            const body = t.toolCalls?.length
              ? [t.content, t.toolCalls.map((tc) => `${tc.name}(${JSON.stringify(tc.arguments)})`).join('; ')].filter(Boolean).join(' ')
              : t.content;
            return `- [${t.role}] ${body.replace(/\s+/g, ' ').slice(-220)}`;
          })
          .join('\n');
        const stateBrief = [
          `COMPACTED_STATE (files=${[...filesChanged].join(',') || '-'}):`,
          compactedLines,
          `NEXT_ACTION: Continue task "${params.request.task.slice(0, 140)}" without repeating finished steps.`,
        ].join('\n');
        turns.splice(initialTurns.length, turns.length - initialTurns.length, { role: 'user', content: stateBrief });
        compactions += 1;
      }

      const messages: ChatMessage[] = [{ role: 'system', content: system }, ...turns];
      const estIn = params.budgeter.estimateMessagesTokens(messages, activeTools);
      peakInputTokens = Math.max(peakInputTokens, estIn);
      const workerPolicy = {
        targetContextLimit: tierAllocated,
        minOutputTokens: minOutput,
        safetyMargin: params.config.safetyMargin,
        compactionReserve,
        runawayGuard: params.config.runawayGuardTokens,
      };
      const workerObsCaps = params.budgeter.computeStepObservationCaps(
        estIn,
        workerPolicy,
        params.config.maxInlineOutputChars,
      );
      const maxTokens = params.budgeter.computeAllowedOutputTokens(messages, workerPolicy, activeTools);

      // Safety gate: verify budget fits within hard ceiling and output capacity is positive before dispatch
      await waitForGoalReview();
      if (!canAct()) return outcome('paused', 'Worker paused before another model request.');
      if (maxTokens < minOutput) {
        await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
          ts: new Date().toISOString(),
          step,
          role: 'budget_gate',
          estIn,
          minOutput,
          compactionReserve,
          safetyMargin: params.config.safetyMargin,
          tierAllocated,
          maxTokens,
          hardCeiling,
          note: 'escalated_no_room',
        });
        // Escalate to the main agent with partial results instead of looping.
        return {
          workerId: params.workerId, status: 'partial',
          summary: `Escalated: no room left after growing to ${tierAllocated}/${hardCeiling} tokens and compacting. Split the task or raise the worker's ceiling.${finishedSummary ? ' Progress: ' + finishedSummary : ''}`,
          filesChanged: [...filesChanged], spillPaths, tierAllocated, peakInputTokens, steps: stepsExecuted, expansions, compactions,
        };
      }

      // Report durable pool action before model dispatch (no credentials)
      params.pool?.reportEvent(params.workerId, 'model_request', { step, budget: tierAllocated });

      const infer = () => params.llm.streamChat({
        provider: params.config.provider,
        messages,
        maxTokens,
        tools: activeTools,
        signal: params.signal,
      });
      const response = params.sequentialLocal ? await params.scheduler.localCall(params.signal, infer) : await infer();
      if (typeof response.usage?.promptTokens === 'number') {
        peakInputTokens = Math.max(peakInputTokens, response.usage.promptTokens);
      }
      params.budgeter.recordUsage(messages, response.usage, activeTools);

      const cleanedReply = stripModelReasoningTags(response.content);
      const toolCalls = response.toolCalls?.length
        ? response.toolCalls
        : parseTextToolCalls(cleanedReply || response.content);

      await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
        ts: new Date().toISOString(),
        step,
        parentStepId: params.request.parentStepId,
        tierAllocated,
        role: 'assistant',
        finishReason: response.finishReason,
        content: cleanedReply || response.content,
        ...(toolCalls?.length ? { toolCalls } : {}),
        usage: response.usage,
      });

      if (response.finishReason === 'repetition_abort') {
        if (repetitionRetries++ >= 2) {
          return {
            workerId: params.workerId, status: 'partial',
            summary: 'Worker response repeatedly hit token repetition loops.',
            filesChanged: [...filesChanged], spillPaths, tierAllocated, peakInputTokens, steps: stepsExecuted, expansions, compactions,
          };
        }
        turns.push({ role: 'user', content: 'Previous output looped. Call a single tool concisely or reply FINAL: <summary>.' });
        continue;
      }

      if (response.finishReason === 'length') {
        if (cleanedReply.trim()) finishedSummary = cleanedReply.trim().slice(-500);
        if (truncatedRetries++ >= 2) {
          return {
            workerId: params.workerId, status: 'partial',
            summary: `Worker reply ran out of room after two retries.${finishedSummary ? ' Last partial reply: ' + finishedSummary : ''}`,
            filesChanged: [...filesChanged], spillPaths, tierAllocated, peakInputTokens, steps: stepsExecuted, expansions, compactions,
          };
        }
        // Not discarded: keep the partial reply, try to grow the budget, and continue.
        const grow = Math.min(Math.max(2048, maxTokens), Math.max(0, hardCeiling - tierAllocated));
        const extra = grow > 0 ? params.scheduler.tryReserveExtra(grow) : null;
        if (extra) { extraReleases.push(extra); tierAllocated += grow; expansions += 1; }
        await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
          ts: new Date().toISOString(), step, role: 'reply_cut_off', maxTokens, grewBy: extra ? grow : 0, tierAllocated,
        });
        turns.push({ role: 'assistant', content: cleanedReply || response.content });
        turns.push({ role: 'user', content: 'Your previous reply was cut off by the output limit. Continue exactly where it stopped. No tool calls from the cut-off reply ran: reissue any needed call in full. For large files, use write then edit.' });
        continue;
      }

      if (!toolCalls || toolCalls.length === 0) {
        return {
          workerId: params.workerId,
          status: 'done',
          summary: cleanedReply.replace(/^FINAL:\s*/i, '').trim() || finishedSummary || 'completed',
          filesChanged: [...filesChanged],
          spillPaths,
          tierAllocated,
          peakInputTokens,
          steps: stepsExecuted,
          expansions,
          compactions,
        };
      }

      turns.push({ role: 'assistant', content: cleanedReply, toolCalls });

      for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
        const tc = toolCalls[tcIdx]!;

        // Pause gate: before starting a new tool action, verify the pool is not
        // paused. While paused we soft-drain — the current in-flight action may
        // complete, but no new actions are started.
        if (params.pool) {
          await waitForGoalReview();
          const gate = params.pool.checkGate();
          if (!canAct() || !gate.allowed) {
            await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
              ts: new Date().toISOString(),
              step,
              role: 'exec',
              tool: tc.name,
              exitCode: -1,
              filesChanged: [],
              note: `paused: ${gate.reason}`,
              softDrained: true,
            });
            break;
          }
        }

        // Permission enforcement: read-only workers may not perform write/exec
        // actions; enforced here (not just by prompt).
        if (params.assignment && !isActionPermitted(params.assignment, tc.name)) {
          await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
            ts: new Date().toISOString(),
            step,
            role: 'exec',
            tool: tc.name,
            exitCode: -1,
            filesChanged: [],
            note: `action not permitted for restricted worker: ${tc.name}`,
          });
          continue;
        }

        // Restricted workers are scoped to exactly realpath-checked reads and
        // render_artifact: no bash/exec/write/edit, and no symlink escape from scope.
        const restricted = Boolean(params.assignment && params.assignment.restricted);
        if (restricted && (tc.name === 'read' || tc.name === 'edit') && params.assignment) {
          const target = String((tc.arguments as Record<string, unknown> | undefined)?.path ?? '').trim();
          if (!target || resolveScopedPath(params.assignment, target, params.workspace) === null) {
            await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
              ts: new Date().toISOString(),
              step,
              role: 'exec',
              tool: tc.name,
              exitCode: -1,
              filesChanged: [],
              note: `read out of scoped realpath or symlink escape: ${target}`,
            });
            continue;
          }
        }

        params.eventCallback?.({
          ts: new Date().toISOString(),
          workerId: params.workerId,
          type: 'tool_call',
          data: {
            tool: tc.name,
            toolCallId: tc.id,
            arguments: tc.arguments,
            step,
            assignmentSnapshot: params.assignment
              ? {
                  checkpointRevision: params.assignment.checkpointRevision,
                  goalVersion: params.assignment.goalVersion,
                  scope: params.assignment.scope,
                  permittedActions: params.assignment.permittedActions,
                }
              : undefined,
          },
        });

        await waitForGoalReview();
        if (!canAct()) return outcome('paused', 'Worker stopped before starting the tool.');
        params.pool?.reportEvent(params.workerId, 'tool_call', { step, tool: tc.name, toolCallId: tc.id, arguments: tc.arguments });
        const execRes = await executeAgentTool({
          toolCall: tc,
          workspace: params.workspace,
          sessionDir: params.sessionDir,
          policy: restricted && tc.name === 'edit' && params.config.sandboxPolicy !== 'workspace-read' ? 'workspace-write' : restricted ? 'workspace-read' : params.config.sandboxPolicy,
          allowPython: restricted ? false : params.config.allowPython,
          timeoutMs: params.config.executionTimeoutMs,
          readWindowChars: workerObsCaps.readWindowChars,
          tools: params.tools,
          sandbox: params.sandbox,
          onRequestApproval: params.onRequestApproval,
          signal: params.signal,
        });

        for (const f of execRes.filesChanged) filesChanged.add(f);

        const spilled = await spillIfOversized({
          sessionDir: params.sessionDir,
          stepId: `${params.workerId}_s${step}_${tcIdx + 1}`,
          text: execRes.output,
          maxInlineChars: workerObsCaps.maxInlineChars,
        });
        if (spilled.spill) spillPaths.push(spilled.spill.spillPath);

        await params.logger.appendSubagentEvent(params.sessionDir, params.workerId, {
          ts: new Date().toISOString(),
          step,
          role: 'exec',
          tool: tc.name,
          exitCode: execRes.exitCode,
          filesChanged: execRes.filesChanged,
          spillPath: spilled.spill?.spillPath,
          ...(execRes.artifact ? { artifact: execRes.artifact } : {}),
        });

        params.eventCallback?.({
          ts: new Date().toISOString(),
          workerId: params.workerId,
          type: 'tool_result',
          data: {
            tool: tc.name,
            toolCallId: tc.id,
            exitCode: execRes.exitCode,
            filesChanged: execRes.filesChanged,
            spillPath: spilled.spill?.spillPath,
            ...(execRes.artifact ? { artifact: execRes.artifact } : {}),
            resultSnapshot: {
              filesChanged: execRes.filesChanged,
              exitCode: execRes.exitCode,
              substantive: execRes.substantive,
              timedOut: Boolean(execRes.timedOut),
            },
          },
        });

        turns.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: spilled.inlineText,
        });
      }
    }
  } catch (err) {
    return {
      workerId: params.workerId,
      status: 'failed',
      summary: err instanceof Error ? err.message : String(err),
      filesChanged: [...filesChanged],
      spillPaths,
      tierAllocated,
      peakInputTokens,
      steps: stepsExecuted,
      expansions,
      compactions,
    };
  } finally {
    for (const rel of extraReleases) rel();
    release();
  }
}
