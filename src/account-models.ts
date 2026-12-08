import { createHash } from 'node:crypto';
import type { ReasoningEffort } from './types.ts';
import type { Credential, Provider } from '@earendil-works/pi-ai';

const levels = ['none','minimal','low','medium','high','xhigh','max'] as const;
export function codexThinking(model: ReturnType<Provider['getModels']>[number]) {
  if (!model.reasoning) return {};
  const found = model as typeof model & { defaultReasoningEffort?: ReasoningEffort };
  const map = model.thinkingLevelMap;
  const reasoningEfforts = levels.filter(level => {
    const value = map?.[level === 'none' ? 'off' : level];
    return value !== null && (level !== 'xhigh' && level !== 'max' || value !== undefined);
  });
  const reasoningEffort = reasoningEfforts.find(e => e === found.defaultReasoningEffort)
    ?? reasoningEfforts.find(e => e === 'medium') ?? reasoningEfforts[0];
  return { reasoningEfforts, reasoningEffort };
}
function discoveredThinking(raw: unknown, defaultEffort: unknown, id: string) {
  const available = Array.isArray(raw) ? levels.filter(level => raw.includes(level)) : [];
  if (!available.length && /^(gpt-6(?:[.-]|$)|gpt-5\.6-)/.test(id)) available.push('low','medium','high','xhigh','max');
  if (!available.length) return {};
  return { reasoning: true, thinkingLevelMap: Object.fromEntries(levels.map(level => [level === 'none' ? 'off' : level, available.includes(level) ? level : null])), defaultReasoningEffort: levels.find(level => level === defaultEffort) };
}
const liveCatalogs = new Map<string, { at: number; models: ReturnType<Provider['getModels']> }>();

const codexVersionFloor = '0.153.4';
let versionLookup: { until: number; value: Promise<string> } | undefined;
function codexCatalogVersion() {
  if (!versionLookup || versionLookup.until <= Date.now()) {
    const lookup = { until: Date.now() + 3_600_000, value: Promise.resolve(codexVersionFloor) };
    lookup.value = fetch('https://registry.npmjs.org/@openai%2fcodex/latest', {
      signal: AbortSignal.timeout(2500), redirect: 'error',
    }).then(async response => {
      if (!response.ok) throw new Error('Version lookup failed');
      const { version } = await response.json();
      if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid version');
      return version;
    }).catch(() => { lookup.until = Date.now() + 60_000; return codexVersionFloor; });
    versionLookup = lookup;
  }
  return versionLookup.value;
}

// Account-specific discovery uses only the credential owned by this connection.
export async function codexModels(provider: Provider, credential?: Credential, refresh = false) {
  const fallback = provider.getModels();
  if (provider.id === 'github-copilot') {
    const allowed = (credential as { availableModelIds?: string[] } | undefined)?.availableModelIds;
    return allowed ? fallback.filter(model => allowed.includes(model.id)) : fallback;
  }
  if (provider.id !== 'openai-codex') return fallback;
  const auth = credential as { access?: string; accountId?: string } | undefined;
  if (auth?.access && auth.accountId) {
    const key = createHash('sha256').update(auth.accountId + ':' + auth.access).digest('hex');
    const cached = liveCatalogs.get(key);
    if (!refresh && cached && Date.now() - cached.at < 300_000) return cached.models;
    try {
      const version = await codexCatalogVersion();
      const response = await fetch(`https://chatgpt.com/backend-api/codex/models?client_version=${version}`, {
        headers: { authorization: `Bearer ${auth.access}`, 'chatgpt-account-id': auth.accountId,
          originator: 'codex_cli_rs', accept: 'application/json' },
        signal: AbortSignal.timeout(7000), redirect: 'error',
      });
      if (!response.ok) throw new Error('Model discovery failed');
      const payload = await response.json() as any;
      const template = fallback.find(m => m.input.includes('image')) ?? fallback[0];
      if (!template || !Array.isArray(payload.models)) throw new Error('Missing catalog');
      const models = payload.models.filter((m: any) => typeof m.slug === 'string' && m.slug && m.visibility !== 'hide' && m.visibility !== 'none')
        .sort((a: any,b: any) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
        .map((m: any) => ({ ...(fallback.find(candidate => candidate.id === m.slug) ?? template), ...discoveredThinking(m.supported_reasoning_levels?.map((e: { effort: string }) => e.effort), m.default_reasoning_level, m.slug), id: m.slug, name: m.display_name || m.slug,
          contextWindow: Number.isFinite(m.context_window) && m.context_window > 0 ? m.context_window : template.contextWindow }));
      if (!models.length) throw new Error('Empty discovery catalog');
      liveCatalogs.set(key, { at: Date.now(), models });
      return models;
    } catch {
      if (cached) return cached.models;
    }
  }
  return fallback;
}
