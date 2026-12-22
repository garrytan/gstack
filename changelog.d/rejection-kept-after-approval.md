### Fixed
- `gstack-approvals add` now saves an owner's rejection even when it uses the same question and words as an earlier approval. It used to print `APPROVAL_RECORDED … (already present)` and save nothing, so the hold never blocked anything. Two answers that differ only in what they cover are now both saved too. Rows already on record keep their ids.
