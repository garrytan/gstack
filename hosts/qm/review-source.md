# Review text for the QM edition

Source of QM's `gstack-review` skill (`hosts/qm.ts`). gstack's own `/review` no longer has these sections.

## Security and authority boundaries (mandatory)
{{SHORT_REVIEW:boundaries}}
{{SECTION_INDEX:review}}

## Step 3: Review it
Read `git diff "$DIFF_BASE"`, untracked files (`git ls-files --others --exclude-standard`), and directly affected callers/guards:
{{SHORT_REVIEW:criteria}}
- **Loosened tests or checks:** a hunk the gate scan lists and this diff doesn't justify is a finding.
