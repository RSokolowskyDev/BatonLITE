import { runtimeFor } from './local-runtimes.ts';
import type { ProviderProfile } from './types.ts';

export function adaptiveLocalProfile(provider: ProviderProfile, enabled: boolean) {
  return enabled && provider.kind === 'local' && /oq3e/i.test(provider.model) &&
    (runtimeFor(provider.baseUrl)?.name === 'oMLX' || /omlx/i.test(provider.id));
}

/** Logical planning window, never a model-load parameter or a memory claim. */
export function workingWindow(projected: number, hardLimit: number, available: number) {
  return Math.min(hardLimit, available, Math.max(12288, projected));
}

export class AssignmentGates {
  private lastGate = 0;
  private lastAssignment = '';
  inspect(projected: number, assignment: string, remaining: number, recoverable: number) {
    const gate = projected >= 28672 ? 28672 : projected >= 24576 ? 24576 : 0;
    const handoff = this.lastAssignment !== '' && this.lastAssignment !== assignment;
    const crossed = gate > this.lastGate || (gate > 0 && handoff);
    this.lastAssignment = assignment;
    this.lastGate = gate;
    return { gate, crossed, rebuild: crossed && (remaining > 1 || handoff) && recoverable >= 2048 };
  }
}

/** A reviewer can suggest a check, never change state or authorize actions. */
export function evidenceAdvice(raw: string, revision: number, refs: string[]): string | undefined {
  try {
    const r = JSON.parse(raw);
    if (r?.revision !== revision || r.verdict !== 'drift' || !refs.includes(r.ref)) return;
    if (![r.mismatch, r.next].every(v => typeof v === 'string' && v.trim() && v.length <= 300)) return;
    return `Unverified advisory (${r.ref}): ${r.mismatch}. Suggested check: ${r.next}`;
  } catch { return; }
}
