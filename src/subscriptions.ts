import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AuthInteraction, OAuthCredential } from '@earendil-works/pi-ai';
import { parseToolArgumentsJson, detectStreamRepetition, type StreamOptions } from './llm-client.ts';
import type { ModelResponse, TokenUsage, ToolCallRequest } from './types.ts';

interface CatalogModel { id: string; name: string; contextWindow?: number; maxOutputTokens?: number }
interface GoogleSession { accessToken: string; refreshToken: string; expiresAt: number; projectId: string; account?: string }
interface Attempt { authorizeUrl: string; redirectUri: string; pkce: { verifier: string }; waitCode(): Promise<string>; manual(code: string): void; cancel(): void }
interface GooglePlugin {
  resolveAntigravityOAuthConfig(): unknown;
  antigravityFlow(oauth: unknown): unknown;
  exchangeAntigravityCode(code: string, verifier: string, redirect: string, oauth: unknown, runtime: object, request: typeof fetch): Promise<GoogleSession>;
  refreshAntigravity(session: GoogleSession, oauth: unknown, request: typeof fetch): Promise<GoogleSession>;
  fetchAntigravityModels(session: GoogleSession, runtime: object, request: typeof fetch, signal?: AbortSignal): Promise<CatalogModel[]>;
  requestAntigravityContent(session: GoogleSession, payload: unknown, stream: boolean, runtime: object, request: typeof fetch, signal: AbortSignal): Promise<Response>;
}
interface WireChunk {
  type: string;
  text?: string;
  block?: { type: string; id?: string; name?: string; arguments?: string };
  reason?: { kind: string };
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; reasoningTokens?: number };
}
interface Translator {
  toAntigravityRequest(opts: object, messages: unknown[], project: string, streaming: boolean): unknown;
  streamAntigravity(body: ReadableStream<Uint8Array>, activity?: () => void, attachments?: undefined, signal?: AbortSignal): AsyncIterable<WireChunk>;
}
export interface GoogleCredential extends OAuthCredential { google: GoogleSession; catalog: CatalogModel[] }
export interface GoogleSubscription {
  login(interaction: AuthInteraction): Promise<GoogleCredential>;
  refresh(current: GoogleCredential, signal: AbortSignal): Promise<GoogleCredential>;
  discover?(current: GoogleCredential, signal: AbortSignal): Promise<GoogleCredential>;
  stream(credential: GoogleCredential, opts: StreamOptions): Promise<ModelResponse>;
}

// The migration installs a standalone bundle in BatonLITE's own data directory.
export async function loadGoogleSubscription(home: string): Promise<GoogleSubscription> {
  const { plugin, translator, OAuthFlowManager } = await import(pathToFileURL(path.join(home, 'subscription-runtime', 'antigravity.mjs')).href) as {
    plugin: GooglePlugin; translator: Translator; OAuthFlowManager: new () => { start(id: string, spec: unknown): Promise<Attempt> };
  };
  const flows = new OAuthFlowManager();
  const oauth = plugin.resolveAntigravityOAuthConfig();
  const boundedFetch = (signal?: AbortSignal): typeof fetch => (resource, init) => fetch(resource, {
    ...init, signal: AbortSignal.any([AbortSignal.timeout(90_000), ...[signal, init?.signal].filter((s): s is AbortSignal => Boolean(s))]),
  });
  const wrap = (google: GoogleSession, catalog: CatalogModel[]): GoogleCredential => ({ type: 'oauth', access: google.accessToken, refresh: google.refreshToken, expires: google.expiresAt, google, catalog });
  return {
    async login(interaction) {
      const signal = interaction.signal!;
      const attempt = await flows.start('antigravity', plugin.antigravityFlow(oauth));
      const cancel = () => attempt.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) cancel();
        interaction.notify({ type: 'auth_url', url: attempt.authorizeUrl, instructions: 'Choose the Google account you want to connect in the sign-in tab.' });
        const code = await attempt.waitCode();
        const session = await plugin.exchangeAntigravityCode(code, attempt.pkce.verifier, attempt.redirectUri, oauth, {}, boundedFetch(signal));
        const models = await plugin.fetchAntigravityModels(session, {}, boundedFetch(signal), signal);
        if (!models.length) throw new Error('Google returned no eligible models.');
        return wrap(session, models);
      } finally { signal.removeEventListener('abort', cancel); }
    },
    async refresh(current, signal) {
      if (current.expires > Date.now() + 60_000) return current;
      return wrap(await plugin.refreshAntigravity(current.google, oauth, boundedFetch(signal)), current.catalog);
    },
    async discover(current, signal) {
      const fresh = await this.refresh(current, signal);
      const catalog = await plugin.fetchAntigravityModels(fresh.google, {}, boundedFetch(signal), signal);
      return wrap(fresh.google, catalog);
    },
    async stream(credential, opts) {
      const controller = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const model = credential.catalog.find(m => m.id === opts.provider.model);
      if (!model) throw new Error('This model is not available on the selected Google account.');
      let content = '', finishReason: ModelResponse['finishReason'] = 'stop';
      let usage: TokenUsage | undefined;
      const toolCalls: ToolCallRequest[] = [];
      try {
        const wireMessages = opts.messages.map((m) => {
          if (m.role === 'tool') {
            return {
              role: 'tool',
              toolCallId: m.toolCallId ?? '',
              content: [{ type: 'text', text: m.content }],
            };
          }
          if (m.role === 'assistant') {
            const blocks: Array<Record<string, unknown>> = [];
            if (m.content) blocks.push({ type: 'text', text: m.content });
            for (const tc of m.toolCalls ?? []) {
              blocks.push({
                type: 'tool-call',
                id: tc.id,
                name: tc.name,
                arguments: tc.rawArguments ?? JSON.stringify(tc.arguments),
              });
            }
            return { role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '' }] };
          }
          return { role: m.role, content: [{ type: 'text', text: m.content }] };
        });
        const request = translator.toAntigravityRequest(
          {
            model: model.id,
            maxTokens: Math.min(opts.maxTokens, model.maxOutputTokens ?? opts.maxTokens),
            temperature: opts.temperature,
            stop: opts.stop,
            ...(opts.tools?.length ? { tools: opts.tools } : {}),
          },
          wireMessages,
          credential.google.projectId,
          true,
        );
        const response = await plugin.requestAntigravityContent(credential.google, request, true, {}, boundedFetch(signal), signal);
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('Invalid provider response.'); }
        for await (const chunk of translator.streamAntigravity(response.body, undefined, undefined, signal)) {
          if (chunk.type === 'text-delta' && chunk.text) {
            content += chunk.text; opts.onDelta?.(chunk.text);
            if (detectStreamRepetition(content)) { controller.abort(); return { content, finishReason: 'repetition_abort' }; }
          }
          if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call' && chunk.block.name) {
            const rawArgs = chunk.block.arguments ?? '{}';
            const parsedArgs = parseToolArgumentsJson(rawArgs);
            toolCalls.push({
              id: chunk.block.id || `call_${Date.now().toString(36)}_${toolCalls.length}`,
              name: chunk.block.name,
              arguments: parsedArgs.args,
              rawArguments: rawArgs,
              ...(parsedArgs.parseError ? { parseError: parsedArgs.parseError } : {}),
            });
          }
          if (chunk.type === 'usage' && chunk.usage) usage = { promptTokens: (chunk.usage.inputTokens + (chunk.usage.cacheReadTokens ?? 0)) || undefined, completionTokens: chunk.usage.outputTokens + (chunk.usage.reasoningTokens ?? 0) };
          if (chunk.type === 'finish' && chunk.reason?.kind === 'max-tokens') finishReason = 'length';
          if (chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls') finishReason = 'tool_calls';
          if (chunk.type === 'finish' && chunk.reason?.kind === 'error') throw new Error('Incomplete provider response.');
        }
        if (toolCalls.length > 0 && finishReason === 'stop') finishReason = 'tool_calls';
        return { content, ...(toolCalls.length > 0 ? { toolCalls } : {}), finishReason, usage };
      } catch {
        if (opts.signal?.aborted) return { content, finishReason: 'aborted' };
        throw new Error('Google Antigravity could not complete the request. Check your subscription, model access, and limits.');
      }
    },
  };
}
