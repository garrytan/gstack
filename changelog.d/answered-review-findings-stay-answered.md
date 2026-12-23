### Fixed
- **A clumsy pull request title or description no longer stops you shipping.** Reviewers are told to report wording as a note. A secret or anything private in that text still stops it.
- **A review finding you fixed isn't counted as a new open one when a later review confirms the fix.**
- **A finished review stays valid after you merge `main`** when the only other change is a generated file that the pre-push check rebuilt. A line in it that joins your change to `main`'s still needs a reviewer.
