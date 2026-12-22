### Fixed
- **A review nobody can read no longer counts as clean.** A reviewer that said in plain sentences that something blocks, but left out its count line and listed nothing gstack could read, passed as a clean review. gstack now asks that reviewer once to send its reply again, and stops if the second one can't be read either.
