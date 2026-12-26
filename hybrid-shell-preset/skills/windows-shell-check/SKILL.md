---
name: windows-shell-check
description: 仅静态检查命令文本或排查终端语法混用。常规执行无需加载。
metadata:
  version: "0.9.0"
---

只检查时不执行原命令。Windows 服务、注册表和对象管道用 PowerShell。勿换终端绕过权限。`rg` 的路径分开写，通配符用 `-g '*.mjs'`。

用[脚本](scripts/check.mjs)绝对路径，目标选 `pwsh` 或 `bash`。标准输入只传纯文本。PowerShell 单引号内的单引号写两次，禁止插入表达式。

```powershell
'git status | Select-Object -First 5' | node "<脚本>" bash
```

本机若有 DSH_HYBRID_BIN，在管道前加 `$env:Path="$env:DSH_HYBRID_BIN;$env:Path";`。
