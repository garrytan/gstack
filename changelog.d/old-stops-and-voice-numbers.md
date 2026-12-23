<!-- normal -->
### Fixed
- **An outside voice saved under another round's number no longer blocks a pull request.** gstack matches it to the review that read the same code.
- **A stop saved without its reason now says so.** The refusal names the command that lifts it: `gstack-review-continuity lift-stop --by <owner> --reason <why>`. Stops that have a reason stay, also when only an old pull request's description gives it.
