`/ci-audit` now comes with every install, finds more of what makes GitHub Actions slow, and tells you with numbers whether a change helped.

- **New places to look.** It points at test databases that wait for the disk although they are thrown away after the job, container images pull requests build from scratch, installs that stay slow although a cache exists, pushes to the main branch nobody waits for any more, comment and label jobs that start a runner for nothing, and caches only pull requests save. These are leads: they never fail a run, and `run` puts your own run times next to them.
- **Did it get faster?** `gstack-ci-audit compare --before <runs> --after <runs>` answers faster, no benefit or can't tell, from 5 runs on each side. Fewer tests, new skips or retries, longer timeouts and other runners never count as faster.
- **A guide for slow steps.** [docs/ci-techniques.md](docs/ci-techniques.md) says how to recognize, check and shorten slow database, test, compile and cache steps, and when to leave them alone. It builds on the CI playbooks of StarSling and on posts by Pontus Abrahamsson and Vincent Koc.
- **Fixes only when you ask.** Then it makes one change per pull request, puts the comparison in it, and leaves the merge to you.

An upgrade adds `/ci-audit` and changes nothing else you chose. It adds no workflow and no check to your repositories. If you turned it off, it stays off. To turn it off now, run `~/.claude/skills/gstack/bin/gstack-config set disabled_skills ci-audit` (with the names already listed there, if any).
