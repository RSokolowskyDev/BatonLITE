# Change: Local evidence checker (FactCG-DeBERTa-v3-Large)

## Why
MiniLM is a general NLI head, not a grounded fact-checker. Across the EnergyPlus runs it returned `continue` or no objection every time, including on an answer whose central claims cited code that does not exist. When the main model runs locally, it uses most of the 24 GB unified memory, so the checker must stay near the MiniLM footprint.

FactCG-DeBERTa-v3-Large (0.4B, MIT) is trained for grounded claim checking. On the LLM-AggreFact leaderboard it averages 75.6, close to GPT-4o (75.9); MiniLM is not trained for the task and is not listed.

## What changes
- Replace MiniLM with FactCG-DeBERTa-v3-Large as the local evidence checker when the main model is local (oMLX, LM Studio).
- Score each citation-bearing claim in a final answer against the tool output that supports it, after the deterministic citation check confirms the cited file and symbol exist and were read.
- Keep the same roles as today: flag unsupported or contradicted claims; never grant completion on its own.
- Run in the existing supervisor Python worker (ONNX or PyTorch CPU), roughly 1 GB resident.

## Impact
- Affected: `scripts/supervisor-mini.py` (model swap), `src/supervisor-shadow.ts` (judge contract: supported / unsupported with a probability instead of three NLI labels), new claim splitting in `src/goal-completion.ts`.
- Not applied yet. Depends on the evidence-checker contract defined in `add-cloud-evidence-checker`, which is being tested first with Bespoke-MiniCheck-7B.
