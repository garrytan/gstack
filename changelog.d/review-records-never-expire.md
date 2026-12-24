### Changed
- **A finished review no longer expires after 7 days.** The review dashboard, `/gstack-ship` and `/land-and-deploy` used to ignore a review record once it was a week old, even when nothing had changed since. Now a record goes stale only when the reviewed code or plan changes. The latest record still wins, and a code review with no saved fingerprint still counts as unverified.
