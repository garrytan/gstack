The check before a command now answers faster, also on a busy machine. In its default setting on macOS and Linux it no longer starts Bun, so most commands wait about half as long for it, and it gives the same answers as before.

- **What still starts Bun:** every check turned on (`destructive_guard` set to `on`, or `/careful` and `/guard`), questions from your own `careful-patterns.txt`, very long commands, and Windows.
