import { AccountUsageReader } from './account-usage.ts';
import os from 'node:os';
import { codexModels, codexThinking } from './account-models.ts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createModels, type AuthEvent, type AuthPrompt, type AuthType, type Credential, type CredentialStore, type Provider, type TSchema } from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { githubCopilotProvider } from '@earendil-works/pi-ai/providers/github-copilot';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import type { ProviderProfile, ModelResponse, ToolCallRequest } from './types.ts';
import type { StreamOptions } from './llm-client.ts';
import type { GoogleCredential, GoogleSubscription } from './subscriptions.ts';
import { detectStreamRepetition, hasCompleteCodeFence } from './llm-client.ts';

interface AccountIdentity { id: string; provider: string; label: string }
interface StoreData { deviceId: string; credentials: Record<string, Credential>; identities?: Record<string, AccountIdentity> }
export class AccountStore {
  private queue = Promise.resolve();
  private file: string;
  constructor(home: string) { this.file = path.join(home, 'accounts.json'); }
  private async load(): Promise<StoreData> {
    try { return JSON.parse(await readFile(this.file, 'utf8')) as StoreData; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not read saved accounts.');
      return { deviceId: randomUUID(), credentials: {} };
    }
  }
  private change<T>(edit: (data: StoreData) => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      const data = await this.load();
      const result = await edit(data);
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
      await rename(tmp, this.file);
      return result;
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }
  async read(id: string): Promise<Credential | undefined> { return (await this.load()).credentials[id]; }
  async identities(): Promise<AccountIdentity[]> {
    const data = await this.load();
    return Object.keys(data.credentials).map(id => data.identities?.[id] ?? { id, provider: id, label: '' });
  }
  async list() { return Object.entries((await this.load()).credentials).map(([providerId, { type }]) => ({ providerId, type })); }
  modify(id: string, edit: (current: Credential | undefined) => Promise<Credential | undefined>, identity?: AccountIdentity) {
    return this.change(async (data) => {
      const next = await edit(data.credentials[id]);
      if (next) {
        data.credentials[id] = next;
        if (identity) (data.identities ??= {})[id] = identity;
      }
      return data.credentials[id];
    });
  }
  delete(id: string) { return this.change(async (data) => { delete data.credentials[id]; if (data.identities) delete data.identities[id]; }); }
  rename(id: string, label: string) {
    return this.change(async data => {
      if (!Object.hasOwn(data.credentials, id)) return false;
      const identity = data.identities?.[id] ?? { id, provider: id, label: '' };
      (data.identities ??= {})[id] = { ...identity, label }; return true;
    });
  }
  scoped(identity: AccountIdentity): CredentialStore {
    const id = identity.id;
    return {
      read: () => this.read(id),
      list: async () => (await this.list()).filter(c => c.providerId === id).map(c => ({ ...c, providerId: identity.provider })),
      modify: (_, edit) => this.modify(id, edit),
      delete: () => this.delete(id),
    };
  }

  installationId() { return this.change(async (data) => data.deviceId); }
}

type LoginEvent = { url?: string; code?: string; message?: string };
interface Flow {
  id: string; provider: string; controller: AbortController;
  status: 'pending' | 'connected' | 'failed' | 'cancelled';
  event?: LoginEvent;
  error?: string;
  prompt?: Omit<AuthPrompt, 'signal'> & { id: string };
  answer?: (value: string) => void;
}
const providers = () => [openaiCodexProvider(), anthropicProvider(), xaiProvider(), githubCopilotProvider()];
const profileId = (provider: string, model: string) => 'account-' + createHash('sha256').update(JSON.stringify([provider, model])).digest('hex').slice(0, 20);
const displayName = (provider: Provider) => provider.id === 'openai-codex' ? 'ChatGPT / Codex' : provider.id === 'anthropic' ? 'Claude' : provider.id === 'xai' ? 'Grok' : provider.name;
function safeUrl(value: string) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined; }
  catch { return undefined; }
}

export class AccountConnections {
  private models;
  private store: AccountStore;
  private flows = new Map<string, Flow>();
  private google?: GoogleSubscription;
  constructor(home: string, allowed: ReadonlySet<string>, catalog: readonly Provider[] = providers(), google?: GoogleSubscription) {
    this.store = new AccountStore(home);
    this.google = google;
    this.models = createModels();
    for (const provider of catalog) if (allowed.has(provider.id)) this.models.setProvider(provider);
  }
  async catalog() {
    const saved = await this.store.identities();
    const types = new Map((await this.store.list()).map(p => [p.providerId, p.type]));
    const accountRows = (id: string) => saved.filter(a => a.provider === id).map(a => ({ id: a.id, label: a.label, type: types.get(a.id) }));
    return [...this.models.getProviders().map(p => ({ id: p.id, name: displayName(p), accounts: accountRows(p.id),
      oauth: p.auth.oauth ? 'Sign in' : undefined, apiKey: false })),
      { id: 'antigravity', name: 'Gemini via Google Antigravity', accounts: accountRows('antigravity'), oauth: this.google ? 'Sign in with Google' : undefined, apiKey: false,
        unavailable: this.google ? undefined : 'The Google subscription adapter has not been imported into BatonLITE.' }];
  }

  private usageReader = new AccountUsageReader();
  async usage(accountId: string) {
    const account = (await this.store.identities()).find(a => a.id === accountId);
    if (!account) return { status: 'unavailable', windows: [], message: 'Account disconnected.' };
    return this.usageReader.read(account.id, account.provider, await this.store.read(account.id));
  }
  // Discover with each account's own credential. A provider outage must not
  // erase that account's last known models or hide the other accounts.
  private async catalogCredential(account: AccountIdentity, provider: Provider | undefined, refresh: boolean) {
    const previous = await this.store.read(account.id);
    if (!refresh || previous?.type !== 'oauth') return previous;
    const signal = AbortSignal.timeout(9_000);
    try {
      const oauth = provider?.auth.oauth;
      const updated = account.provider === 'antigravity'
        ? await this.google?.discover?.(previous as GoogleCredential, signal)
        : oauth && (account.provider === 'github-copilot' || previous.expires <= Date.now())
          ? await oauth.refresh(previous, signal) : undefined;
      if (!updated) return previous;
      return await this.store.modify(account.id, async current =>
        current?.type === 'oauth' && current.access === previous.access && current.refresh === previous.refresh
          ? updated : undefined);
    } catch {
      return previous;
    }
  }
  async profiles(refresh = false): Promise<ProviderProfile[]> {
    const saved = await this.store.identities();
    return (await Promise.all(saved.map(async (account) => {
      const provider = this.models.getProvider(account.provider);
      const credential = await this.catalogCredential(account, provider, refresh);
      const google = account.provider === 'antigravity' && this.google ? credential as GoogleCredential | undefined : undefined;
      if (!provider && !google) return [];
      const siblings = saved.filter(a => a.provider === account.provider);
      const label = account.label || (siblings.length > 1 ? `Account ${siblings.indexOf(account) + 1}` : '');
      const models = provider ? await codexModels(provider, credential, refresh) : google?.catalog ?? [];
      return models.map(model => ({
        id: profileId(account.id, model.id), name: (provider ? displayName(provider) : 'Gemini via Google Antigravity') + (label ? ` (${label})` : ''), kind: 'cloud' as const,
        source: 'account' as const, groupId: `account:${account.id}`, accountProvider: account.provider, accountId: account.id, model: model.id, modelLabel: model.name,
        baseUrl: '', apiKey: '', contextLimit: model.contextWindow,
        ...(account.provider === 'openai-codex' && 'reasoning' in model ? codexThinking(model) : {}),
      }));
    }))).flat();
  }
  private notify(flow: Flow, event: AuthEvent) {
    if (event.type === 'auth_url') flow.event = { url: safeUrl(event.url), message: event.instructions };
    if (event.type === 'device_code') flow.event = { url: safeUrl(event.verificationUri), code: event.userCode };
    if (event.type === 'progress' && !flow.event?.url) flow.event = { message: event.message };
  }
  start(provider: string, type: AuthType) {
    const auth = this.models.getProvider(provider)?.auth;
    const google = provider === 'antigravity' && type === 'oauth' ? this.google : undefined;
    if (type !== 'oauth' || (!google && !auth?.oauth)) return undefined;
    if ([...this.flows.values()].some(f => f.status === 'pending' && f.provider === provider)) return undefined;
    const flow: Flow = { id: randomUUID(), provider, status: 'pending', controller: new AbortController() };
    this.flows.set(flow.id, flow);
    const timeout = setTimeout(() => flow.controller.abort(), 10 * 60_000).unref();
    void (async () => {
      try {
        const deviceId = await this.store.installationId();
        const identity = { id: randomUUID(), provider, label: '' };
        const isolated = createModels({ credentials: { ...this.store.scoped(identity), modify: (_, edit) => this.store.modify(identity.id, edit, identity) } });
        const interaction = {
          signal: flow.controller.signal,
          notify: (event: AuthEvent) => this.notify(flow, event),
          prompt: ({ signal, ...prompt }: AuthPrompt): Promise<string> => {
            if ((provider === 'openai-codex' || provider === 'anthropic') && prompt.type === 'select' && prompt.options.some(o => o.id === 'browser')) return Promise.resolve('browser');
            if (provider === 'github-copilot' && prompt.type === 'text' && prompt.message.startsWith('GitHub Enterprise URL/domain')) return Promise.resolve('');
            return new Promise((resolve, reject) => {
            const combined = signal ? AbortSignal.any([signal, flow.controller.signal]) : flow.controller.signal;
            if (combined.aborted) return reject(combined.reason);
            const cancel = () => { flow.prompt = undefined; flow.answer = undefined; reject(combined.reason); };
            combined.addEventListener('abort', cancel, { once: true });
            flow.prompt = { ...prompt, id: randomUUID() };
            flow.answer = value => { combined.removeEventListener('abort', cancel); flow.prompt = undefined; flow.answer = undefined; resolve(value); };
            });
          },
        };
        if (google) {
          const credential = await google.login(interaction);
          flow.controller.signal.throwIfAborted();
          await this.store.modify(identity.id, async () => credential, identity);
        } else {
          isolated.setProvider(this.models.getProvider(provider)!);
          await isolated.login(provider, type, interaction, { getDeviceId: () => deviceId, agentName: 'BatonLITE' });
        }
        flow.status = 'connected';
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') flow.error = 'BatonLITE cannot save accounts. Restart it with BATON_HOME set to a writable private directory.';
        flow.status = flow.controller.signal.aborted ? 'cancelled' : 'failed';
      } finally {
        clearTimeout(timeout); flow.prompt = undefined; flow.answer = undefined; flow.event = undefined;
        setTimeout(() => this.flows.delete(flow.id), 60_000).unref();
      }
    })();
    return this.status(flow.id);
  }
  status(id: string) {
    const flow = this.flows.get(id);
    if (!flow) return undefined;
    return { id, provider: flow.provider, status: flow.status, error: flow.error, event: flow.event, prompt: flow.prompt };
  }
  answer(id: string, promptId: unknown, value: unknown) {
    const flow = this.flows.get(id);
    if (!flow?.answer || flow.prompt?.id !== promptId || typeof value !== 'string' || !value.trim() || value.length > 16000) return false;
    flow.answer(value.trim()); return true;
  }
  cancel(id: string) { this.flows.get(id)?.controller.abort(); }
  async rename(id: string, label: unknown) {
    if (typeof label !== 'string' || label.trim().length > 60) return false;
    return this.store.rename(id, label.trim());
  }
  async disconnect(id: string) {
    if (!await this.store.read(id)) return false;
    await this.store.delete(id); return true;
  }
  close() { for (const flow of this.flows.values()) flow.controller.abort(); }
  async stream(opts: StreamOptions): Promise<ModelResponse> {
    const id = opts.provider.accountProvider!;
    const accountId = opts.provider.accountId ?? id;
    const account = (await this.store.identities()).find(a => a.id === accountId && a.provider === id);
    if (account && id === 'antigravity' && this.google) {
      const google = this.google;
      const signal = opts.signal ?? new AbortController().signal;
      try {
        let credential = await this.store.read(account.id) as GoogleCredential | undefined;
        if (credential && credential.expires <= Date.now() + 60_000) {
          credential = await this.store.modify(account.id, async current => current ? google.refresh(current as GoogleCredential, signal) : undefined) as GoogleCredential | undefined;
        }
        if (!credential) throw new Error('Disconnected.');
        return await google.stream(credential, opts);
      } catch {
        if (signal.aborted) return { content: '', finishReason: 'aborted' };
        throw new Error('Google Antigravity request failed. Check your account access or reconnect it.');
      }
    }
    const provider = this.models.getProvider(id);
    const available = provider && account ? await codexModels(provider, await this.store.read(account.id)) : [];
    const model = available.find(model => model.id === opts.provider.model);
    if (!account || !provider || !model) throw new Error('This account is disconnected. Reconnect it in Accounts.');
    if (opts.messages.some(m => m.images?.length) && !model.input.includes('image')) {
      throw new Error('This model does not support screenshots. Choose a vision-capable model.');
    }
    const controller = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const isolated = createModels({ credentials: this.store.scoped(account) });
    isolated.setProvider(provider);
    const effort = id === 'openai-codex' ? opts.provider.reasoningEffort ?? codexThinking(model).reasoningEffort : undefined;
    const stream = isolated.streamSimple(model, {
      systemPrompt: opts.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n'),
      ...(opts.tools?.length ? {
        tools: opts.tools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters as TSchema,
        })),
      } : {}),
      messages: opts.messages.flatMap<import('@earendil-works/pi-ai').Message>(m => {
        if (m.role === 'system') return [];
        if (m.role === 'user') return [{ role: 'user' as const, content: m.images?.length ? [
          { type: 'text' as const, text: m.content },
          ...m.images.map(image => ({ type: 'image' as const, ...image })),
        ] : m.content, timestamp: 0 }];
        if (m.role === 'tool') {
          return [{
            role: 'toolResult' as const,
            toolCallId: m.toolCallId ?? '',
            toolName: m.toolName ?? '',
            content: [{ type: 'text' as const, text: m.content }],
            isError: false,
            timestamp: 0,
          }];
        }
        const blocks: import('@earendil-works/pi-ai').AssistantMessage['content'] = [];
        if (m.content) blocks.push({ type: 'text' as const, text: m.content });
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            blocks.push({
              type: 'toolCall' as const,
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments as import('@earendil-works/pi-ai').JsonObject,
            });
          }
        }
        if (blocks.length === 0) blocks.push({ type: 'text' as const, text: '' });
        return [{
          role: 'assistant' as const,
          content: blocks,
          timestamp: 0,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: zeroUsage,
          stopReason: (m.toolCalls?.length ? 'toolUse' : 'stop') as 'toolUse' | 'stop',
        }];
      }),
    }, {
      maxTokens: Math.min(opts.maxTokens, model.maxTokens),
      ...(id === 'openai-codex' && opts.promptCache ? (opts.promptCache.key
        ? { sessionId: opts.promptCache.key, cacheRetention: 'short' as const }
        : { cacheRetention: 'none' as const }) : {}),
      ...(effort ? { reasoning: effort === 'none' ? 'off' : effort } : {}),
      ...(opts.toolChoice ? { toolChoice: opts.toolChoice } : {}),
      signal,
    });
    let content = '';
    let codeBlockStopped = false;
    for await (const event of stream) {
      if (event.type !== 'text_delta') continue;
      content += event.delta; opts.onDelta?.(event.delta);
      if (opts.stopAfterCodeBlock && !opts.tools?.length && hasCompleteCodeFence(content)) {
        codeBlockStopped = true;
        controller.abort();
        break;
      }
      if (detectStreamRepetition(content)) { controller.abort(); return { content, finishReason: 'repetition_abort' }; }
    }
    if (codeBlockStopped) {
      return { content, finishReason: 'stop' };
    }
    const result = await stream.result();
    if (opts.signal?.aborted) return { content, finishReason: 'aborted' };
    if (signal.aborted || result.stopReason === 'aborted') return { content, finishReason: 'aborted' };
    if (result.stopReason === 'error') {
      const detail = typeof (result as { errorMessage?: unknown }).errorMessage === 'string'
        ? (result as { errorMessage: string }).errorMessage.replace(/\s+/g, ' ').slice(0, 180)
        : '';
      throw new Error(detail ? `Account provider error: ${detail}` : 'The account provider could not complete this request. Check your sign-in, model access, and provider limits.');
    }
    const toolCalls: ToolCallRequest[] = result.content.flatMap((item): ToolCallRequest[] => {
      if (item.type !== 'toolCall') return [];
      return [{
        id: item.id,
        name: item.name,
        arguments: (item.arguments ?? {}) as Record<string, unknown>,
        rawArguments: JSON.stringify(item.arguments ?? {}),
        ...(item.argumentsError ? { parseError: item.argumentsError } : {}),
      }];
    });
    const { input, output, cacheRead, cacheWrite, totalTokens } = result.usage;
    const finishReason = toolCalls.length > 0 || result.stopReason === 'toolUse'
      ? 'tool_calls'
      : result.stopReason === 'length'
        ? 'length'
        : 'stop';
    return {
      content: content || result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join(''),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      finishReason,
      usage: totalTokens > 0 ? { promptTokens: input + cacheRead + cacheWrite || undefined, completionTokens: output, totalTokens, ...(id === 'openai-codex' ? { cachedInputTokens: cacheRead, uncachedInputTokens: input + cacheWrite } : {}) } : undefined,
    };
  }
}
