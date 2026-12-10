- **Repos whose workflow files have parentheses in their names can now ship.** A workflow named like `deploy_app(staging).yml` used to make gstack refuse the whole policy, which blocked every ship from that repo. These places now accept such names:
  - pregate.json `local` and `selection` lanes, such as `deploy_app(staging).yml/build`
  - ship-policy `train.gate_workflow`, `train.free_workflow`, `workflows` and `required_jobs`
  - release-gate `gate_workflow`
  - `run_profiles` workflow names and profile names (a profile named after such a lane, as `clear --run` requires)
  - `gstack-ship-queue ready --dispatch-ci`
  - the workflow path that `ci-tree-reuse` records from GitHub

  Job ids stay as strict as before. Every place above except `ci-tree-reuse` refuses a workflow name that starts with `-`, because `gh` would read that name as a flag. `ci-tree-reuse` only records the path GitHub supplies and never prints it in a command. Copy-paste hints (`gh workflow run`, `gstack-pregate clear --remote`, the `CI_DISPATCH` and `SCREEN_DISPATCH` lines and the ci-carry rerun hint) now quote any workflow name or branch the shell would misread, so the printed command runs as shown.
