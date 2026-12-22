### Fixed
- The release check for `/review`'s shared-code advice now expects what `/review` does since optional advice became note-only: it reports the duplicated helper with its fingerprint, saves it as `noted`, asks no question and leaves the duplicate alone. The check still demanded the retired question, so it would have failed every release gate. No change to `/review` itself.
