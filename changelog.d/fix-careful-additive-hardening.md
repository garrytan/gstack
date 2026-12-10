---
important: security
---

- Hardened `/careful`'s destructive-command guard against comma-joined build-path bypasses (such as `rm -r src,foo/dist`), semicolon- and delimiter-terminated PowerShell flags (such as `Remove-Item C:\proj -Recurse; echo done`), PowerShell Unicode dash variants (en-dash, em-dash, and horizontal bar), and module-qualified PowerShell cmdlets (such as `Microsoft.PowerShell.Management\Remove-Item`).
