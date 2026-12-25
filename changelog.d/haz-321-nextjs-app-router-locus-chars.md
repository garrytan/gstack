### Fixed

- **LOCUS regex patterns now accept Next.js App Router path characters** (`[id]`, `[...slug]`, `(group)`, `@slot`) in file paths, fixing verdict lines that correctly reference files in dynamic routes, route groups, and slots. Previously, paths like `app/users/[id]/page.tsx:10` were rejected as malformed.
