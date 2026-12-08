## ADDED Requirements

### Requirement: Read-only text tool patterns are not paths
The sandbox SHALL NOT treat pattern arguments of recognized read-only text tools as filesystem paths outside the workspace, and SHALL continue to require approval for writes and for real outside paths.

#### Scenario: awk pattern with a leading slash
- **WHEN** a command such as `awk '/^TEST_F/{print}' file` runs in a workspace-read session
- **THEN** no outside-workspace approval is requested.

#### Scenario: In-place edit still gated
- **WHEN** a command uses `sed -i` or an output redirection
- **THEN** approval is still required under workspace-read policy.
