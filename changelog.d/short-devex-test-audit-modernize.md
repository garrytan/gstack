**`/plan-devex-review`, `/devex-review`, `/test-audit` and `/modernize` are one page each and do their job directly**, without scorecards or fixed interviews. In our trials on small projects each did as well as the long page before it.

- **`/plan-devex-review`** walks through a plan as its first user would, lets each step go wrong, and changes the plan itself. It no longer asks for a persona or gives scores. 5 KB instead of 167.
- **`/devex-review`** follows the docs from an empty folder with the version people can install, makes every promise in them happen, and reports only what it saw. 4 KB instead of 67.
- **`/test-audit`** breaks the code before it judges a test, and lists code that only tests still use. 4 KB instead of 26.
- **`/modernize`** takes an old pull request apart, checks for each part whether today's code still needs it, and brings it up to date, does it another way or says why to close it. 5 KB instead of 23.

The error capture behind the old developer-experience reviews (`gstack-error-capture`) is gone with them; nothing else used it.
