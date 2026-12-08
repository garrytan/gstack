---
important: security
---
Upgraded `dompurify` from 3.4.17 to 3.5.1 in `lib/diagram-render` (fixing GHSA-hrxw-jjj6-2g2j and GHSA-qm7q-q8h9-jg8q), made `lib/diagram-render/scripts/build.ts` path-deterministic across isolated staging directories by defining `__dirname` and `__filename` as empty strings, and rebuilt `lib/diagram-render/dist/diagram-render.html` and `BUILD_INFO.json`.
