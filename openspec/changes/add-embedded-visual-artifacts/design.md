# Design: Embedded Visual Artifacts (`add-embedded-visual-artifacts`)

## Tool Surface (six model-facing tools)
1. `read` — read a workspace file by line range (existing Pi tool).
2. `write` — create or overwrite a workspace file (existing Pi tool).
3. `edit` — replace an exact unique substring in a workspace file (existing Pi tool).
4. `bash` — execute a shell command in the workspace (existing Pi tool).
5. `exec_ts` — execute TypeScript in the sandbox with the typed `baton` SDK (existing TypeScript executor).
6. `render_artifact` — accepts `{markup, title?}` (raw HTML/SVG up to 256 KiB) or `{artifactId}` to redisplay a saved artifact from the same session. The prior model-facing surface was the four Pi tools plus `exec_ts`.

## Rendered Artifact Model
- An artifact is a unit of rendered output (HTML/SVG) produced by the render tool, addressable by an artifact id, and embeddable in the transcript beside the turn that created it.
- Artifacts are interactive: scroll within the artifact, expand to fill, minimize to a header, close/remove from view, and restore a previously closed artifact from a prior turn.
- Artifacts support references to previously generated artifacts so later turns can re-render or build on earlier output without re-issuing markup.

## Safe Interaction Bridge
- Rendered artifacts cannot access the host DOM or page directly.
- Communication from an artifact back to chat goes through a host-mediated, bounded message bridge (e.g., a small structured payload), gated by the host and displayed as a chat-visible interaction result.
- External links from artifacts require explicit user approval before navigation; links are not followed automatically.

## Sandbox & Isolation
- Untrusted render code runs under a default-deny sandbox: filesystem, network, credentials, and host access are denied unless explicitly allowed by policy/approval.
- The renderer parses input on the server, rebuilds a static allowlisted HTML/SVG document, and serves it under a default-deny CSP. The frame has an opaque origin; only a nonce-authorized harness bridge runs. CSP constrains resources and script execution, not `postMessage` itself. The host checks the live frame source, opaque origin, message type, length, and rate.
- JS-contingent secure isolation is clarified explicitly: an iframe alone is not assumed safe; isolation relies on the sandbox + CSP + bridge boundaries, not frame boundaries alone.
- The static path supports HTML/SVG, inline CSS, and inline raster images; author JavaScript, event handlers, remote resources, forms, and embedded frames are not supported. An HTML `button` with `data-baton-message` sends up to 512 characters of feedback to its chat card after a trusted user interaction. Feedback is not submitted as a prompt. Links are inert until the user confirms their full destination via the host.
- Artifacts are stored by session and ID. Successful tool results log references for live and replay rendering; workers can return an ID for the main agent to present after review.

## Impact
- Affected specs: `visual-artifacts`
