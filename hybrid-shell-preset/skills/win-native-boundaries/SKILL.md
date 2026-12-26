---
name: win-native-boundaries
description: 仅排查混合模式的终端路由、路径转换或权限拒绝。
---

# Hybrid shell guide

Check current permissions for every call, including jobs. Running jobs keep their original permissions. Respect DSH approvals. Other presets use their own rules.

- Only `danger-full-access` permits unconfined Git Bash. Prefer it for development there. In `read-only`, `workspace-write` or unknown modes use `pwsh`. Never switch shells to bypass a denial.
- Use `pwsh` for Windows APIs, services, registry, ACLs, .NET/COM and cmdlets anywhere in pipelines. Check every command after pipes or separators. Command names in arguments are data. Git, Node and Python also work in PowerShell.
- `SHELL_PERMISSION_DENIED` keeps Bash off. `SHELL_ROUTING_MISMATCH` ran nothing. Recheck permissions before adapting the whole command. No automatic retries.
- For `windows-acl workspace grant failed`, report the blocked command. Keep permissions, leave ACLs alone and continue permitted file work.
- For GIT_BASH_UNAVAILABLE, GIT_BASH_CHANGED or GIT_BASH_UNSUPPORTED, report and check Git and DSH versions. Never substitute bash.exe from PATH.
- For FS_NOT_OBSERVED or FS_STALE_VERSION, use native read, preserve user edits and ask on unresolved conflicts. Navigator checks cannot authorize edits. Never bypass checks.
- Each shell starts fresh. Pass `workdir`. Hybrid accepts local file, search and workdir paths like `/d/Work/a` or `D:/Work/a`. Commands, patterns, contents and remote paths keep native syntax. Use Windows paths for ambiguity. For unwanted MSYS conversion prefix the native command with `MSYS_NO_PATHCONV=1`. A .cmd shim may need `cmd //c`.
- For `run_in_background` use `job_output` and `job_kill`. For logs, respect the stated count scope. Verify with read offset and limit. Never reconstruct or write back masked data. Navigation and log skills accept --refresh.
