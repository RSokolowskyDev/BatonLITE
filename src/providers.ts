import type { LlmClient } from './llm-client.ts';
import type { BatonConfig, ProviderConfig, ProviderProfile } from './types.ts';

export function providerKind(baseUrl: string): ProviderProfile['kind'] {
  try {
    const host = new URL(baseUrl).hostname;
    return host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host) ? 'local' : 'cloud';
  } catch {
    return 'cloud';
  }
}

export function listProviders(config: BatonConfig, linked: ProviderProfile[] = []): ProviderProfile[] {
  return [
    { ...config.provider, id: 'primary', name: 'Default provider', kind: providerKind(config.provider.baseUrl), ...config.providerPresentation?.primary },
    ...(config.providerProfiles ?? []),
    ...linked,
  ];
}

export function publicProvider(provider: ProviderConfig) {
  return { baseUrl: provider.baseUrl, model: provider.model, supportsPromptCacheStudy: provider.accountProvider === 'openai-codex', reasoningEfforts: provider.reasoningEfforts, reasoningEffort: provider.reasoningEffort, hasApiKey: Boolean(provider.apiKey || Object.keys(provider.headers ?? {}).some((k) => k.toLowerCase() === 'authorization')) };
}

// The built-in local-model is a setup placeholder, not a second LM Studio model.
export function defaultProviderId(config: BatonConfig, linked: ProviderProfile[]): string {
  const base = (url: string) => url.replace(/\/+$/, '');
  if (config.provider.model !== 'local-model' || config.provider.apiKey !== 'lm-studio' ||
      base(config.provider.baseUrl) !== 'http://127.0.0.1:1234/v1' ||
      config.provider.headers || config.providerPresentation?.primary) return 'primary';
  const models = [...(config.providerProfiles ?? []), ...linked].filter(p => p.kind === 'local' && base(p.baseUrl) === base(config.provider.baseUrl));
  return (models.find(p => p.model === 'default') ?? models[0])?.id ?? 'primary';
}

export function providerCatalog(config: BatonConfig, linked: ProviderProfile[] = []) {
  const defaultId = defaultProviderId(config, linked);
  return {
    defaultId,
    targetContextLimit: config.targetContextLimit,
    minimumContextLimit: config.safetyMargin + config.compactionReserve + config.minOutputTokens,
    profiles: listProviders(config, linked).filter(p => p.id !== 'primary' || defaultId === 'primary').map(({ id, name, kind, contextLimit, source, modelLabel, groupId, ...provider }) => ({
      id, name, kind, contextLimit, source, modelLabel, groupId: groupId ?? id, ...publicProvider(provider),
    })),
  };
}

export function parseProfile(body: Record<string, unknown>, id: string, config: BatonConfig, previous?: ProviderProfile): ProviderProfile {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const name = text(body.name);
  const baseUrl = text(body.baseUrl).replace(/\/+$/, '');
  const model = text(body.model);
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('Enter a complete API base URL, including http:// or https://.'); }
  if (!name || !model) throw new Error('A provider name and model are required.');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) API base URL without credentials, query, or fragment.');
  }
  if (body.kind !== 'local' && body.kind !== 'cloud') throw new Error('Select Local or Cloud.');
  const contextLimit = body.contextLimit ?? undefined;
  if (contextLimit !== undefined && (typeof contextLimit !== 'number' || !Number.isSafeInteger(contextLimit) || contextLimit < providerCatalog(config).minimumContextLimit)) {
    throw new Error(`Context limit must be at least ${providerCatalog(config).minimumContextLimit} tokens.`);
  }
  const sameOrigin = previous && new URL(previous.baseUrl).origin === url.origin;
  return {
    id, name, baseUrl, model, kind: body.kind, contextLimit,
    groupId: sameOrigin ? previous.groupId : undefined,
    modelLabel: sameOrigin && previous.model === model ? previous.modelLabel : undefined,
    apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : sameOrigin ? previous.apiKey : '',
    headers: sameOrigin && previous.headers ? Object.fromEntries(Object.entries(previous.headers).filter(([key]) =>
      typeof body.apiKey !== 'string' || key.toLowerCase() !== 'authorization')) : undefined,
  };
}

export function isNvidiaHostedEndpoint(baseUrl: string): boolean {
  return baseUrl.replace(/\/+$/, '') === 'https://integrate.api.nvidia.com/v1';
}

// NVIDIA's /models listing does not establish access for this key, or even
// that a model supports streaming chat. Probe the same transport as a turn.
export async function testNvidiaChat(provider: ProviderConfig, llm: Pick<LlmClient, 'streamChat'>) {
  try {
    const result = await llm.streamChat({
      provider,
      messages: [{ role: 'user', content: 'Reply with just OK.' }],
      maxTokens: 256,
      signal: AbortSignal.timeout(30_000),
    });
    if (result.finishReason === 'aborted') return { ok: false, error: 'NVIDIA chat timed out. Try again later.' };
    if (!result.content.trim()) return { ok: false, error: 'NVIDIA returned no text for this chat model.' };
    return { ok: true, testedModel: provider.model };
  } catch (err) {
    const statusCode = Number(/^Provider returned HTTP (\d{3})\./.exec(err instanceof Error ? err.message : '')?.[1]);
    if (statusCode === 401 || statusCode === 403) return { ok: false, error: `NVIDIA rejected access (HTTP ${statusCode}). Check your API key and model access.` };
    if (statusCode === 404 || statusCode === 410) return { ok: false, error: `This chat model is not available to this NVIDIA connection (HTTP ${statusCode}).` };
    if (statusCode === 429 || statusCode === 503) return { ok: false, error: `NVIDIA is throttling requests or at capacity (HTTP ${statusCode}). Try again later.` };
    return { ok: false, error: statusCode ? `NVIDIA chat returned HTTP ${statusCode}.` : 'Could not reach NVIDIA chat.' };
  }
}
