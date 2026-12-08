import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProviderProfile } from './types.ts';

const execFileAsync = promisify(execFile);

export interface LoadedModel {
  contextLength: number;
  model: string;
}

export interface LoadAttemptResult {
  loaded?: LoadedModel;
  error?: string;
}

export interface SystemMemoryInfo {
  totalBytes: number;
  availableBytes: number;
}

export interface LmStudioModelMetadata {
  key: string;
  displayName?: string;
  architecture?: string;
  paramsString?: string;
  paramsBillion?: number;
  sizeBytes?: number;
  maxContextLength?: number;
  quantBits?: number;
  loaded?: LoadedModel;
}

export interface ContextRecommendation {
  recommendedContext: number;
  totalConcurrentBudget: number;
  estimatedKvBytesPerToken: number;
  ramBudgetBytes: number;
  reason: string;
}

export interface LmStudioCatalogEntry {
  key: string;
  display_name?: string;
  architecture?: string | null;
  params_string?: string;
  size_bytes?: number;
  max_context_length?: number;
  quantization?: { name?: string; bits_per_weight?: number };
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>;
}

/**
 * Reads system RAM and available memory (using macOS vm_stat free+inactive+purgeable when available).
 */
export async function getSystemMemoryInfo(): Promise<SystemMemoryInfo> {
  const totalBytes = os.totalmem();
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('vm_stat', [], { timeout: 1500 });
      const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
      const grab = (label: string) => {
        const m = new RegExp(`Pages ${label}:\\s+(\\d+)\\.`, 'i').exec(stdout);
        return m ? Number(m[1]) : 0;
      };
      const freePages = grab('free') + grab('inactive') + grab('speculative') + grab('purgeable');
      if (freePages > 0) {
        return { totalBytes, availableBytes: Math.min(totalBytes, freePages * pageSize) };
      }
    } catch {
      // Fall back to Node's os.freemem().
    }
  }
  return { totalBytes, availableBytes: os.freemem() };
}

export function parseModelBillionParams(text: string): number | undefined {
  const m = /(?:^|[^\da-z.])(\d+(?:\.\d+)?)\s*b(?:[^\da-z]|$)/i.exec(text);
  if (!m) return undefined;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 && val <= 1000 ? val : undefined;
}

export function snapContextBlock(tokens: number, blockAlign = 512): number {
  return Math.max(blockAlign, Math.floor(tokens / blockAlign) * blockAlign);
}

/**
 * Computes a RAM-aware and model-aware local context limit (capped at maxCap, default 32K)
 * leaving ~15-20% system RAM reserve for macOS and other apps.
 */
export function estimateLocalContextLimit(params: {
  totalRamBytes: number;
  availableRamBytes: number;
  modelSizeBytes?: number;
  paramsBillion?: number;
  architecture?: string;
  modelMaxContext?: number;
  alreadyLoaded?: boolean;
  pagedKv?: boolean;
  maxCap?: number;
  minFloor?: number;
  ramReserveFraction?: number;
}): ContextRecommendation {
  const maxCap = params.maxCap ?? 32768;
  const minFloor = params.minFloor ?? 6144;
  const reserve = Math.min(0.4, Math.max(0.1, params.ramReserveFraction ?? 0.17));
  const gb = 1024 ** 3;

  // Reserve ~15-20% (at least ~4GB on >=16GB machines) ONCE for OS/apps, leaving ~20GB usable on a 24GB laptop.
  const reservedBytes = Math.max(Math.min(4 * gb, params.totalRamBytes * 0.25), params.totalRamBytes * reserve);
  const usableBudget = Math.max(0, params.totalRamBytes - reservedBytes);
  const estimatedWeights =
    params.modelSizeBytes && params.modelSizeBytes > 0
      ? params.modelSizeBytes
      : (params.paramsBillion ?? 8) * 0.65 * gb;
  const weightAndActivationBytes = estimatedWeights * 1.12;

  // Blend total usable budget with live free RAM so running desktop apps are accounted for.
  // Do not count unmeasured cache reuse or SSD capacity as available RAM.
  const freeWithReserve = Math.max(0, params.availableRamBytes - reservedBytes * 0.4);
  const effectivePreloadCap = params.alreadyLoaded
    ? usableBudget
    : Math.min(usableBudget, Math.max(usableBudget * 0.72, freeWithReserve + weightAndActivationBytes * 0.25));
  const headroomFromTotal = Math.max(0, effectivePreloadCap - (params.alreadyLoaded ? 0 : weightAndActivationBytes));
  const baseKvBytes = params.alreadyLoaded
    ? Math.max(freeWithReserve, Math.max(0, usableBudget - weightAndActivationBytes))
    : headroomFromTotal;
  const kvBudgetBytes = baseKvBytes;

  const b = params.paramsBillion ?? (params.modelSizeBytes ? params.modelSizeBytes / (0.65 * gb) : 8);
  const arch = (params.architecture ?? '').toLowerCase();
  // Hybrid / sliding-window architectures (e.g., Gated DeltaNet / Qwen3.5/3.6/3.8 / Gemma sliding) use less KV per token.
  const archFactor = /qwen3[_.]?[568]|qwen3next|deltanet|gemma|mamba|jamba|hybrid|lfm2/.test(arch) ? 0.65 : 1.0;
  // Conservative bytes-per-token KV estimate across typical GQA models (~80 KB/tok at 8B, ~145 KB/tok at 27B hybrid).
  const estimatedKvBytesPerToken = Math.round(Math.max(48_000, b * 8_500 * archFactor));

  const maxTokensByRam = Math.floor(kvBudgetBytes / estimatedKvBytesPerToken);
  // Larger models (>20B) incur higher decode latency per token, so bias default main stretch around 16K-24K unless KV headroom is huge.
  const efficiencyCap = b >= 24 && !params.pagedKv ? Math.min(maxCap, 24576) : maxCap;
  const hardCeiling = Math.min(maxCap, params.modelMaxContext ?? maxCap, efficiencyCap);

  // Target 16K-32K for main agent whenever RAM headroom fits >= 16K; drop toward minFloor only when constrained.
  const effectiveFloor = maxTokensByRam >= 16384 ? Math.min(hardCeiling, 16384) : minFloor;
  const rawRecommended = Math.min(hardCeiling, Math.max(effectiveFloor, maxTokensByRam));
  const recommendedContext = Math.min(hardCeiling, Math.max(minFloor, snapContextBlock(rawRecommended, 512)));

  // Concurrent pool scales continuously alongside the main agent when headroom allows.
  const totalConcurrentBudget = Math.max(
    recommendedContext,
    Math.min(65536, snapContextBlock(Math.max(recommendedContext, Math.min(maxTokensByRam, maxCap * 2)), 512)),
  );

  const usableGb = (usableBudget / gb).toFixed(0);
  const kvGb = (kvBudgetBytes / gb).toFixed(1);
  const reason = `${usableGb}GB usable budget (${Math.round(reservedBytes / gb)}GB OS reserved), ~${kvGb}GB KV headroom${params.pagedKv ? ' [paged]' : ''}, ~${b.toFixed(0)}B model -> ${recommendedContext} main / ${totalConcurrentBudget} pool`;

  return {
    recommendedContext,
    totalConcurrentBudget,
    estimatedKvBytesPerToken,
    ramBudgetBytes: Math.round(kvBudgetBytes),
    reason,
  };
}

/** Read the running instance's allocation, not the downloaded model's maximum. */
export function findLoadedModel(
  catalog: { models?: LmStudioCatalogEntry[] },
  requested: string,
): LoadedModel | undefined {
  const instances = (catalog.models ?? []).flatMap((entry) =>
    (entry.loaded_instances ?? []).map((instance) => ({ ...instance, key: entry.key })),
  );
  const matches =
    requested === 'default' || requested === 'local-model'
      ? instances
      : instances.filter((instance) => instance.id === requested || instance.key === requested);
  if (matches.length !== 1) return;
  const match = matches[0]!;
  const contextLength = match.config?.context_length;
  if (typeof contextLength === 'number' && Number.isSafeInteger(contextLength) && contextLength > 0) {
    return { contextLength, model: match.id };
  }
}

export function findCatalogModelMetadata(
  catalog: { models?: LmStudioCatalogEntry[] },
  requested: string,
): LmStudioModelMetadata | undefined {
  const models = catalog.models ?? [];
  const loaded = findLoadedModel(catalog, requested);
  let entry: LmStudioCatalogEntry | undefined;
  if (requested === 'default' || requested === 'local-model') {
    if (loaded) {
      entry = models.find((m) => (m.loaded_instances ?? []).some((i) => i.id === loaded.model));
    } else if (models.length === 1) {
      entry = models[0];
    }
  } else {
    entry = models.find(
      (m) => m.key === requested || (m.loaded_instances ?? []).some((i) => i.id === requested),
    );
  }
  if (!entry) return loaded ? { key: loaded.model, loaded } : undefined;
  const paramsBillion =
    parseModelBillionParams(entry.params_string ?? '') ??
    parseModelBillionParams(entry.key) ??
    parseModelBillionParams(entry.display_name ?? '');
  return {
    key: entry.key,
    displayName: entry.display_name,
    architecture: entry.architecture ?? undefined,
    paramsString: entry.params_string,
    paramsBillion,
    sizeBytes: entry.size_bytes,
    maxContextLength: entry.max_context_length,
    quantBits: entry.quantization?.bits_per_weight,
    loaded,
  };
}

function isLocalOpenAiEndpoint(provider: ProviderProfile): URL | undefined {
  if (provider.kind !== 'local') return undefined;
  try {
    const base = new URL(provider.baseUrl);
    const knownRuntimePort = ['1234', '8000', '8080', '11434'].includes(base.port);
    const knownGroup = provider.groupId === 'local:lmstudio' || provider.groupId === 'local:omlx';
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
      (!knownGroup && !knownRuntimePort && process.env.BATON_PROBE_LOCAL_MODELS !== '1') ||
      !/^\/v1\/?$/.test(base.pathname)
    ) {
      return undefined;
    }
    return base;
  } catch {
    return undefined;
  }
}

function isLmStudioRuntime(base: URL, provider: ProviderProfile): boolean {
  return provider.groupId === 'local:lmstudio' || base.port === '1234';
}

function lmHeaders(provider: ProviderProfile): Headers {
  const headers = new Headers(provider.headers);
  if (!headers.has('Authorization') && provider.apiKey) {
    headers.set('Authorization', `Bearer ${provider.apiKey}`);
  }
  return headers;
}

async function inspectLocalDiskModel(requestedModel: string): Promise<Partial<LmStudioModelMetadata> | undefined> {
  const roots = [
    process.env.OMLX_MODEL_DIR,
    process.env.BATON_LOCAL_MODEL_DIR,
    path.join(os.homedir(), '.lmstudio', 'models'),
    path.join(os.homedir(), '.omlx', 'models'),
  ].filter((d): d is string => Boolean(d && existsSync(d)));
  if (roots.length === 0 || !requestedModel || requestedModel === 'default' || requestedModel === 'local-model') {
    return undefined;
  }
  const needle = requestedModel.toLowerCase().replace(/^google\//, '').replace(/[^a-z0-9]+/g, '');
  const candidateDirs: string[] = [];

  for (const root of roots) {
    const level1 = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const d1 of level1) {
      if (!d1.isDirectory()) continue;
      const p1 = path.join(root, d1.name);
      if (existsSync(path.join(p1, 'config.json'))) {
        candidateDirs.push(p1);
        continue;
      }
      const level2 = await readdir(p1, { withFileTypes: true }).catch(() => []);
      for (const d2 of level2) {
        if (d2.isDirectory()) candidateDirs.push(path.join(p1, d2.name));
      }
    }
  }

  const matchedDir = candidateDirs.find((dir) => {
    const slug = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '');
    const orgLeaf = `${path.basename(path.dirname(dir))}/${path.basename(dir)}`.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return slug === needle || orgLeaf === needle || slug.includes(needle) || needle.includes(slug);
  });
  if (!matchedDir) return undefined;

  let sizeBytes = 0;
  const entries = await readdir(matchedDir, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    if (!ent.isFile() || !/\.(?:safetensors|bin|gguf|npz)$/i.test(ent.name)) continue;
    const st = await stat(path.join(matchedDir, ent.name)).catch(() => null);
    if (st) sizeBytes += st.size;
  }

  let architecture: string | undefined;
  let maxContextLength: number | undefined;
  try {
    const cfg = JSON.parse(await readFile(path.join(matchedDir, 'config.json'), 'utf8')) as {
      architectures?: string[];
      model_type?: string;
      max_position_embeddings?: number;
      text_config?: { max_position_embeddings?: number; model_type?: string };
    };
    architecture = cfg.architectures?.[0] ?? cfg.model_type ?? cfg.text_config?.model_type;
    maxContextLength = cfg.max_position_embeddings ?? cfg.text_config?.max_position_embeddings;
  } catch {
    // config.json absent or unreadable
  }

  return {
    ...(sizeBytes > 0 ? { sizeBytes } : {}),
    ...(architecture ? { architecture } : {}),
    ...(typeof maxContextLength === 'number' && maxContextLength > 0 ? { maxContextLength } : {}),
    paramsBillion: parseModelBillionParams(path.basename(matchedDir)) ?? parseModelBillionParams(requestedModel),
  };
}

async function localCatalog(provider: ProviderProfile, timeoutMs = 1500): Promise<Array<{id: string; max_model_len?: number}>> {
  const base = isLocalOpenAiEndpoint(provider);
  if (!base) return [];
  try {
    const response = await fetch(new URL('models', base.href.endsWith('/') ? base.href : `${base.href}/`), {
      headers: lmHeaders(provider),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data.data) ? data.data.filter((m: {id?: unknown}) => typeof m?.id === 'string' && m.id) : [];
  } catch {
    return [];
  }
}

export async function listOpenAiLocalModels(provider: ProviderProfile, timeoutMs = 1500): Promise<string[]> {
  return (await localCatalog(provider, timeoutMs)).map(m => m.id);
}

async function listOmlxModelDirs(): Promise<string[]> {
  const explicitDir = process.env.BATON_OMLX_MODEL_DIR;
  let dirs = [explicitDir || path.join(os.homedir(), '.omlx/models')];
  if (!explicitDir) {
    try {
      const settings = JSON.parse(await readFile(path.join(os.homedir(), '.omlx/settings.json'), 'utf8'));
      const configured = settings?.model?.model_dirs;
      if (Array.isArray(configured) && configured.length) dirs = configured.filter((d: unknown): d is string => typeof d === 'string');
    } catch { /* default dir */ }
  }
  const ids = new Set<string>();
  for (const dir of dirs) {
    let names: string[] = [];
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      try { if ((await stat(path.join(dir, name, 'config.json'))).isFile()) ids.add(name); } catch { /* not a model */ }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export async function listOmlxProfiles(): Promise<ProviderProfile[]> {
  const baseUrl = process.env.BATON_OMLX_URL || 'http://127.0.0.1:8000/v1';
  // Startup and picker discovery are filesystem-only. Contact oMLX only when
  // a model is explicitly warmed or a turn actually needs it.
  const ids = await listOmlxModelDirs();
  return ids.map((id) => ({
    id: `omlx-${id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}`,
    name: `oMLX: ${id}`,
    kind: 'local' as const,
    baseUrl,
    apiKey: '',
    model: id,
    groupId: 'local:omlx',
  }));
}

export async function getLoadedModel(provider: ProviderProfile): Promise<LoadedModel | undefined> {
  const base = isLocalOpenAiEndpoint(provider);
  if (!base || !isLmStudioRuntime(base, provider)) return undefined;
  try {
    const response = await fetch(new URL('/api/v1/models', base), {
      headers: lmHeaders(provider),
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
    });
    if (response.ok) return findLoadedModel(await response.json(), provider.model);
  } catch {
    /* An unavailable metadata API leaves the configured limit as a fallback. */
  }
}

export async function inspectLmStudioModel(
  provider: ProviderProfile,
  options?: { maxCap?: number; ramReserveFraction?: number },
): Promise<{ metadata?: LmStudioModelMetadata; recommendation?: ContextRecommendation; memory: SystemMemoryInfo }> {
  const memory = await getSystemMemoryInfo();
  const base = isLocalOpenAiEndpoint(provider);
  const lmStudio = base ? isLmStudioRuntime(base, provider) : false;
  let metadata: LmStudioModelMetadata | undefined;

  if (base && lmStudio) {
    try {
      const response = await fetch(new URL('/api/v1/models', base), {
        headers: lmHeaders(provider),
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        const catalog = (await response.json()) as { models?: LmStudioCatalogEntry[] };
        metadata = findCatalogModelMetadata(catalog, provider.model);
      }
    } catch {
      // Fall back to /v1/models and disk metadata below.
    }
  }

  if (base && !metadata) {
    const catalog = await localCatalog(provider);
    const ids = catalog.map(m => m.id);
    const needle = provider.model.toLowerCase();
    const matchedId =
      provider.model === 'default' || provider.model === 'local-model'
        ? (ids.length === 1 ? ids[0] : undefined)
        : ids.find((id) => id.toLowerCase() === needle) ??
          ids.find((id) => id.toLowerCase().includes(needle) || needle.includes(id.toLowerCase()));
    if (matchedId) {
      metadata = {
        key: matchedId,
        maxContextLength: catalog.find(m => m.id === matchedId)?.max_model_len,
        paramsBillion: parseModelBillionParams(matchedId) ?? parseModelBillionParams(provider.model),
      };
    }
  }

  if (!metadata?.sizeBytes || !metadata?.architecture) {
    const disk = await inspectLocalDiskModel(metadata?.key ?? provider.model);
    if (disk) {
      metadata = {
        key: metadata?.key ?? provider.model,
        ...disk,
        ...metadata,
        sizeBytes: metadata?.sizeBytes ?? disk.sizeBytes,
        architecture: metadata?.architecture ?? disk.architecture,
        maxContextLength: metadata?.maxContextLength ?? disk.maxContextLength,
        paramsBillion: metadata?.paramsBillion ?? disk.paramsBillion,
      };
    }
  }

  const paramsBillion = metadata?.paramsBillion ?? parseModelBillionParams(provider.model);
  const recommendation =
    metadata || paramsBillion
      ? estimateLocalContextLimit({
          totalRamBytes: memory.totalBytes,
          availableRamBytes: memory.availableBytes,
          modelSizeBytes: metadata?.sizeBytes,
          paramsBillion,
          architecture: metadata?.architecture ?? provider.model,
          modelMaxContext: metadata?.maxContextLength,
          alreadyLoaded: Boolean(metadata?.loaded),
          pagedKv: Boolean(base && !lmStudio),
          maxCap: options?.maxCap,
          ramReserveFraction: options?.ramReserveFraction,
        })
      : undefined;

  return { metadata, recommendation, memory };
}

/**
 * Ensures the target local model is available/loaded:
 * - On LM Studio (:1234), calls /api/v1/models/load cleanly and reports any guardrail error.
 * - On oMLX / OpenAI-compatible MLX servers, verifies the model ID in /v1/models (oMLX loads on demand).
 */
export async function ensureLmStudioLoadedWithResult(
  provider: ProviderProfile,
  contextLength: number,
): Promise<LoadAttemptResult> {
  const base = isLocalOpenAiEndpoint(provider);
  if (!base || provider.model === 'default' || provider.model === 'local-model') return {};
  if (!isLmStudioRuntime(base, provider)) {
    const ids = await listOpenAiLocalModels(provider);
    const needle = provider.model.toLowerCase();
    const matched = ids.find((id) => id.toLowerCase() === needle) ??
      ids.find((id) => id.toLowerCase().includes(needle) || needle.includes(id.toLowerCase()));
    if (!matched) {
      return { error: `Model "${provider.model}" not listed by ${base.origin}/v1/models (${ids.length} found)` };
    }
    return { loaded: { model: matched, contextLength } };
  }

  const existing = await getLoadedModel(provider);
  if (existing) return { loaded: existing };

  try {
    const headers = lmHeaders(provider);
    headers.set('Content-Type', 'application/json');
    const res = await fetch(new URL('/api/v1/models/load', base), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: provider.model,
        context_length: contextLength,
        flash_attention: true,
        echo_load_config: true,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      return { error: errBody?.error?.message || `LM Studio returned HTTP ${res.status}` };
    }
    const data = (await res.json()) as { instance_id?: string; load_config?: { context_length?: number } };
    return {
      loaded: {
        model: data.instance_id || provider.model,
        contextLength: data.load_config?.context_length ?? contextLength,
      },
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export async function ensureLmStudioLoaded(
  provider: ProviderProfile,
  contextLength: number,
): Promise<LoadedModel | undefined> {
  return (await ensureLmStudioLoadedWithResult(provider, contextLength)).loaded;
}
