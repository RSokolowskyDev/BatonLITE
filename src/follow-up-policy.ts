/**
 * Conservative follow-up message classification policy.
 *
 * LIMITS (read before relying on this): this is a small set of lexical
 * heuristics. It does NOT understand natural language and cannot reliably
 * detect every way a person might change a goal. It is therefore biased toward
 * safety:
 *
 *  - `continuation` is returned ONLY for short messages that are clearly
 *    routine ("continue", "looks good, keep going", "thanks").
 *  - `minor_correction` is returned only for explicit, narrow corrections
 *    (a file name, path, port, typo, or identifier) with no goal-shift signal.
 *  - `material_change` is returned when replacement/abandon language is used
 *    about the work itself ("build a mobile app rather than the website").
 *  - `ambiguous` is returned when hedging appears alongside goal language.
 *  - Everything else is `unclassified`. The lexical classifier is a fastpath
 *    only: `unclassified` is NOT authority and is never treated as ambiguity.
 *    All nonroutine follow-ups (anything that is not a routine continuation) go to the
 *    dedicated goal reviewer model, which decides continuation, minor
 *    correction, material change, or genuine ambiguity.
 */
export type FollowUpKind = 'continuation' | 'minor_correction' | 'material_change' | 'ambiguous' | 'unclassified';

export interface FollowUpClassification {
  kind: FollowUpKind;
  /** Proposed canonical goal text for material changes (never truncated). */
  newGoal?: string;
  targetWorkerId?: string;
  /** Short human-readable reason recorded in history. */
  reason: string;
}

const ROUTINE = /^(?:ok(?:ay)?|yes|yep|sure|thanks?(?: you)?|thank you|great|good|nice|perfect|looks good|lgtm|sounds good|go ahead|proceed|continue|carry on|keep going|go on|next|next step|please continue|do it|ship it|that works|done\??|any updates?\??|status\??|how(?:'s| is) it going\??)(?:[\s,.!]+(?:please|thanks?|thank you|keep going|continue|go ahead|proceed|carry on))*[\s.!]*$/i;
const HEDGE = /\b(maybe|perhaps|not sure|unsure|i wonder|or should we|should we (?:instead|switch|change|drop|do)|either\b.*\bor\b|hold on|wait|keep both|might be better|what if we|thinking about)\b/i;
const GOAL_WORD = /\b(goal|objective|task|project|plan|scope|direction|instead|rather|switch|pivot|change|cancel|abandon|replace|drop|build|make|app|website|site|product|feature)\b/i;
const EXPLICIT_GOAL = /^(?:actually,?\s*)?(?:new goal\s*:|(?:change|switch|update) (?:the )?goal to)\s*(.+)$/is;
const REPLACEMENT = /\b(rather than|instead of|instead|no longer|forget (?:about )?(?:that|the|it|previous)|scrap|abandon|drop the|cancel (?:that|the|everything)|pivot|switch (?:to|over)|not the .+ any ?more|stop (?:building|working on))\b/i;
const WORK_NOUN = /\b(app|application|website|site|web ?app|mobile|ios|android|cli|tool|service|server|api|backend|frontend|product|project|feature|game|library|bot|dashboard|system|platform|goal|task|plan)\b/i;
const WORK_VERB = /\b(build|create|make|implement|develop|write|design|focus on|work on|do)\b/i;
const NARROW_TARGET = /(?:[\w-]+\.[a-z0-9]{1,6}\b|\/[\w./-]+|\bport \d+|\b\d{2,5}\b|\bfile ?name\b|\bfile\b|\bpath\b|\bfolder\b|\bdirectory\b|\btypo\b|\bspelling\b|\bvariable\b|\bfunction name\b|\bidentifier\b|\bcolou?r\b|`[^`]+`)/i;
const CORRECTION_LEAD = /^(?:correction\s*:|minor (?:fix|update|note|change)\s*:|fyi\s*:|small fix\s*:|typo\s*:|oops,?|sorry,?|actually,? (?:the|it'?s|use|call)|i meant|should be|the file is actually|rename)/i;

export function classifyFollowUp(message: string): FollowUpClassification {
  const text = message.trim();
  const targetWorkerId = /\b(?:worker|subagent)\s+([a-f0-9-]{8,36})\b/i.exec(text)?.[1];
  if (!text) return { kind: 'continuation', targetWorkerId, reason: 'empty message' };

  const explicit = EXPLICIT_GOAL.exec(text);
  if (explicit) return { kind: 'material_change', newGoal: explicit[1]!.trim(), targetWorkerId, reason: 'explicit goal revision' };

  if (HEDGE.test(text) && GOAL_WORD.test(text)) return { kind: 'ambiguous', targetWorkerId, reason: 'hedged language about the work' };

  if (text.length <= 80 && ROUTINE.test(text)) return { kind: 'continuation', targetWorkerId, reason: 'routine acknowledgement' };

  const replaces = REPLACEMENT.test(text);
  const aboutWork = WORK_NOUN.test(text) || WORK_VERB.test(text);
  const narrow = NARROW_TARGET.test(text);

  if (replaces && aboutWork && !(narrow && !WORK_NOUN.test(text.replace(NARROW_TARGET, ' ')))) {
    // Replacement language aimed at the work itself, not just a file/port/name.
    return { kind: 'material_change', newGoal: text, targetWorkerId, reason: 'replacement language about the work' };
  }
  if ((CORRECTION_LEAD.test(text) || replaces) && narrow && text.length <= 400) {
    return { kind: 'minor_correction', targetWorkerId, reason: 'narrow correction of a name, path, port, or typo' };
  }
  if (replaces) return { kind: 'ambiguous', targetWorkerId, reason: 'replacement language with unclear scope' };
  return { kind: 'unclassified', targetWorkerId, reason: 'not confidently routine, correction, or goal change' };
}
