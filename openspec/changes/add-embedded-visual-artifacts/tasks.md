## 1. Implementation
- [x] Verify existing model-facing tool interface (four Pi tools `read`/`write`/`edit`/`bash` plus TS executor `exec_ts`) and confirm no dedicated render tool exists yet.
- [x] Add dedicated render tool accepting arbitrary HTML/SVG markup (not JSON-only layouts).
- [x] Implement embedded artifact controls: scroll, expand, minimize, close, and restore from prior turns.
- [x] Implement safe interaction bridge from artifacts back to chat (host-mediated, bounded messages).
- [x] Implement default-deny sandbox for untrusted render code (filesystem, network, credentials, host) plus CSP-constrained communications.
- [x] Implement static markup render path so artifacts render without the TypeScript executor.
- [x] Implement references to generated artifacts and resolution across turns.
- [x] Document JS-contingent secure isolation (no iframe-alone assumption) and external-link approval requirement.

## 2. Verification

Verified by `tests/pi-tools.test.ts` and `tests/visual-artifacts.test.ts`, including the optional Chrome test enabled with `BATON_CHROME`.
- [x] Verify render tool accepts arbitrary HTML/SVG and renders embedded artifact.
- [x] Verify scroll/expand/minimize/close/restore behavior per artifact.
- [x] Verify artifact interaction bridge delivers a bounded message back to chat.
- [x] Verify untrusted render code is denied filesystem/network/credentials/host by default.
- [x] Verify artifact renders without TypeScript executor (static markup path).
- [x] Verify reference to a generated artifact resolves and re-renders in a later turn.
- [x] Verify external links in artifacts require explicit approval before navigation.
