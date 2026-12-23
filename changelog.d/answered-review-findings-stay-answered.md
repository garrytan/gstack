### Fixed
- Shipping no longer stops because a reviewer disliked how the pull request's title or description is worded. A secret or private detail in that text still stops it.
- A review finding you already fixed isn't counted as a new open one when a later review confirms the fix.
- A finished review stays valid after merging `main` when only a rebuilt generated file changed.
