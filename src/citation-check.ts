import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Deterministic citation check: every file path and code identifier an answer
 * cites must exist in the workspace and must have appeared in this run's tool
 * output. Catches answers written from memory rather than from what was read.
 */
export type Citation = { kind: 'file' | 'symbol'; text: string; exists: boolean; observed: boolean };

const FILE_RE = /(?:^|[\s`(\[])((?:[\w.-]+\/)*[\w.-]+\.(?:cc|cpp|cxx|c|hh|hpp|h|ts|tsx|js|mjs|py|rs|go|java|rb|idf|json|yaml|yml|toml|md))(?::\d+(?:[-\u2013]\d+)?)?(?=[\s`),.:;\]]|$)/g;
// Code-looking identifiers in backticks: CamelCase, snake_case, or qualified names.
const SYMBOL_RE = /`([A-Za-z_]\w*(?:(?:::|\.|->)[A-Za-z_]\w*)*)(?:\([^`]*\))?`/g;

function isCodeIdentifier(id: string): boolean {
  const last = id.split(/::|\.|->/).at(-1)!;
  if (last.length < 6) return false;
  return /[a-z][A-Z]|_[a-zA-Z]|^[A-Z][a-z]+[A-Z]/.test(last);
}

export function extractCitations(answer: string): { files: string[]; symbols: string[] } {
  const files = new Set<string>(), symbols = new Set<string>();
  // A named target of an explicit absence statement is not a citation. Mask
  // just that occurrence: a positive citation of the same name still counts.
  const citationText = answer.replace(/(\b(?:there (?:is|was) no|(?:did not|could not) find)\s+(?:(?:file|function|method|symbol)\s+(?:named\s+)?|(?:a|an)\s+(?:file|function|method|symbol)\s+(?:named\s+)?)?)(`[^`\n]+`)/gi,
    (_match, prefix: string, mention: string) => prefix + ' '.repeat(mention.length));
  for (const m of citationText.matchAll(FILE_RE)) files.add(m[1]!);
  for (const m of citationText.matchAll(SYMBOL_RE)) {
    const id = m[1]!;
    if (/\.(?:cc|cpp|h|hh|ts|js|py|idf)$/.test(id)) continue;
    if (isCodeIdentifier(id)) symbols.add(id.split(/::|\.|->/).at(-1)!);
  }
  // Bare identifiers outside backticks: CamelCase with an inner capital, or snake_case. File names are excluded.
  const prose = citationText.replace(/`[^`]*`/g, ' ').replace(FILE_RE, ' ');
  for (const m of prose.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_]\w*)*)\b/g)) {
    const id = m[1]!.split('::').at(-1)!;
    if (/^[A-Z][a-z]+[A-Z]\w*$|^[a-z]+[A-Z]\w*$|^[a-z]+_[a-z0-9_]+$|^[A-Z][a-z]*[A-Z][A-Z]\w*$/.test(id) && isCodeIdentifier(id)) symbols.add(id);
  }
  return { files: [...files], symbols: [...symbols] };
}

async function* walk(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth > 8) return;
  for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(p, depth + 1); else yield p;
  }
}

/** Index of workspace files by basename, built once per check. */
export async function indexWorkspace(workspace: string, limit = 60000) {
  const byName = new Map<string, string[]>();
  let n = 0;
  for await (const f of walk(workspace)) {
    const base = path.basename(f);
    const list = byName.get(base) ?? [];
    list.push(path.relative(workspace, f));
    byName.set(base, list);
    if (++n >= limit) break;
  }
  return byName;
}

function escapeRe(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export async function checkCitations(answer: string, workspace: string, observedText: string): Promise<{ citations: Citation[]; unsupported: Citation[] }> {
  const { files, symbols } = extractCitations(answer);
  const index = await indexWorkspace(workspace);
  const citations: Citation[] = [];
  const sourceFiles: string[] = [];
  for (const f of files) {
    const matches = (index.get(path.basename(f)) ?? []).filter(rel => rel === f || rel.endsWith('/' + f) || !f.includes('/'));
    const exists = matches.length > 0 || await stat(path.resolve(workspace, f)).then(() => true, () => false);
    if (exists) sourceFiles.push(...matches.slice(0, 3));
    citations.push({ kind: 'file', text: f, exists, observed: observedText.includes(path.basename(f)) });
  }
  // A symbol exists if it is in a cited file that exists or in what tools returned.
  const corpus = (await Promise.all(sourceFiles.slice(0, 12).map(rel => readFile(path.join(workspace, rel), 'utf8').catch(() => '')))).join('\n');
  for (const s of symbols) {
    const word = new RegExp(`\\b${escapeRe(s)}\\b`);
    const observed = word.test(observedText);
    citations.push({ kind: 'symbol', text: s, exists: observed || word.test(corpus), observed });
  }
  return { citations, unsupported: citations.filter(c => !c.exists || !c.observed) };
}
