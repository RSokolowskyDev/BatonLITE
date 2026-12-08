import { createHash } from 'node:crypto';
export interface UsageWindow { kind: string; label: string; usedPercent: number; resetsAt?: number }
export interface AccountUsage { status: 'ok' | 'unavailable' | 'stale'; windows: UsageWindow[]; plan?: string; observedAt?: number; message?: string }
export function parseAccountUsage(provider: string, data: any): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const add = (kind: string, label: string, used: unknown, reset: unknown) => {
    if (typeof used !== 'number' || !Number.isFinite(used)) return;
    const resetsAt = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' ? Date.parse(reset) : NaN;
    windows.push({ kind, label, usedPercent: Math.max(0, Math.min(100, used)), ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) });
  };
  if (provider === 'openai-codex') {
    for (const w of [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]) {
      if (!w) continue;
      const weekly = w.limit_window_seconds >= 604800;
      add(weekly ? 'weekly' : 'session', weekly ? 'Weekly allowance' : 'Session allowance', w.used_percent, w.reset_at);
    }
  } else if (provider === 'anthropic') {
    add('session', '5-hour allowance', data.five_hour?.utilization, data.five_hour?.resets_at);
    add('weekly', 'Weekly allowance', data.seven_day?.utilization, data.seven_day?.resets_at);
  }
  return windows;
}
export class AccountUsageReader {
  private cache = new Map<string, AccountUsage>();
  private pending = new Map<string, Promise<AccountUsage>>();
  private request: typeof fetch;
  constructor(request: typeof fetch = fetch) { this.request = request; }
  async read(key: string, provider: string, credential: any): Promise<AccountUsage> {
    key = createHash('sha256').update(JSON.stringify([key, provider, credential?.accountId, credential?.access])).digest('hex');
    const cached = this.cache.get(key);
    if (cached?.observedAt && Date.now() - cached.observedAt < 60000) return cached;
    if (this.pending.has(key)) return this.pending.get(key)!;
    const task = this.load(key, provider, credential, cached).finally(() => this.pending.delete(key));
    this.pending.set(key, task); return task;
  }
  private async load(key: string, provider: string, credential: any, cached?: AccountUsage): Promise<AccountUsage> {
    const access = credential?.access;
    if (!access || !['openai-codex', 'anthropic'].includes(provider)) return { status: 'unavailable', windows: [], message: 'This provider does not expose supported subscription quota telemetry.' };
    try {
      const headers: Record<string,string> = { authorization: `Bearer ${access}`, accept: 'application/json' };
      if (provider === 'openai-codex' && credential.accountId) headers['chatgpt-account-id'] = credential.accountId;
      if (provider === 'anthropic') headers['anthropic-beta'] = 'oauth-2025-04-20';
      const res = await this.request(provider === 'openai-codex' ? 'https://chatgpt.com/backend-api/wham/usage' : 'https://api.anthropic.com/api/oauth/usage', { headers, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw Error();
      const data = await res.json() as any;
      const windows = parseAccountUsage(provider, data);
      if (!windows.length) throw Error();
      const result: AccountUsage = { status: 'ok', windows, plan: typeof data.plan_type === 'string' ? data.plan_type : undefined, observedAt: Date.now() };
      this.cache.set(key, result); return result;
    } catch {
      return cached ? { ...cached, status: 'stale', message: 'Refresh failed; showing last successful reading.' } : { status: 'unavailable', windows: [], message: 'Could not retrieve provider quota. Try again or reconnect the account.' };
    }
  }
}
