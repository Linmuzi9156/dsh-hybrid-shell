---
name: project-navigator
description: 仅用于跨文件追踪、项目概览和长行定位。普通读写用内置工具。
metadata:
  version: "1.12.0"
---

已知文件先用内置 `read`，未变可复用，再用 `edit`。冲突时重读并保留他人修改。受限或权限不明时，目录搜索用内置 `glob`、`grep`。避开凭据、私密目录和产物。不要切换终端或放宽权限重试。

在项目中用 `node "<脚本>"` 加参数，脚本取 [scripts/project.mjs](scripts/project.mjs) 的绝对路径。本机 PowerShell 如有 DSH_HYBRID_BIN，命令前加 `$env:Path="$env:DSH_HYBRID_BIN;$env:Path";`。

- `find 词 --in 文件` 定位，`--context 0` 只看命中行。已知位置用 `read 文件:行` 或 `read 文件:行:列`。列按脱敏后 UTF-16 从 1 计。也可用 `read 文件 起始行 结束行`、`read 文件 --find 唯一词`。上限可调至 `--budget 24000`。
- 完全访问下用 `files 片段`、`find 词 --file 文件名`、`find 词` 或 `map`。同名先核对路径。`trace 入口文件 [名称]` 支持 JS、TS、JSX、TSX 和 Python 3，区分静态关联与同名线索。

答案够用即停。`check 文件` 仅核对导航记录，提纲和截短预览不更新记录，不能授权编辑。前文不可见加 `--refresh`。勿写回脱敏或截短的内容。
