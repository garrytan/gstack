`/gstack-ship` and `/land-and-deploy` now follow the same page from the merge on, so a change is released and checked the same way whichever one you type. You still use them as before: `/gstack-ship` starts with your work and stops at the open pull request unless you ask it to ship, and `/land-and-deploy` starts with the open pull request.

- **Before the merge,** it reads the linked issue again and looks for new ones that mean the release has to wait.
- **Before it says the change works,** it finds out what else uses the thing you changed and checks it there too. What it can't check, it names.
- **When no CI ran,** `/land-and-deploy` runs your project's tests on that commit itself, and asks you only if it can't.
- **New command `gstack-merge-pr`:** it merges a GitHub pull request at the commit you read, or merges nothing and says what's missing.
