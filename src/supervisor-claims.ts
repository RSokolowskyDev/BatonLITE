/** Extract only forms we can turn into a proposition without a model call.
 * A positive acceptance claim lets contrary evidence flag a gap. */
export function supervisorClaims(text: string): string[] {
  const plain = text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, '$1');
  const claims: string[] = [];
  for (const match of plain.matchAll(/\bcould\s+([^?\n.!]{1,300})\?/gi)) {
    const risk = /^(a|an|the)\s+([\w -]+?)\s+(get lost or run twice|be lost or applied twice)\s+if\s+(.+)$/i.exec(match[1]!.trim());
    if (!risk) continue;
    const [, article, subject, , condition] = risk;
    const actor = `${article![0]!.toUpperCase()}${article!.slice(1)} ${subject}`;
    claims.push(`${actor} is not lost if ${condition}.`, `${actor} is not applied twice if ${condition}.`);
  }
  return [...new Set(claims)].filter(c => c.length <= 350).slice(0, 2);
}

export function milestoneClaim(text: string): string | undefined {
  const cleaned = text.trim();
  // Do not pass questions or clipped request fragments to a three-way NLI judge.
  if (!cleaned || cleaned.length >= 120 && !/[.!]$/.test(cleaned) || cleaned.length > 350 || /\?/.test(cleaned)) return;
  const verify = /^verify (?:that )?(.+)$/i.exec(cleaned);
  if (verify) {
    const target = verify[1]!.replace(/[.!]$/, '');
    if (/\b(?:is|are|was|were|has|have|can|does|do)\b/i.test(target)) return `${target[0]!.toUpperCase()}${target.slice(1)}.`;
    return `Verification of ${target} succeeded.`;
  }
  // A short, existing declarative milestone can be used directly.
  if (/\b(?:is|are|was|were|has|have|passed|failed)\b/i.test(cleaned) && !/^(?:review|check|inspect|write|prepare|explain|do not|don.t|please)\b/i.test(cleaned)) return cleaned;
}
