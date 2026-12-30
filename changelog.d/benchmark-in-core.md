`/benchmark` now comes with every install, so `/benchmark --hunt` works right away: type it in your project and gstack finds slow code and leaves each proven speedup as a patch. You no longer need `--add-include benchmark`. In Codex it's `$gstack-benchmark --hunt`.

An upgrade adds `/benchmark` and changes nothing else you chose. If you turned it off, it stays off, and a `benchmark` skill of your own stays yours. To turn it off: `~/.claude/skills/gstack/bin/gstack-config set disabled_skills benchmark`, then run setup again.
