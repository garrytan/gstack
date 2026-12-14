---
bump: patch
---

- **Batch release-gate note reads and hydrate notes on partial clones.** `releaseRecords()` now reads note blobs in bounded `git cat-file --batch --buffer` calls with strict byte-framing, identity, type, size, order, and EOF verification instead of spawning one `git cat-file blob` process per note; `fetchNotes()` fetches note blobs without a blob filter on partial clones (`filter: blob:none`) to avoid per-blob promisor round-trips; and `verifyReleaseStampCommit()` passes normalized `changelog_fragments.dir` into `classifyRelease()`.
