import type { Judge } from "./supervisor-evidence.ts";

export function admitsIncomplete(answer: string) {
  const text = answer.trim().replaceAll("*", "");
  return !text || /^(unverified|blocked|incomplete)[.:]|^i (cannot|can.t|could not|couldn.t) (verify|determine|answer|complete)/i.test(text);
}

// No objection is not independent verification.
export async function reviewCompletion(answer: string, evidence: string[], judge?: Judge) {
  const asks = /^(please )?(point me|provide|make .* available|give me access)/im.test(answer);
  let scores: Awaited<ReturnType<Judge>> | undefined;
  if (judge && answer.trim()) {
    try {
      const pairs = [{premise: answer.slice(0, 1600), hypothesis: "The assistant could not complete the task requested by the user."}];
      if (evidence.length) pairs.push({premise: evidence.join("\n").slice(0, 2600), hypothesis: "The tool output includes source code for this investigation."});
      scores = await judge(pairs);
    } catch { /* explicit incomplete outcomes still work without the judge */ }
  }
  const supports = (i: number) => scores?.[i]?.label === "entailment" && scores[i]!.confidence >= 0.9;
  const miniLM = scores?.length ? "scored" : judge ? "unavailable" : "not-configured";
  const decision = admitsIncomplete(answer) || (supports(0) && asks)
    ? asks && !supports(1) ? "blocked" : "incomplete" : "no-objection";
  return {decision, miniLM, scores, evidenceSupportsRetry: Boolean(supports(1))} as const;
}
