> **How external PRs work here:** Responsiveness is open; the code supply chain is closed.
>
> - **Issues, minimal repros, and production bug reports are the highest-leverage contributions** — we triage and fix real bugs quickly.
> - **External PRs — including documentation and typo PRs — are welcomed as high-signal bug reports, repros, reference implementations, and design proposals, not direct merges.** External branches are read as untrusted text reference only and do not run our internal evaluation suites, long-running stability tests, or security invariants; accepted changes are rebuilt independently on `origin/main` inside our verified internal pipeline, credited to you by handle in the PR and release notes, and your reference PR is closed cleanly with a link to the verified fix. Any direct-merge exception requires explicit review and approval from an authorized human maintainer.
>
> Details: [CONTRIBUTING.md](https://github.com/garrytan/gstack/blob/main/CONTRIBUTING.md#how-contributions-work).

<!--
gstack is AI-coded and proud of it. The bar is EVIDENCE OF REAL USE, not lines
of code. A PR with no proof behind it gets closed, no matter how clean it looks.
Fill every section below. See CONTRIBUTING.md → "How contributions work" and "Sending a report or a PR".
-->

## Why (in your own words)

<!-- One paragraph: what breaks for a user today, and what this change does about
it. Not a restatement of the diff. -->

## Live evidence

<!-- REQUIRED. Paste the command(s) you ran and their real output — before and
after. For a bug: the reproduction, failing then fixed. For a skill change: the
actual transcript / `claude -p` output. For anything visual: before/after
screenshots. "bun test passes" alone is not enough — show the behavior you
changed. -->

```
# what you ran + what it produced
```

## Scope

<!-- If several callers need the same rule, put it in one function and name them.
For a bug fix, show the same test failing before, for the reported reason, and
passing after. A test checks what comes out, never that a word is in the source.
Share slow setup between cases, and reset what they change. -->

- **Changed:**
- **Verified live by:**
- **Did NOT test:**

## Liveness proof (required for external contributors)

<!-- Repository owner @garrytan is explicitly exempt. Agents must verify the
authenticated GitHub login with `gh api user --jq .login`; Git author metadata
alone is not sufficient.

All other contributors: attach a screenshot of your own machine with the text `GSTACK PR` typed LIVE
into a real surface — terminal prompt, a shell command, your browser
address/search bar, an editor buffer. It must be TYPED INTO A LIVE UI, not drawn,
overlaid, or edited onto the image. A painted-on `GSTACK PR` is an automatic
close. This confirms a human opened this PR. -->

## Checklist

- [ ] Liveness screenshot attached (`GSTACK PR` typed live into a real surface) or PR author is @garrytan (owner exemption)
- [ ] This is not a generated-file-only diff (I edited the source/template and regenerated)
- [ ] No ETHOS.md edits, and no changes to voice / founder perspective / YC references
- [ ] New public command / external service / host adapter has an accepted issue linked (or N/A)
- [ ] Linked issue or reproduction: #
