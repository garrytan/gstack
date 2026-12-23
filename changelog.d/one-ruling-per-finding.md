### Fixed
- One `gstack-approvals rule` now settles a finding everywhere. Before, ruling on a finding by the line it was first reported on left the same finding open under its new line number, and ruling by a reviewer's own id did nothing without saying so.
- `gstack-approvals rule` takes `--finding` more than once, and says which findings are still open.
- A refusal for a hold or a stop now names every open finding, so the owner is asked once.
