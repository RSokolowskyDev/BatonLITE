import { stripModelReasoningTags } from './sandbox.ts';
import type { ChatMessage, FinishReason, ModelResponse, ProviderConfig, TokenUsage, ToolCallRequest, ToolDefinition } from './types.ts';

export interface StreamOptions {
  provider: ProviderConfig;
  promptCache?: { key: string } | { key: null };
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
  stop?: string[];
  stopAfterCodeBlock?: boolean;
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  /** Ask the server to skip hidden reasoning (OpenAI-compatible chat_template_kwargs). Dropped if rejected. */
  noThinking?: boolean;
  signal?: AbortSignal;
  onDelta?: (chunk: string) => void;
  repetitionWindow?: number;
  repetitionThreshold?: number;
}

export function parseToolArgumentsJson(raw: string): { args: Record<string, unknown>; parseError?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return { args: {}, parseError: 'Tool arguments must be a JSON object.' };
  } catch (err) {
    return {
      args: {},
      parseError: `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function toWireMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? '',
        content: m.content,
      };
    }
    if (m.role === 'user' && m.images?.length) return { role: 'user', content: [
      { type: 'text', text: m.content },
      ...m.images.map(image => ({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } })),
    ] };
    return { role: m.role, content: m.content };
  });
}

export function hasCompleteCodeFence(text: string): boolean {
  const cleaned = stripModelReasoningTags(text);
  if (/^FINAL:/i.test(cleaned)) return false;
  const open = /```(?:ts|typescript|js|javascript|py|python)?\s*\n/i.exec(cleaned);
  if (!open) return false;
  const afterOpen = cleaned.slice(open.index + open[0].length);
  return afterOpen.includes('\n```') || afterOpen.endsWith('```');
}

/**
 * Detects degenerate repeating n-gram loops at the tail of streamed text
 * (e.g. "00112233 00112233 ..." or repeated phrase loops).
 */
export function detectStreamRepetition(
  text: string,
  minPatternLen = 8,
  maxPatternLen = 64,
  minRepeats = 5,
): string | null {
  const windowSize = maxPatternLen * minRepeats;
  if (text.length < minPatternLen * minRepeats) return null;
  const tail = text.slice(-windowSize);

  for (let len = minPatternLen; len <= maxPatternLen; len++) {
    if (tail.length < len * minRepeats) break;
    const unit = tail.slice(-len);
    if (unit.trim().length < 3) continue;
    const distinctChars = new Set(unit).size;
    // Short single-char/divider sequences (like 40x 'a' log payloads or markdown '===') are legitimate;
    // only flag low-diversity units if they form a genuinely long runaway tail (>= 160 chars).
    const requiredRepeats = distinctChars < 3 ? Math.max(minRepeats, Math.ceil(160 / len)) : minRepeats;
    if (tail.length < len * requiredRepeats) continue;
    let repeats = 1;
    let idx = tail.length - len * 2;
    while (idx >= 0 && tail.slice(idx, idx + len) === unit) {
      repeats++;
      idx -= len;
      if (repeats >= requiredRepeats) {
        return unit;
      }
    }
  }
  return null;
}

export class LlmClient {
  private accountStream?: (opts: StreamOptions) => Promise<ModelResponse>;
  constructor(accountStream?: (opts: StreamOptions) => Promise<ModelResponse>) { this.accountStream = accountStream; }
  /**
   * A dropped connection or gateway error before the reply completes leaves no side effects,
   * so the call is retried twice with backoff. Aborts and client errors are not retried.
   */
  async streamChat(opts: StreamOptions): Promise<ModelResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.streamChatOnce(opts);
      } catch (err) {
        const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err);
        const transient = /terminated|ECONNRESET|socket hang up|fetch failed|other side closed|UND_ERR|ETIMEDOUT|EPIPE|HTTP (?:429|5\d\d)/i.test(msg);
        if (!transient || attempt >= 2 || opts.signal?.aborted) throw err;
        // The backoff ends at once if the caller aborts, so a stopped worker never sleeps through a stop.
        await new Promise<void>(r => {
          const t = setTimeout(r, 2000 * (attempt + 1));
          opts.signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
        });
        if (opts.signal?.aborted) return { content: '', finishReason: 'aborted' };
      }
    }
  }

  private async streamChatOnce(opts: StreamOptions): Promise<ModelResponse> {
    if (!Number.isSafeInteger(opts.maxTokens) || opts.maxTokens < 1) {
      throw new Error('Cannot dispatch inference without a positive output token budget.');
    }
    if (opts.provider.accountProvider) {
      if (!this.accountStream) throw new Error('Account transport unavailable.');
      try {
        return await this.accountStream(opts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (opts.signal?.aborted || /disconnected|reconnect|unavailable/i.test(msg)) throw err;
        await new Promise((r) => setTimeout(r, 1500));
        if (opts.signal?.aborted) return { content: '', finishReason: 'aborted' };
        return this.accountStream(opts);
      }
    }
    const base = opts.provider.baseUrl.replace(/\/+$/, '');
    const url = `${base}/chat/completions`;
    const controller = new AbortController();

    const onExternalAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        return { content: '', finishReason: 'aborted' };
      }
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const body: Record<string, unknown> = {
      model: opts.provider.model,
      messages: toWireMessages(opts.messages),
      max_tokens: opts.maxTokens,
      temperature: opts.temperature ?? 0.2,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      if (opts.toolChoice) {
        body.tool_choice = opts.toolChoice;
      }
    }
    if (opts.stop && opts.stop.length > 0) {
      body.stop = opts.stop;
    }
    if (opts.provider.reasoningEffort) {
      body.reasoning_effort = opts.provider.reasoningEffort;
    }
    if (opts.noThinking) {
      body.chat_template_kwargs = { enable_thinking: false, thinking: false };
      if (!body.reasoning_effort) body.reasoning_effort = 'low';
    }

    let content = '';
    let finishReason: FinishReason = 'stop';
    let usage: TokenUsage | undefined;
    let codeBlockStopped = false;
    const pendingToolCalls = new Map<number, { id: string; name: string; rawArguments: string }>();

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(opts.provider.headers ?? {}),
      };
      if (opts.provider.apiKey) {
        headers.Authorization = `Bearer ${opts.provider.apiKey}`;
      }

      const request = () => fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
      let res = await request();
      let errorText = !res.ok ? await res.text().catch(() => '') : '';
      if ([400, 422].includes(res.status) && /stream_options|include_usage|reasoning_effort|chat_template_kwargs|tools|tool_choice/i.test(errorText)) {
        // Some compatible servers stream normally but reject optional extensions.
        if (/stream_options|include_usage/i.test(errorText)) delete body.stream_options;
        if (/reasoning_effort/i.test(errorText)) delete body.reasoning_effort;
        if (/chat_template_kwargs/i.test(errorText)) delete body.chat_template_kwargs;
        if (/tools|tool_choice/i.test(errorText)) {
          delete body.tools;
          delete body.tool_choice;
        }
        res = await request();
        if (!res.ok) errorText = await res.text().catch(() => errorText);
      }
      if (!res.ok || !res.body) {
        let serverDetail = '';
        if (errorText.trim()) {
          try {
            const parsedErr = JSON.parse(errorText) as { error?: { message?: string }; detail?: string; message?: string };
            serverDetail = parsedErr.error?.message ?? parsedErr.detail ?? parsedErr.message ?? '';
          } catch {
            serverDetail = errorText.trim();
          }
        }
        const suffix = serverDetail ? ` (${serverDetail.replace(/\s+/g, ' ').slice(0, 220)})` : ' Check the API URL, model, and credentials.';
        throw new Error(`Provider returned HTTP ${res.status}.${suffix}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line || !line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;

          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (parsed.usage && typeof parsed.usage === 'object') {
            const u = parsed.usage as Record<string, unknown>;
            usage = {
              promptTokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined,
              completionTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined,
              totalTokens: typeof u.total_tokens === 'number' ? u.total_tokens : undefined,
            };
          }

          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const first = choices[0] as Record<string, unknown> | undefined;
          if (!first) continue;

          const delta = first.delta as Record<string, unknown> | undefined;
          const deltaContent = typeof delta?.content === 'string' ? delta.content : '';
          if (deltaContent) {
            content += deltaContent;
            opts.onDelta?.(deltaContent);

            if (opts.stopAfterCodeBlock && !opts.tools?.length && pendingToolCalls.size === 0 && hasCompleteCodeFence(content)) {
              codeBlockStopped = true;
              finishReason = 'stop';
              controller.abort();
              break;
            }
            if (detectStreamRepetition(content)) {
              finishReason = 'repetition_abort';
              controller.abort();
              break;
            }
          }

          const deltaToolCalls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
          for (const rawTc of deltaToolCalls) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const tc = rawTc as {
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            };
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            let entry = pendingToolCalls.get(idx);
            if (!entry) {
              entry = {
                id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${Date.now().toString(36)}_${idx}`,
                name: '',
                rawArguments: '',
              };
              pendingToolCalls.set(idx, entry);
            } else if (typeof tc.id === 'string' && tc.id) {
              entry.id = tc.id;
            }
            if (typeof tc.function?.name === 'string' && tc.function.name) {
              entry.name += tc.function.name;
            }
            if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
              entry.rawArguments += tc.function.arguments;
            }
          }

          if (first.finish_reason === 'length') {
            finishReason = 'length';
          } else if (first.finish_reason === 'tool_calls') {
            finishReason = 'tool_calls';
          } else if (first.finish_reason === 'stop') {
            finishReason = 'stop';
          }
        }
        if (finishReason === 'repetition_abort' || codeBlockStopped) break;
      }

      const toolCalls: ToolCallRequest[] = [...pendingToolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([, tc]) => Boolean(tc.name))
        .map(([, tc]) => {
          const parsedArgs = parseToolArgumentsJson(tc.rawArguments);
          return {
            id: tc.id,
            name: tc.name,
            arguments: parsedArgs.args,
            rawArguments: tc.rawArguments,
            ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError } : {}),
          };
        });
      if (toolCalls.length > 0 && finishReason === 'stop') {
        finishReason = 'tool_calls';
      }

      return { content, ...(toolCalls.length > 0 ? { toolCalls } : {}), finishReason, usage };
    } catch (err) {
      if (finishReason === 'repetition_abort' || codeBlockStopped) {
        return { content, finishReason, usage };
      }
      if (opts.signal?.aborted) {
        return { content, finishReason: 'aborted', usage };
      }
      throw err;
    } finally {
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
