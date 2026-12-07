---
bump: patch
---
Add `review_built` ship-policy support and `gstack-built-verify` to verify deterministic committed build artifacts against isolated rebuilds from base-declared inputs, allowing verified outputs to leave the review diff under `review_exclude_paths` while keeping all inputs, manifests, secrets checks, and gate guards in review.
