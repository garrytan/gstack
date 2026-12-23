**A release is now held only by a failure that is new, and a fix reruns only the tests it can affect.**

These changes are for repositories that use gstack's release gate (`release_gate` in `.gstack/ship-policy.json`).

### Changed
- When the paid gate goes red, it runs the failing cases on the current stable release. A case that fails there twice as well no longer holds the release. The release notes list it under Known problems. A provider outage, a test that never ran, or a comparison with an older stable release doesn't count as proof.
- If a failing test is removed instead of fixed, a full green gate can still release the bug it caught, as it could before. The release notes now name every test that was removed while it was failing.
- After a fix, the gate runs the cases that use a file the fix changed and the cases that hadn't passed. It reuses every other pass, and its record names the commit and run each one came from. Reused passes don't expire, so a full gate is still the only check for changes outside the repository, such as a new model version.
- A red gate keeps its own commit out of stable. It no longer stops every later release.
- A pull request that changes only files under a `test/` directory needs no changelog note, so fixing a broken test no longer means stamping a new version.
- A release dry run now warns instead of failing when the release would be refused. A crash still fails it, and a real release still refuses for the same reasons.

### Removed
- `gstack-release-gate bisect` and the search through old commits it ran after every red gate. `on_red` and `bisect_spend_cap_usd` are still accepted in the policy and do nothing.
