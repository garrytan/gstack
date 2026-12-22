### Added
- The owner can now lift a hold typed with `gstack-ship-receipt stop`. When a hold blocks, the refusal prints the `gstack-approvals add` command with that hold's id. An approval lifts only the hold it names; a later hold blocks again, and open findings, gstack's own stops and rejected approvals still block.
