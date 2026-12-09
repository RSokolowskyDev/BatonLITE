# BatonLITE

Run `npm start` with Node.js 24 or later, then open <http://127.0.0.1:4173>. On macOS, open the `BatonLITE.app` at the top level of this checkout (`npm run app`). A checkout under `Testing/` is a benchmark fixture, not a second app to launch.

In the sidebar, **Evidence review** lets you choose **Clef Flash** (default), **Clef**, or **Citations only (no Clef)**. Your choice is saved and applies to the next message, without changing the chat model or interrupting a running turn. Clef uses a configured Cloudflare Workers AI provider with an API key and sends selected claims and source excerpts to Cloudflare; without that connection, review falls back to local citations. The setting applies to evidence review in workspace chats when the supervisor is active and evidence checking is enabled.

## Chat and providers

- Start typing to begin a session. **Enter** sends, **Shift+Enter** adds a line. The folder above the composer sets the workspace for a new session. Choose **Chats** to chat without attaching a folder; tools use a per-session scratch folder.
- Use **Provider settings** to add or edit an OpenAI-compatible chat completions endpoint. Enter its API base URL (such as `http://127.0.0.1:1234/v1` for LM Studio), model ID, and API key if needed. Set a context limit if the model needs a different one from the shared default.
- Open the picker beside Send, choose a provider on the left, then pick one of its models on the right. The search field can also find models across all providers. The next message in that session uses the selected provider; a running turn is not interrupted. Your conversation, workspace, and tools stay with the session. Local and cloud providers use the same permissions, tool bridge, token estimator, and agent loop.
- Open **Session details** at the top right to see context usage, the progress ledger, and recovery activity. Tool scripts and results are collapsed in the transcript.

For NVIDIA's hosted API (`https://integrate.api.nvidia.com/v1`), use **Test connection** to check the selected model with your NVIDIA key. BatonLITE sends a short streaming chat request; the public model list alone does not confirm chat support or access for your key. This test counts toward NVIDIA's request limits. OpenRouter `:free` models are separate profiles with separate limits.

Provider profiles live in `config.json` under `BATON_HOME`. By default BatonLITE uses an existing project-local `.baton-data` migration, otherwise `~/.baton`. Existing default, recovery, and advisor configuration still applies. A cloud provider, including one configured for recovery or advice, can receive conversation and workspace context.

Run `npm test` for the test suite.

### Gemini subscription

Connect a Gemini subscription through **Account connections**:

1. Open **Account connections** from the model picker or Provider settings.
2. Select **Gemini via Google Antigravity** and choose **Sign in with Google**.
3. Complete the Google sign-in flow in the sign-in tab. BatonLITE loads the Google Antigravity adapter locally and uses your subscription for model access.

Signed-in Google accounts appear as account-specific models in the model picker. Quotas and billing are managed through your Google subscription.

### Embedded visual artifacts

`render_artifact` embeds HTML or SVG next to the creating turn. Pass `markup` and an optional `title`, or pass `artifactId` to redisplay an artifact from the same session. Each card can scroll, expand, minimize, close, and restore.

The renderer is separate from `exec_ts`. It supports static HTML/SVG and inline CSS, strips author JavaScript, and blocks external resources. Use `<button data-baton-message="Selected point">Select</button>` to report a chat-visible interaction without submitting a new prompt. Links only open after the host asks for confirmation.

To include the browser verification in `npm test`, set `BATON_CHROME` to a compatible Chrome or Chromium executable.

### Local oMLX oQ3e context policy

With dynamic context enabled, the main agent starts planning at 12,288 tokens and requests more room for larger calls, subject to its effective engine and scheduler limits. Grants apply to inference calls: a tool or delegated assignment does not hold the parent's slot. At 24,576 and 28,672 projected tokens the harness checks the assignment and reclaimable history, rather than forcing a reset. The raw history remains in the session. `budget_grant` and `budget_gate` events explain these decisions; a grant is not a measurement of RAM use.

Set `adaptiveLocalBudget: false` in config to compare the fixed policy, or enable `advisoryEvidenceReview: true` to try a bounded, tool-free evidence check before elective compaction. Both options also have defaults controlled by `BATON_ADAPTIVE_LOCAL=0` and `BATON_EVIDENCE_REVIEW=1`, respectively. Cloud providers do not use these local paths.

### Local chat switching and temporary SSD cache

Opening BatonLITE or restoring a chat only lists oMLX models from disk; neither starts oMLX nor loads a model. Selecting a specific oMLX model in the picker starts and loads it on demand. Sending a message with a remembered oMLX selection also starts it if needed.

When BatonLITE starts its own oMLX instance (`BATON_PRIVATE_OMLX=1`, the default for the app launcher and `npm start`), it uses a private temporary SSD prefix cache capped at 2 GB. It also inherits per-model SSD/expert offload tuning and any explicit context limit from `~/.omlx/model_settings.json` when it starts, without copying the global memory guard or cache settings. Chats using the same model submit their own context to that shared model; reuse is opportunistic and never replaces the saved transcript or checkpoints. Before loading a different model on the private runtime, BatonLITE verifies that the previous model is unloaded. It does not unload models while another BatonLITE turn is running.

After the last BatonLITE tab closes, BatonLITE waits five seconds to allow for a reload, then cancels any remaining turns, stops its private oMLX process, and removes the temporary cache. Closing one of several open tabs does not stop the server. Reopen `BatonLITE.app` (or run `npm start` again) to come back. For terminal launches, `BATON_IDLE_GRACE_MS` changes the reload window and `BATON_EXIT_WHEN_IDLE=0` keeps the server running without a tab.

An independently started oMLX server is shared: BatonLITE does not stop it, evict its models, or clear its cache. Leave `brew services` oMLX stopped if you want BatonLITE to manage its lifetime. Private mode starts only when port 8000 is free; it uses `~/.omlx/models`, or `BATON_OMLX_MODEL_DIR` if set.

### Task supervisor

The main agent harness runs BM25F, structured facts, and local MiniLM at selected tool checkpoints for cloud and local providers. It can add a short investigation note to the next request without changing permissions or forcing completion. Main turns and subagents have no fixed step cap. Active mode replaces the older optional progress-review model call. Generic tool exits are not acceptance checks.

MiniLM is discovered under the Baton home directory in supervisor-model, with its Python environment under supervisor-venv. BATON_SUPERVISOR_MODEL and BATON_NLI_PYTHON override those paths. If MiniLM is absent, busy, or unavailable, the harness falls back to facts.

Each session retains facts-only and assisted verdicts in supervisor-shadow.jsonl. Set BATON_SUPERVISOR_MODE=shadow to log without supervisor guidance, or BATON_SUPERVISOR_MODE=off to disable this supervisor.

BatonLITE-managed private oMLX uses a fixed memory budget based on installed RAM (21 GiB on a 24 GiB Mac) instead of shrinking with current app usage. oMLX still enforces its static and Metal limits, and loading a large model with other apps open can increase swap.
