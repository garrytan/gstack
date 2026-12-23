<!-- important -->
### Removed
- **Code reviews no longer stop after two rounds.** gstack used to refuse the third review of a branch, or stop because one round found more than it closed. Now the next review starts after every fix. A branch an older gstack stopped only for that reason can go on. The old settings for the limit (`review_cap_mode`, `GSTACK_REVIEW_CAP_MODE`, `GSTACK_REVIEW_CONVERGENCE_ROLLBACK`, `GSTACK_REVIEW_CONVERGENCE_PILOT`, `GSTACK_CONVERGENCE_DISABLED`) are ignored. The special read-only final review went with it.

### Changed
- **Spending and time limits you set are checked before every review**, not only from the third one on. If gstack can't read what a review has cost, it no longer stops: it says once per review that the spending limit can't be enforced and carries on.
- **One ship run won't review the same code twice.** Change something first, or start a new run.
