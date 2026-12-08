## ADDED Requirements

### Requirement: Six Model-Facing Tools Including a Dedicated Render Tool
The model-facing tool surface SHALL expose exactly six explicit tools: four Pi tools (`read`, `write`, `edit`, `bash`), the existing TypeScript executor (`exec_ts`), and one dedicated render tool. The render tool interface SHALL accept arbitrary HTML/SVG markup for rendering, not JSON-only layouts only.

#### Scenario: Assistant renders an embedded artifact
- **WHEN** the assistant calls the render tool with HTML/SVG markup
- **THEN** the harness renders the markup as an embedded artifact beside the turn;
- **AND** the artifact does not require JSON-only layout inputs.

### Requirement: Interactive Embedded Artifacts
Each embedded artifact SHALL support scroll, expand, minimize, close, and restore from prior turns.

#### Scenario: User interacts with an embedded artifact
- **WHEN** an embedded artifact is visible
- **THEN** the user can scroll within it, expand it, minimize it, or close it;
- **AND** a previously closed artifact can be restored from a prior turn.

### Requirement: Safe Interaction Bridge to Chat
Artifacts SHALL communicate back to chat only through a host-mediated, bounded message bridge; artifacts SHALL not access the host DOM directly. External links from artifacts SHALL require explicit user approval before navigation.

#### Scenario: Artifact sends a message back to chat
- **WHEN** an artifact triggers an interaction
- **THEN** a bounded message is delivered to chat through the host bridge;
- **AND** the artifact cannot read or write the host DOM directly.

#### Scenario: Artifact contains an external link
- **WHEN** a user activates an external link in an artifact
- **THEN** navigation requires explicit user approval before proceeding.

### Requirement: Sandboxed Untrusted Render Code
Untrusted render code SHALL run under a default-deny sandbox denying filesystem, network, credentials, and host access, with resource loads and script execution constrained by CSP and cross-frame messages validated by the host. The static path SHALL strip author JavaScript and allow only the trusted interaction bridge. Artifacts SHALL render without the TypeScript executor (static markup path). JS-contingent secure isolation SHALL NOT assume iframe alone is safe.

#### Scenario: Untrusted render code attempts privileged access
- **WHEN** render code attempts filesystem, network, credentials, or host access
- **THEN** the access is denied by default under the sandbox policy.

#### Scenario: Artifact renders without executor
- **WHEN** no TypeScript executor is present
- **THEN** static HTML/SVG markup still renders as an embedded artifact.

### Requirement: References to Generated Artifacts
The harness SHALL support references to previously generated artifacts so later turns can resolve and re-render them.

#### Scenario: Later turn references a generated artifact
- **WHEN** a later turn references an artifact produced in an earlier turn
- **THEN** the reference resolves and the artifact re-renders.
