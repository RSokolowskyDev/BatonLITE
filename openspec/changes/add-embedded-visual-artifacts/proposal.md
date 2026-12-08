# Change: Add Embedded Visual Artifacts

## Why
BatonLITE's model-facing tool surface is text-only (read/write/edit/bash plus the TypeScript executor), so assistants cannot produce or show embedded visual output inside a chat turn. Users who want charts, diagrams, SVG markup previews, or other rendered artifacts must leave the harness to view them, and there is no sanctioned way to render untrusted model-generated HTML/SVG safely alongside the conversation.

## What Changes
- Extend the model-facing tool surface to six explicit tools: four existing Pi tools (`read`, `write`, `edit`, `bash`), the existing TypeScript executor (`exec_ts`), and the dedicated `render_artifact` tool.
- The render tool interface carries arbitrary HTML/SVG markup for rendering, not JSON-only layouts.
- Support interactive embedded artifacts: scroll, expand, minimize, and close per artifact, plus artifact restore from prior turns.
- Add a safe interaction bridge from rendered artifacts back to chat (bounded, host-mediated messages; no direct DOM access by the artifact).
- Sandbox untrusted render code by default: deny filesystem, network, credentials, and host access; use CSP to constrain resource loading and scripts, and explicitly validate cross-frame messages at the host.
- Artifacts must render without a TypeScript executor present (static markup path).
- References to previously generated artifacts must be resolvable and renderable.
- Clarify JS-contingent secure isolation: do not assume iframe alone is safe; external links require explicit approval.

## Impact
- Affected specs: `visual-artifacts`
