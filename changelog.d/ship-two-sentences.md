`/gstack-ship` is shorter and asks fewer questions, with the same steps. If you say "ship it" or "release it", that's your yes: it merges and releases without asking again. Typed on its own it still stops once the pull request is open.

- On the base branch it starts a new branch instead of stopping.
- In a project without CI, its own test run on the commit counts, so it no longer gets stuck before the merge.
- A patch or micro version needs no extra answer. It still takes a minor or major version only when you name it.
