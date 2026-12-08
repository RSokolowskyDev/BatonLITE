import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SpillRef } from './types.ts';

export async function spillIfOversized(params: {
  sessionDir: string;
  stepId: string;
  text: string;
  maxInlineChars: number;
}): Promise<{ inlineText: string; spill?: SpillRef }> {
  const cap = Number.isFinite(params.maxInlineChars) && params.maxInlineChars > 0
    ? Math.floor(params.maxInlineChars) : 2400;
  if (params.text.length <= cap) {
    return { inlineText: params.text };
  }

  const spillDir = path.join(params.sessionDir, 'spill');
  await mkdir(spillDir, { recursive: true });
  const safeStep = params.stepId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const spillPath = path.join(spillDir, `${safeStep}.log`);
  await writeFile(spillPath, params.text, 'utf8');

  const lines = params.text.split('\n');
  const headBudget = Math.floor(cap * 0.45);
  const tailBudget = Math.floor(cap * 0.45);
  const head = params.text.slice(0, headBudget);
  const tail = tailBudget > 0 ? params.text.slice(-tailBudget) : '';
  const preview = `${head}\n... [spilled ${lines.length} lines / ${Buffer.byteLength(params.text)} bytes -> ${spillPath}] ...\n${tail}`;

  return {
    inlineText: preview,
    spill: {
      spillPath,
      bytes: Buffer.byteLength(params.text),
      lines: lines.length,
      preview,
    },
  };
}
