---
important: blocker
---
**`/gstack-ship` reviews now run on Capy threads that use an OpenAI model.** The review step stopped before its first reviewer started with `Unknown tool: capy.write`, because Capy gives that file-writing tool only to some model families. It now writes its files through the shell, which every Capy model has, and keeps their contents byte-for-byte, including quotes, dollar signs, backticks and review briefs of several hundred kilobytes. Nothing to do: the fix is automatic. Thanks to @mmakunas for the report (#4899).
