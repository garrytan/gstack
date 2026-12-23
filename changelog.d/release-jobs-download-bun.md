### Changed
- **gstack's release jobs now download Bun fresh each time.** Before, they could reuse a copy that an earlier test run had saved, and nothing checked that the copy was unchanged. We know of no case where one was changed. Nothing changes in an installed gstack.
