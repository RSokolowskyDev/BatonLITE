import { readFile } from 'node:fs/promises';
import type { ChatMessage, TokenUsage, ToolDefinition } from './types.ts';


const PER_MESSAGE_OVERHEAD_TOKENS = 8;
const DEFAULT_CHARS_PER_TOKEN = 3.0;
const MIN_CHARS_PER_TOKEN = 1.8;
const MAX_CHARS_PER_TOKEN = 5.0;

export interface ContextSnapshot {
  step: number; model: string; resets: number; contextLimit: number;
  loadedContextLimit?: number; configuredLimit?: number; reportedInputTokens?: number; limitSource?: string; minOutputTokens?: number;
  inputTokens: number; outputTokens: number; safetyMargin: number; compactionReserve: number;
  cachedInputTokens?: number; uncachedInputTokens?: number;
  estimatedGeneratedTokens?: number; reportedCompletionTokens?: number;
  sections: { key: string; text: string; tokens: number }[];
}

export interface BudgetPolicy {
  /** The agent's current context ceiling (main: 16-32K policy; worker: task estimate, adjustable). */
  targetContextLimit: number;
  /** Minimum room a reply needs before the harness compacts/expands first. Not a cap. */
  minOutputTokens: number;
  safetyMargin: number;
  compactionReserve: number;
  /** Optional high ceiling against runaway generation only (never the normal limit). */
  runawayGuard?: number;
}

export interface FileBatch {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  estimatedTokens: number;
}

export interface BudgetOutcomeRecord {
  scope: 'main' | 'subagent';
  model: string;
  allocatedContextLimit: number;
  ramRecommendedLimit?: number;
  loadedContextLimit?: number;
  taskProfile?: 'tool_authoring' | 'multi_file_code' | 'large_artifact' | 'standard';
  prefillTokens: number;
  peakInputTokens: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  steps: number;
  resets: number;
  expansions: number;
  stepsPerReset: number;
  charsPerToken: number;
  avgOutputTokensPerStep: number;
  status: string;
  durationMs: number;
}

export interface TaskContextEstimate {
  allocatedContext: number;
  taskProfile: 'tool_authoring' | 'multi_file_code' | 'large_artifact' | 'standard';
  expectedSteps: number;
  perStepOutputTokens: number;
  reservedSubagentBudget: number;
  reason: string;
}

export class TokenBudgeter {
  private charsPerToken: number;
  private lastKnownPromptTokens?: number;
  private lastKnownSentChars?: number;
  private avgOutputTokens = 320;

  constructor(initialCharsPerToken = DEFAULT_CHARS_PER_TOKEN) {
    this.charsPerToken = initialCharsPerToken;
  }

  resetCalibration(): void {
    this.charsPerToken = DEFAULT_CHARS_PER_TOKEN;
    this.lastKnownPromptTokens = undefined;
    this.lastKnownSentChars = undefined;
    this.avgOutputTokens = 320;
  }

  getAvgOutputTokens(): number {
    return Math.round(this.avgOutputTokens);
  }

  recordOutputTokens(completionTokens: number): void {
    if (!Number.isFinite(completionTokens) || completionTokens <= 0) return;
    this.avgOutputTokens = this.avgOutputTokens * 0.7 + completionTokens * 0.3;
  }

  getCalibration(): number {
    return Number(this.charsPerToken.toFixed(3));
  }


  estimateTextTokens(text: string): number {
    if (!text) return 0;
    return Math.ceil(text.length / this.charsPerToken);
  }

  private messageCharLength(m: ChatMessage): number {
    let chars = m.content.length;
    if (m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + (tc.rawArguments?.length ?? JSON.stringify(tc.arguments).length) + 16;
      }
    }
    if (m.toolName) chars += m.toolName.length + 8;
    return chars;
  }

  estimateMessagesTokens(messages: ChatMessage[], tools?: ToolDefinition[]): number {
    let total = tools?.length ? this.estimateTextTokens(JSON.stringify(tools)) : 0;
    for (const m of messages) {
      total += Math.ceil(this.messageCharLength(m) / this.charsPerToken) + PER_MESSAGE_OVERHEAD_TOKENS;
    }
    return total + messages.reduce((sum, m) => sum + (m.images?.length ?? 0) * 2048, 0);
  }

  recordUsage(sentMessages: ChatMessage[], usage?: TokenUsage, tools?: ToolDefinition[]): void {
    if (usage?.completionTokens && usage.completionTokens > 0) {
      this.recordOutputTokens(usage.completionTokens);
    }
    if (sentMessages.some(m => m.images?.length)) return; // Vision tokens cannot calibrate text.
    if (!usage?.promptTokens || usage.promptTokens <= 0) return;
    const toolsChars = tools?.length ? JSON.stringify(tools).length : 0;
    const sentChars = toolsChars + sentMessages.reduce((sum, m) => sum + this.messageCharLength(m), 0);
    const overhead = sentMessages.length * PER_MESSAGE_OVERHEAD_TOKENS;
    const contentTokens = Math.max(1, usage.promptTokens - overhead);
    const observed = sentChars / contentTokens;

    if (Number.isFinite(observed)) {
      const clamped = Math.min(MAX_CHARS_PER_TOKEN, Math.max(MIN_CHARS_PER_TOKEN, observed));
      // Exponential moving average so single-turn spikes do not destabilize estimates.
      this.charsPerToken = this.charsPerToken * 0.6 + clamped * 0.4;
    }
    this.lastKnownPromptTokens = usage.promptTokens;
    this.lastKnownSentChars = sentChars;
  }

  getLastExactPromptTokens(): number | undefined {
    return this.lastKnownPromptTokens;
  }

  /**
   * Computes allowed output tokens for the upcoming request, clamped by remaining window headroom.
   */
  /**
   * Output allowance for one model reply: whatever room remains under the
   * agent's context ceiling after input, safety margin and compaction reserve.
   * There is no fixed per-reply cap; `runawayGuard` is only a high safety
   * ceiling against degenerate generation. Returns 0 when there is no room
   * (callers compact, expand the budget, or escalate).
   */
  computeAllowedOutputTokens(messages: ChatMessage[], policy: BudgetPolicy, tools?: ToolDefinition[]): number {
    const estIn = this.estimateMessagesTokens(messages, tools);
    const room = policy.targetContextLimit - estIn - policy.safetyMargin - policy.compactionReserve;
    if (!Number.isFinite(room)) return 0;
    const guard = Number.isFinite(policy.runawayGuard) && policy.runawayGuard! > 0 ? policy.runawayGuard! : Number.MAX_SAFE_INTEGER;
    return Math.max(0, Math.floor(Math.min(guard, room)));
  }

  /**
   * True when the remaining room is below the minimum useful output
   * (`minOutputTokens`), i.e. the agent should compact before its next reply.
   */
  needsCompaction(messages: ChatMessage[], policy: BudgetPolicy, tools?: ToolDefinition[]): boolean {
    const minimum = Number.isFinite(policy.minOutputTokens) && policy.minOutputTokens > 0 ? policy.minOutputTokens : 1024;
    return this.computeAllowedOutputTokens(messages, policy, tools) < minimum;
  }



  /**
   * Task-level context allocation algorithm (distinct from hardware/RAM sizing):
   * estimates the continuous 512-aligned window needed for the specific task
   * (tool authoring/testing, multi-file repo editing, large-doc retrieval, or quick Q&A)
   * bounded within the loaded/hardware ceiling.
   */
  estimateTaskContext(params: {
    userMessage: string;
    prefillTokens: number;
    minOutputTokens: number;
    safetyMargin: number;
    compactionReserve: number;
    hardwareCeiling: number;
    workspaceFileCount?: number;
    workspaceTotalBytes?: number;
    largestFileBytes?: number;
    savedToolsCount?: number;
    blockAlign?: number;
  }): TaskContextEstimate {
    const align = Math.max(128, params.blockAlign ?? 512);
    const maxWin = Math.max(4096, params.hardwareCeiling);
    const files = params.workspaceFileCount ?? 0;
    const totalBytes = params.workspaceTotalBytes ?? 0;
    const maxFileBytes = params.largestFileBytes ?? 0;
    const msg = params.userMessage;

    const isToolAuthoring =
      /\b(saveTool|runTool|reusable tool|custom tool|create (?:a )?tool|write (?:a )?tool|build (?:a )?tool|extractor tool|parser tool|cli tool|\.baton\/tools)\b/i.test(msg) ||
      /\b(write|build|create)\b[\s\S]{0,40}\b(reusable|tool|helper|utility)\b[\s\S]{0,40}\b(call|use|run|test|bash|saveTool|runTool)\b/i.test(msg);
    const isLargeArtifact = maxFileBytes >= 30_000 || totalBytes >= 50_000;
    const isMultiFile =
      files >= 5 ||
      /\b(repo|codebase|patch|refactor|fix|bug|debug|test|suite|module|files)\b/i.test(msg);

    const taskProfile: TaskContextEstimate['taskProfile'] = isToolAuthoring
      ? 'tool_authoring'
      : isLargeArtifact
        ? 'large_artifact'
        : isMultiFile
          ? 'multi_file_code'
          : 'standard';

    const expectedSteps =
      taskProfile === 'tool_authoring'
        ? 6
        : taskProfile === 'multi_file_code'
          ? Math.min(10, 5 + Math.floor(Math.sqrt(Math.max(1, files))))
          : taskProfile === 'large_artifact'
            ? 6
            : 3;

    const perStepOutputTokens =
      taskProfile === 'tool_authoring'
        ? Math.max(460, this.avgOutputTokens)
        : taskProfile === 'multi_file_code'
          ? Math.max(380, this.avgOutputTokens)
          : Math.max(240, this.avgOutputTokens);

    const perStepObsTokens =
      taskProfile === 'large_artifact'
        ? 950
        : taskProfile === 'tool_authoring'
          ? 520
          : taskProfile === 'multi_file_code'
            ? 620
            : 320;

    const artifactBuffer = isLargeArtifact
      ? Math.min(8192, Math.max(2048, Math.ceil(maxFileBytes / 24)))
      : isToolAuthoring
        ? 2048 + ((params.savedToolsCount ?? 0) > 0 ? 512 : 0)
        : isMultiFile
          ? Math.min(4096, files * 220)
          : 0;

    const raw =
      params.prefillTokens +
      params.minOutputTokens +
      params.safetyMargin +
      params.compactionReserve +
      expectedSteps * (perStepOutputTokens + perStepObsTokens) +
      artifactBuffer;

    const minTaskFloor =
      taskProfile === 'standard'
        ? Math.min(maxWin, 6144)
        : Math.min(maxWin, 10240);
    const aligned = Math.ceil(raw / align) * align;
    const allocatedContext = Math.max(minTaskFloor, Math.min(maxWin, aligned));

    const reservedSubagentBudget =
      maxFileBytes >= 80_000 || (isMultiFile && files >= 12)
        ? Math.min(16384, Math.max(4096, Math.ceil((maxFileBytes / 24) / align) * align))
        : isToolAuthoring
          ? 4096
          : 0;

    const reason = `task=${taskProfile} steps~${expectedSteps} files=${files} maxFile=${Math.round(maxFileBytes / 1024)}KB -> ${allocatedContext}/${maxWin} (subagentReserve=${reservedSubagentBudget})`;
    return {
      allocatedContext,
      taskProfile,
      expectedSteps,
      perStepOutputTokens,
      reservedSubagentBudget,
      reason,
    };
  }

  /**
   * Computes observation/retrieval character budgets dynamically from remaining free context headroom:
   * allows generous evidence on early empty steps, then tapers cleanly toward compactionReserve.
   */
  computeStepObservationCaps(
    estimatedInputTokens: number,
    policy: BudgetPolicy,
    minInlineChars = 2400,
  ): {
    remainingTokens: number;
    maxInlineChars: number;
    readWindowChars: number;
    searchBudgetChars: number;
    searchExcerptChars: number;
    searchMaxMatches: number;
  } {
    const minimum = Number.isFinite(policy.minOutputTokens) && policy.minOutputTokens > 0 ? policy.minOutputTokens : 1024;
    const remainingTokens = Math.max(
      0,
      policy.targetContextLimit -
        estimatedInputTokens -
        minimum -
        policy.safetyMargin -
        policy.compactionReserve,
    );
    const floorChars = Number.isFinite(minInlineChars) ? Math.max(1200, minInlineChars) : 2400;
    const headroomChars = Math.floor(remainingTokens * 0.4 * this.charsPerToken);
    const maxInlineChars = Math.min(22_000, Math.max(floorChars, headroomChars));
    const readWindowChars = Math.min(18_000, Math.max(3800, Math.floor(maxInlineChars * 0.85)));
    const searchBudgetChars = Math.min(12_000, Math.max(2400, Math.floor(maxInlineChars * 0.65)));
    const searchExcerptChars = Math.min(2000, Math.max(900, Math.floor(searchBudgetChars * 0.35)));
    const searchMaxMatches = remainingTokens > 6000 ? 8 : 6;
    return {
      remainingTokens,
      maxInlineChars,
      readWindowChars,
      searchBudgetChars,
      searchExcerptChars,
      searchMaxMatches,
    };
  }

  /**
   * Builds stateless messages[] with a byte-identical static system prefix at index 0
   * to preserve cloud prompt caching across steps inside a mini-window.
   */
  buildLiveMessages(params: {
    staticSystemPrompt: string;
    customInstructions?: string;
    tools?: ToolDefinition[];
    toolsIndex: string;
    ledgerText: string;
    stateSummary: string;
    guideBlock?: string;
    recentTurns: ChatMessage[];
  }) {
    const { staticSystemPrompt, customInstructions = '', recentTurns, tools } = params;
    const system = staticSystemPrompt + (customInstructions ? '\n\n' + customInstructions : '');
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    const systemTokens = this.estimateTextTokens(staticSystemPrompt);
    const schemaTokens = tools?.length ? this.estimateTextTokens(JSON.stringify(tools)) : 0;
    const sections: ContextSnapshot['sections'] = [
      { key: 'system', text: staticSystemPrompt, tokens: systemTokens + schemaTokens },
      { key: 'instructions', text: customInstructions, tokens: this.estimateTextTokens(system) - systemTokens },
    ];
    let context = '';
    for (const [key, text] of [
      ['tools', params.toolsIndex.trim()], ['ledger', params.ledgerText.trim()],
      ['state', params.stateSummary.trim() ? 'STATE:\n' + params.stateSummary.trim() : ''],
      ['guide', params.guideBlock?.trim() ? 'GUIDE:\n' + params.guideBlock.trim() : ''],
    ] as const) {
      const before = this.estimateTextTokens(context);
      if (text) context += (context ? '\n\n' : '') + text;
      sections.push({ key, text, tokens: this.estimateTextTokens(context) - before });
    }
    if (context) messages.push({ role: 'user', content: context });
    messages.push(...recentTurns);
    sections.push({
      key: 'recent',
      text: recentTurns.map((m) => {
        const callPart = m.toolCalls?.length
          ? m.toolCalls.map((tc) => `${tc.name}(${tc.rawArguments ?? JSON.stringify(tc.arguments)})`).join('; ')
          : '';
        return `[${m.role}${m.toolName ? `:${m.toolName}` : ''}]\n${[m.content, callPart].filter(Boolean).join('\n')}`;
      }).join('\n\n'),
      tokens: recentTurns.reduce((sum, m) => sum + Math.ceil(this.messageCharLength(m) / this.charsPerToken), 0),
    });
    sections.push({ key: 'overhead', text: '', tokens: messages.length * PER_MESSAGE_OVERHEAD_TOKENS });
    return { messages, sections };
  }

  /**
   * Losslessly splits an oversized source/text file by line boundaries into batches fitting maxBatchTokens.
   */
  async batchFileByLines(filePath: string, maxBatchTokens: number): Promise<FileBatch[]> {
    const raw = await readFile(filePath, 'utf8');
    const lines = raw.split('\n');
    const batches: FileBatch[] = [];
    let currentLines: string[] = [];
    let startLine = 1;
    let currentTokens = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const lineTokens = this.estimateTextTokens(line + '\n');
      if (currentLines.length > 0 && currentTokens + lineTokens > maxBatchTokens) {
        batches.push({
          path: filePath,
          startLine,
          endLine: startLine + currentLines.length - 1,
          content: currentLines.join('\n'),
          estimatedTokens: currentTokens,
        });
        startLine = i + 1;
        currentLines = [];
        currentTokens = 0;
      }
      currentLines.push(line);
      currentTokens += lineTokens;
    }

    if (currentLines.length > 0) {
      batches.push({
        path: filePath,
        startLine,
        endLine: startLine + currentLines.length - 1,
        content: currentLines.join('\n'),
        estimatedTokens: currentTokens,
      });
    }
    return batches;
  }
}
