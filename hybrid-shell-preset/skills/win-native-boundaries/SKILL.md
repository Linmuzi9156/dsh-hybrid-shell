---
name: win-native-boundaries
description: Hybrid 仅排查权限拒绝、路径转换或路由不明。常规执行无需加载。
---

# Hybrid shell guide

Other presets follow their own tools and permissions.
For a routine permitted command, use the appropriate shell directly.
Do not load a second skill just to confirm a clear choice.

## Choose a shell

Check the current mode before each call, including background jobs. Running
jobs retain their original permissions. Respect DSH sandbox and approval rules.

- Only `danger-full-access` allows unconfined Git Bash (`bash`). Prefer it
  for development there. In `read-only`, `workspace-write` or unknown modes
  use `pwsh` for all commands. Git, Node and Python also work in `pwsh`
  with full access. Never rerun a command just to change shells.
- Use `pwsh` in all modes for registry, services, CIM/WMI, scheduled tasks,
  firewall, Defender, event logs, certificates, ACLs, .NET/COM, Windows
  modules and object pipelines. Examples include `Get-Service EventLog`,
  `Get-WinEvent`, `reg`, `reg.exe`, `icacls` and `icacls.exe`.
- Check each command after pipes and separators. Cmdlet case is irrelevant.
  `git status | select-object -First 5` needs `pwsh`. The name in
  `rg "example Get-Service" .` or `echo Get-Service` is data.
- Set variables with `export NAME=value` in Bash or `$env:NAME = 'value'`
  in PowerShell.

## Handle failures

The guard never retries. Never switch tools to bypass a denial.

- `SHELL_PERMISSION_DENIED` keeps Bash disabled. Use only permitted
  PowerShell or file operations.
- `SHELL_ROUTING_MISMATCH` means nothing ran. Recheck permissions and
  rewrite the entire command sequence for the permitted shell.
- `windows-acl workspace grant failed` means the sandbox could not start.
  Report the blocked command. Keep current permissions, avoid ACL changes
  or escalation, and continue permitted work with DSH file tools.
- For `FS_NOT_OBSERVED` or `FS_STALE_VERSION`, reread the file, preserve
  user edits and ask about unresolved conflicts. Never bypass file checks.
- On GIT_BASH_UNAVAILABLE, GIT_BASH_CHANGED or GIT_BASH_UNSUPPORTED, report
  the problem. Keep permissions unchanged. Check the installation and DSH
  version before retrying. Never run a different bash.exe via PATH.

## Files and skills

For a known edit target go directly to native read and edit. Reuse a
current native read. Navigator check only compares the script's own
snapshot. It cannot authorize an edit. Use project-navigator for project
maps, definitions and tests. Outside full access, search across files
with native glob/grep in the permitted scope. For a known file use
navigator find --in when needed. For a known .log, start with a default read.
Use log-triage for whole-file counts when the window is insufficient.
Log preview counts apply only to the displayed range. Request exact lines
with read offset and limit. Never reconstruct masked data or save a preview
over a source file.

Prefer the trusted skills in DSH_HOME/skills. Navigation and log results
can reuse this session's earlier evidence. Pass --refresh to see it again.
In local PowerShell, if DSH_HYBRID_BIN is set, prefix skill invocations
with `$env:Path="$env:DSH_HYBRID_BIN;$env:Path";`. Only for a requested
syntax review or unclear dialect, pass text to windows-shell-check on
stdin without executing the supplied text.

## Paths and jobs

Each call starts fresh. Pass `workdir`. Hybrid accepts `/d/Work/file` or
`D:/Work/file` for local file, search and working directory arguments.
Command text, patterns, file contents and remote paths keep their original
syntax. Use Windows paths for ambiguous names. Prefix a native command with
`MSYS_NO_PATHCONV=1` if Bash mangles an argument. A .cmd shim may need
`cmd //c pnpm …`. Both shells support `run_in_background`. Check output
with `job_output` and stop a job with `job_kill`.
