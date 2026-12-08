---
important: security
---

- Added a `bun` JSON-parsing and JSON-encoding fallback to `careful/bin/hook-extract.sh` (using `--no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}"`) so catastrophic commands such as `rm -rf /` still hard-deny on Bun-only machines without `python3` or `node` on `PATH` instead of degrading to an ask or headless warning.
- Extended `careful/bin/check-careful.sh` to match destructive PowerShell commands (`Remove-Item -Recurse/-Force`, `Format-Volume`, `Clear-Disk`, `Clear-Content`, `.NET` `IO.Directory`/`IO.File::Delete`, `Invoke-Expression`, `Start-Process` launching a shell, plus Windows PowerShell short aliases and `cmd /s` switches under native Windows Codex) when hooks report `tool_name=Bash` while keeping ordinary non-destructive commands and simple quoted mentions in `echo`/`printf`/`grep`/`rg` allowed.
