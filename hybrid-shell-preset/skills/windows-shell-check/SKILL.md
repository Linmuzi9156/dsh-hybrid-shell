---
name: windows-shell-check
description: 仅用于静态检查命令或诊断 PowerShell 与 Bash 混写。常规执行无需加载。
metadata:
  version: "0.7.1"
---

仅检查命令时直接解释，不运行原命令。常规查询无需再加载其他技能。Windows 服务、注册表和对象管道用 PowerShell。Git、Node.js、Python 沿用当前终端。

不确定时将整条命令作为纯文本传给本技能 [scripts/check.mjs](scripts/check.mjs)。例如在 PowerShell 中检查 Bash 写法。

```powershell
'git status | Select-Object -First 5' | node "<脚本绝对路径>" bash
```

目标终端选 `pwsh` 或 `bash`。用已有文本文件或单引号字面量传入，内部单引号写两次，禁止插入可执行表达式。仅做静态检查，区分参数与命令，说明误用位置和等价写法。只要求检查时不要执行，不得换终端绕过权限。
