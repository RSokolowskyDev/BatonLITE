export type ClaimCheckerMode = 'clef-flash' | 'clef' | 'none';

export type SandboxPolicy = 'workspace-read' | 'workspace-write' | 'unrestricted';

export type TaskStatus = 'todo' | 'now' | 'done' | 'stalled' | 'failed';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProviderConfig {
  accountProvider?: string;
  accountId?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  reasoningEffort?: ReasoningEffort;
  reasoningEfforts?: ReasoningEffort[];
}

export interface ProviderProfile extends ProviderConfig {
  id: string;
  name: string;
  kind: 'local' | 'cloud';
  contextLimit?: number;
  modelLabel?: string;
  groupId?: string;
  source?: 'account';
}

export interface BatonConfig {
  customInstructions?: string;
  provider: ProviderConfig;
  providerProfiles?: ProviderProfile[];
  providerPresentation?: Partial<Record<'primary', Pick<ProviderProfile, 'name' | 'kind' | 'contextLimit'>>>;
  targetContextLimit: number;
  maxLocalContextLimit?: number;
  ramReserveFraction?: number;
  dynamicMainContext?: boolean;
  adaptiveLocalBudget?: boolean;
  advisoryEvidenceReview?: boolean;
  supervisorMode?: 'active' | 'shadow' | 'off';
  /** Legacy per-turn override. */
  supervisorShadow?: boolean;
  supervisorModelDir?: string;
  /** Active mode: extract required items and check each before completing (default on). */
  requiredItemsCheck?: boolean;
  /** Active mode: confirm citations exist and were read, and score cited claims against the evidence (default on). */
  evidenceCheck?: boolean;
  /** Claim checker for the evidence check. 'clef-flash' and 'clef' run on Cloudflare Workers AI; 'none' keeps only the citation check. */
  claimChecker?: ClaimCheckerMode;
  supervisorPython?: string;
  /** Active-mode cumulative input budget per turn, in tokens. Defaults to a multiple of the context ceiling. */
  workBudgetTokens?: number;
  /** Dynamic main max context ceiling (16K-32K, coding default 32K when feasible). */
  mainMaxTokens?: number;
  /** Per-worker arbitrary subagent token ceiling (e.g. 7370), estimable and runtime-adjustable. */
  subagentCeiling?: number;
  /** Minimum room a reply needs before compacting/expanding first. Not a per-reply cap. */
  minOutputTokens: number;
  /** High ceiling against runaway generation only. */
  runawayGuardTokens: number;
  safetyMargin: number;
  compactionReserve: number;
  totalConcurrentContextBudget: number;
  maxDepth: number;
  maxIndexedTools: number;
  maxProjectTools: number;
  toolPromotionUses: number;
  toolTtlDays: number;
  maxInlineOutputChars: number;
  stallThreshold: number;
  /** Safety ceiling on model steps in one turn; a pause, never a goal outcome. */
  maxStepsPerTurn: number;
  executionTimeoutMs: number;
  sandboxPolicy: SandboxPolicy;
  allowPython: boolean;
  logRoot: string;
  port: number;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  data: string;
}

export interface ChatMessage {
  images?: ChatImage[];
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCallRequest[];
  toolCallId?: string;
  toolName?: string;
}

export type PromptCacheArm = 'key' | 'no-key';
export interface PromptCacheSample {
  model: string;
  providerId?: string;
  effort?: ReasoningEffort;
  requests: number;
  cacheHits: number;
  cachedTokens: number;
  uncachedTokens: number;
  durationMs: number;
  firstTextMs: number;
  firstTextSamples: number;
}

export interface TokenUsage {
  cachedInputTokens?: number;
  uncachedInputTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'repetition_abort' | 'aborted' | 'error';

export interface ModelResponse {
  content: string;
  toolCalls?: ToolCallRequest[];
  finishReason: FinishReason;
  usage?: TokenUsage;
}

export interface TaskItem {
  id: string;
  status: TaskStatus;
  step: string;
  files: string[];
  note?: string;
}

export interface ToolIndexEntry {
  name: string;
  purpose: string;
  path: string;
  scope: 'session' | 'project';
  uses: number;
  lastUsedAt: number;
  lastExitCode: number;
  pinned?: boolean;
}

export interface SpillRef {
  spillPath: string;
  bytes: number;
  lines: number;
  preview: string;
}

export interface SubagentRequest {
  mode?: 'scout' | 'edit';
  task: string;
  files?: Array<{ path: string; startLine?: number; endLine?: number }>;
  facts?: string[];
  parentStepId?: string;
  depth?: number;
  /** Context limit for this request (root-coordinated). */
  contextLimit?: number;
}

export interface SubagentOutcome {
  workerId: string;
  status: 'done' | 'partial' | 'failed';
  summary: string;
  filesChanged: string[];
  spillPaths: string[];
  tierAllocated: number;
  peakInputTokens?: number;
  steps?: number;
  expansions?: number;
  compactions?: number;
}

export interface SessionMeta {
  promptCache?: { arm: PromptCacheArm; assignment: 'random' | 'manual' };
  promptCacheSamples?: PromptCacheSample[];
  distilledRequest?: { goal: string; brief: string };
  /** Required items for the ledger-based completion check, tied to a goal version. */
  requiredItems?: { goalVersion: number; items: Array<{ id: string; question: string }> };
  sessionId: string;
  workspace: string | null;
  workspaceSlug: string;
  date: string;
  goal: string;
  status: 'active' | 'done' | 'paused' | 'failed';
  model: string;
  providerId?: string;
  targetContextLimit: number;
  charsPerToken: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  resets: number;
  updatedAt: string;
  createdAt: string;
  archived?: boolean;
}

export interface SessionEvent {
  seq: number;
  ts: string;
  type:
    | 'session_start'
    | 'user_message'
    | 'assistant_message'
    | 'code_exec'
    | 'window_reset'
    | 'stall_stage_1'
    | 'stall_stage_2'
    | 'reply_cut_off'
    | 'subagent_result'
    | 'goal_updated'
    | 'goal_reviewed'
    | 'goal_review_failed'
    | 'goal_distilled'
    | 'follow_up_classified'
    | 'context_omission'
    | 'approval_request'
    | 'approval_decision'
    | 'budget_grant'
    | 'budget_gate'
    | 'evidence_review'
    | 'completion_review'
    | 'readiness_decision'
    | 'required_items'
    | 'items_check'
    | 'evidence_check'
    | 'task_progress_review'
    | 'budget_outcome'
    | 'turn_status'
    | 'final';
  data: Record<string, unknown>;
}

/**
 * Worker lifecycle types (subagent orchestration).
 * Kept in types.ts so both the worker pool and the root agent-loop/server/UI
 * share a single coordinate interface.
 */

export type WorkerStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'failed';

export interface WorkerAssignment {
  mode?: 'scout' | 'edit';
  /** Bounded task delegated to this worker. */
  task: string;
  /** Narrow scope describing what the worker may touch (e.g. a file glob or dir). */
  scope: string;
  /** Actions the worker is permitted to perform. Read-only workers: ['read','render_artifact']. */
  permittedActions: string[];
  /** Same selected model as the caller (root invariant). */
  model: string;
  /** Provider used to run this worker. */
  provider: ProviderConfig;
  /** Checkpoint (baton) revision this assignment was qualified against. */
  checkpointRevision: string;
  /** Goal version this assignment was qualified against. */
  goalVersion: number;
  /** Optional parent worker id (undefined when dispatched by main). */
  parentId?: string;
  /** Files made available to the worker. */
  files?: Array<{ path: string; startLine?: number; endLine?: number }>;
  /** Facts provided to the worker. */
  facts?: string[];
  /** Recursion depth of this worker. */
  depth?: number;
  /** Root-coordinated context ceiling for this worker (arbitrary, tokens). */
  contextLimit?: number;
  /** When true the worker is restricted to read-only Pi actions enforced at execution, not just by prompt. */
  restricted?: boolean;
}

export interface WorkerEvent {
  ts: string;
  workerId: string;
  type:
    | 'dispatched'
    | 'tool_call'
    | 'tool_result'
    | 'action'
    | 'progress'
    | 'paused'
    | 'resumed'
    | 'redirected'
    | 'stopped'
    | 'failed'
    | 'done'
    | 'uncertainty'
    | 'conflict';
  data: Record<string, unknown>;
}

export interface WorkerInfo {
  id: string;
  status: WorkerStatus;
  task: string;
  model: string;
  tokens: number;
  steps: number;
  startedAt: string;
  updatedAt: string;
  assignment?: WorkerAssignment;
}

export interface PoolConfig {
  /** Total shared context budget (main + workers). */
  totalBudget: number;
  /** Budget reserved for workers specifically. */
  workerReserve: number;
  /** Maximum concurrent workers. */
  maxConcurrentWorkers: number;
  /** Budget reserved for the main agent. */
  mainReserve: number;
  /** Weight added to the active count per worker for cap calculations. */
  weightPerWorker: number;
}

export interface PoolStatus {
  totalBudget: number;
  usedBudget: number;
  availableBudget: number;
  mainRegistered: boolean;
  workerCount: number;
  runningCount: number;
  pausedCount: number;
  stoppedCount: number;
  failedCount: number;
  paused: boolean;
  weightCap: number;
  activeCount: number;
  canDispatch: boolean;
}

export interface QueuedPoolAction {
  kind: 'resume' | 'redirect' | 'stop' | 'add';
  workerId?: string;
  assignment?: WorkerAssignment;
  goalVersion: number;
  batonRevision: string;
  ts: string;
}
