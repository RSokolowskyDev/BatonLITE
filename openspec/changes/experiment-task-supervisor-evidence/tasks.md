## 1. Quick offline experiment
- [ ] Label recorded checkpoints from the planning run and at least one unrelated task; include healthy detours, stale/conflicting evidence, irrelevant passes, and true drift. Split by task.
- [ ] Compare rules only, field-weighted retrieval with structured evidence, and retrieval plus stock MiniLM NLI. Keep claims and inputs fixed across variants.
- [ ] Measure retrieval recall on both lanes, missed drift, false alarms, abstention, and false-ready verdicts. Report the underlying examples and counts.

## 2. Shadow-mode follow-up
- [ ] If offline results warrant it, log advisory outcomes without steering. Measure end-to-end cold/warm latency and added peak unified memory with oQ3e loaded.
- [ ] Decide whether MiniLM improves on structured evidence enough to justify the cost. Leave custom heads and progress-based stopping for a follow-up.

## Offline spike status
The replay runner and evidence matrix are implemented on `experiment/task-supervisor-evidence`. The starter corpus has nine cases: two checkpoints derived from the planning run, one from an unrelated proposal-validation run, and six synthetic edge cases. Treat this as a smoke test, not held-out validation. No live steering is wired up.

Run without a model: `node scripts/test-supervisor-evidence.ts`.

For MiniLM, install `onnxruntime`, `tokenizers` and `numpy` in a Python virtual environment. Download `config.json`, `tokenizer.json`, and `onnx/model_qint8_arm64.onnx` from `cross-encoder/nli-MiniLM2-L6-H768` into a local model directory, preserving the `onnx/` subdirectory. Run `BATON_NLI_PYTHON=/path/to/venv/bin/python node scripts/test-supervisor-evidence.ts --model /path/to/model`. The runner emits JSON with the evidence matrix, metrics and per-checkpoint latency. Pass a checkpoint JSON file as the last argument to try a separate corpus.

First smoke run: rules 4/9 correct recommendations (four false-ready); BM25F plus facts 8/9 (no false-ready); adding stock MiniLM 8/9 (no false-ready after excluding known unrelated checks). MiniLM interpreted the planning evidence more strongly than warranted and missed its drift label, though it recovered an unstructured validation result. This is not sufficient evidence to enable live shadow mode or claim that MiniLM improves the harness. Added memory with oQ3e resident was not measured.

### Repeat runs and additional tasks
Ran each corpus three times in a fresh scorer process with unchanged settings. Recommendations and error counts were identical across repetitions; repetitions measure stability, not additional independent samples. Unique checkpoints: 9 starter + 7 new checkpoints adapted from three other task logs (PDF handoff, assignment draft, published-policy review), using manually summarized evidence in `tests/fixtures/supervisor-heldout.json`. These are exploratory cases, not a production accuracy estimate.

| Variant | Starter correct / premature deliver | New tasks correct / premature deliver |
|---|---:|---:|
| Rules | 4/9 / 4 | 2/7 / 5 |
| BM25F + structured facts | 8/9 / 0 | 3/7 / 0 |
| BM25F + facts + stock MiniLM | 8/9 / 0 | 5/7 / 1 |

The new set intentionally includes unstructured evidence. MiniLM found genuine evidence the facts-only path could not interpret, but also recommended delivery for a draft explicitly not published. It treated an untested chat download as failed instead of unknown. Keep live routing unchanged. For the next experiment, compare a conservative policy that lets NLI suggest investigation but requires direct verification before recommending delivery.

On these repeat runs, first scored checkpoint took about 139 ms (includes worker startup), subsequent scored checkpoints about 10 ms. This is offline wall time without a resident oQ3e measurement or memory sampling. Raw reports are in `.baton-data/supervisor-repeats/`.

### Conservative MiniLM comparison
Added a fourth offline arm, `nli-conservative`. MiniLM contradictions can recommend investigation, but only an applicable structured pass can establish completion. Both corpora were replayed three times each with identical verdicts. Conservative: 7/9 starter and 4/7 additional, zero premature deliveries. Unrestricted MiniLM: 8/9 and 5/7, one premature delivery. Facts only: 8/9 and 3/7, zero premature deliveries. The conservative arm turns the unpublished-policy false-ready into abstention, not the correct investigation verdict, and still overreacts to the untested PDF link. No live integration or tuning on these fixtures.

### Alternative NLI checkpoints (ARM64 INT8)
Replayed both corpora three times per model with the same threshold and evidence pipeline. Verdicts were stable; there are still only 16 distinct checkpoints. Measured `/usr/bin/time -l` maximum RSS on the offline runner, not incremental unified memory alongside oQ3e.

| Model | ONNX file | Max RSS, approx. | Correct (stock / conservative) | Premature deliver (stock / conservative) |
|---|---:|---:|---:|---:|
| MiniLM2-L6-H768 | 83 MB | 223 MB | 13/16 / 11/16 | 1 / 0 |
| DeBERTa-v3-small | 173 MB | 750 MB | 12/16 / 10/16 | 1 / 0 |
| DeBERTa-v3-base | 244 MB | 1.02 GB | 13/16 / 11/16 | 0 / 0 |

DeBERTa-base correctly flagged the unpublished-policy case but overcalled the assignment-date case. Both DeBERTas overcalled the untested PDF link. Typical warm stock checkpoint timings were roughly 10 ms (MiniLM), 17 ms (small), and 30 ms (base), with one base outlier around 79 ms. Reports: `.baton-data/supervisor-alternatives/reports/`. Keep base as an offline comparison; no tested replacement is both empirically better and demonstrated to fit the live memory target.

### Specialized verifier comparison
Each model ran three times on both offline corpora (18 replays, 16 distinct checkpoints). Results were stable across repeats. Binary HHEM/Core ML adapters score both the claim and its negation; weak or conflicting support yields neutral. No threshold tuning and no oQ3e co-residency test.

| Model / runtime | Stock-policy correct / premature deliver | Conservative-policy correct / premature deliver | Max RSS | Warm scored checkpoint |
|---|---:|---:|---:|---:|
| HHEM 2.1 Open / ONNX CPU | 12/16 / 0 | 12/16 / 0 | 722 MB | 64 ms |
| MiniCheck RoBERTa Large / Core ML CPU + Neural Engine allowed | 13/16 / 0 | 12/16 / 0 | 2.15 GB | 1.4.18 s |
| DeBERTa FEVER/ANLI / PyTorch FP32 CPU | 14/16 / 1 | 13/16 / 0 | 1.59 GB | 45 ms |

RSS is reported by `/usr/bin/time -l`, not incremental unified memory with the main model loaded. Core ML compute settings do not prove actual Neural Engine placement. HHEM is the only new candidate below 1 GB offline, but missed the failed PDF link and abstained on verified published policy. Keep all verdicts offline. Raw reports: `.baton-data/supervisor-special/reports/`. Reproduce with `node scripts/test-supervisor-evidence.ts --verifier hhem|coreml|fever --model DIR CHECKPOINTS.json` (choose one verifier and use the corresponding local model directory and Python dependencies via `BATON_NLI_PYTHON`).

### Five-domain stress test
Added five synthetic prompt/checkpoint pairs (bookkeeping, astronomy, museum archives, logistics and catering). Conservative MiniLM was 2/5 with one premature delivery before the fix, and 4/5 with zero premature deliveries after it. Exact applicable pass/fail records now bypass BM25F quotas for the evidence matrix, so skipped checks cannot bury a known failure, and opaque labels cannot hide a known pass. MiniLM still abstains on the unstructured 09:17 arrival against a 09:00 deadline; the expected recommendation is investigate. Treat the post-fix cases as regression coverage, not an independent accuracy estimate. Live behavior is unchanged.

### Deadline comparison: paired cases
Added an offline deterministic check for a narrow same-day, same-clock log format. The observation must name the same arrival subject and deadline as the claim; code compares valid 24-hour times without calling MiniLM for those pairs. Equal times fail arequirement andUnsupported formats are not decided by the parser.

On eight paired cases (`tests/fixtures/supervisor-deadline-pairs.json`), conservative MiniLM went from 4/8 (abstained on every case) to 8/8. It now resolves early, late, and both equality cases; invalid times, mixed zones, overnight, and planned-only arrivals still abstain on these examples. The five-domain set is 5/5; the original two sets remained 7/9 and 4/7, with no premature delivery. These are targeted regressions, not a general-purpose date/time benchmark. Live behavior is unchanged.

### Main-branch shadow collection
- [x] Add opt-in background collection with bounded tool evidence, local MiniLM, and a per-session sidecar comparing facts-only and conservative advice.
- [x] Verify with a mocked live turn that a checkpoint is logged without injecting advice or adding a main-model call. Verify facts fallback when the local scorer fails.
- [ ] Collect and label fresh real-run sidecars across multiple tasks. Measure added peak memory with oQ3e resident before enabling by default.

Environment: `BATON_SUPERVISOR_SHADOW=1`, `BATON_SUPERVISOR_MODEL=.baton-data/supervisor-model`, `BATON_NLI_PYTHON=.baton-data/supervisor-venv/bin/python`. Live collection currently treats tool output as evidence, not as an authoritative acceptance-check result. Completion remains conservative; a trusted mapping between requirements and verification events is future work.

### Active harness rollout

The offline replay remains non-steering. The production main loop defaults to active supervision for both cloud and local models. It may add a short investigation note to the next request, without changing permissions, forcing completion, or changing the step cap. Shadow and off modes remain available. The session sidecar retains both verdicts for evaluation.
