---
important: security
---
**Browse now wraps `tabs`, `network`, `storage`, and `inspect` output in untrusted page content markers and runs content filters on them for scoped tokens.** Page titles, request URLs and headers, `localStorage` and `sessionStorage` values, and DOM or CSS inspection details are all controlled by the visited site, so returning them unwrapped let a page inject instructions as plain command output. All four commands now use the same untrusted-content boundary markers as `text`, `html`, and `snapshot`, and scoped tokens apply the URL blocklist filter to their output (returning HTTP 403 when `BROWSE_CONTENT_FILTER=block` matches a blocklisted domain). `js` and `eval` remain unwrapped so local HTML and PDF rendering continue to parse their raw output.
