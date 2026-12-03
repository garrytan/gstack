---
important: security
---
**Browse now marks `tab-each` and plain `memory` output as untrusted page content, so page titles and URLs from open tabs can't pose as instructions.** Both commands print the title or URL of every open tab, and any page you visit controls those strings. Before this change they reached the agent as ordinary command output, so a page could slip in text that looked like instructions. `tab-each` now wraps its JSON result in the same untrusted-content markers as `tabs`, `cookies` and `storage`, and `memory` does the same in its text mode. Fake end markers inside titles, URLs and inner command output are defused, the JSON between the markers still parses, and `memory --json` stays raw JSON for scripts. Scoped tokens are still refused for both commands.
