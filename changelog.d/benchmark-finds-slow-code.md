---
bump: minor
---
`/benchmark --hunt [path]` finds slow code in your project and proves each speedup: it times the original and the change in turns, checks that both give the same results, and ranks what holds up by time saved. Ideas that fail a check or can't be told apart from noise are listed separately, not as wins.
