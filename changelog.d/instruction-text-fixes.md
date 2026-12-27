### Fixed
- **`/plan-tune` no longer loses a preference you just gave it.** It rewrote your profile file itself, so an answer could disappear when another gstack command saved at the same moment. It now saves through `gstack-developer-profile --set-declared`, which waits its turn, checks each value and changes nothing when one is wrong or the profile can't be read. If you stop partway, the answers you gave are kept. Contributed by @garrytan-agents (#5915), like the rest of this entry.
- On GPT models, questions come in one format. The model-specific instructions described a second one that contradicted the first.
- `/ci-audit` says which checks its offline audit runs and names the seven it doesn't. Before, it claimed more than it checked.
- `/skillify` gives the real limit for a skill name, 64 characters.
- An engineering plan review with open findings can't be saved as clean. `gstack-review-log` refuses, says which counts are open and saves nothing.

### Changed
- Eight skills find the branch your change will merge into with one command, `gstack-base-branch`, not a page of steps. It works for GitHub, GitLab and company-hosted versions of both, and falls back to git when neither tool answers.
- `/land-and-deploy` remembers a confirmed deploy setup with `gstack-deploy-fingerprint`. The calculation was written out in two places, and a change to one would have made it ask again for no reason. Setups you already confirmed still count.
- `/review` refreshes the base branch with the command its Gemini version already used, so every host does it the same way.
- `make-pdf`, `retro`, `eval-plan`, `design-shotgun`, `document-release`, `canary`, `spec` and the OpenClaw CEO review are shorter. The removed lines repeated rules stated earlier in the same skill, listed flags that `make-pdf` prints itself, or described features that don't exist yet.
