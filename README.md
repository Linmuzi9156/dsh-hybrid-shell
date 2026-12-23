# DSH 混合 Shell

给 Windows 版 DeepSeek Harness（DSH）增加一个「混合 Shell」预设。在一个对话中按权限选择 PowerShell 或 Git Bash，修改文件前核对版本，查看长日志时先看摘要。

**插件 v1.10.0** · Windows 桌面版 · 已在 DSH `0.3.0-rc.4` 上完成离线验证 · 社区项目

[下载 Windows 版](https://github.com/Libin1839016/dsh-hybrid-shell/releases/download/v1.10.0/dsh-hybrid-shell-v1.10.0-windows.zip) · [所有版本](https://github.com/Libin1839016/dsh-hybrid-shell/releases) · [查看插件源码](hybrid-shell-preset/)

## 安装

安装前先运行一次 DSH 桌面版。需要 PowerShell。要使用 Git Bash，请安装 Git for Windows。保留现有会话权限即可。

1. 下载上方 ZIP，**完整解压到准备长期保留的本地文件夹**，例如 `C:\Tools\dsh-hybrid-shell`。找到里面的 `hybrid-shell-preset` 文件夹，确认它包含 `package.json` 和 `cordis.patch.yml`。
2. 打开 DSH 侧栏的 **插件 → 添加插件 → 安装第三方插件**。在安装输入框中粘贴上一步的插件子目录完整路径，例如 `C:\Tools\dsh-hybrid-shell\hybrid-shell-preset`。按提示安装并启用。请用自己的实际路径，不要粘贴仓库首页或 ZIP 路径。
3. 回到解压目录，双击 **连接技能.cmd**。出现 `OK` 表示四项技能已连接。这一步只连接技能，插件本身由上一步安装。
4. 保存工作，完全退出并重开 DSH。新建对话，选择 **混合 Shell**。可以双击 **DSH体检.cmd** 检查安装，默认预设仍是其他模式时可手动选择混合 Shell。

连接脚本优先使用 DSH 自带的 Node.js。它会在 `%USERPROFILE%\.dsh\skills` 下创建四个目录链接。若设置了 `DSH_HOME`，则以该目录为准。四项技能在这个用户的其他预设中也可见，本文描述的命令检查、文件保护和原生日志过滤仅适用于混合 Shell。遇到同名文件、普通目录或指向别处的链接时，脚本会停止。请先核对和备份已有内容。

## 试试这些用法

| 想做的事 | 可以直接发给 DSH 的话 |
| --- | --- |
| 了解陌生项目 | “先找到程序入口和测试文件，再用三句话告诉我怎么运行。” |
| 修复小问题 | “请读一下 src/grade.js，只修复 60 分边界问题，保留我的其他修改。” |
| 分析日志 | “用 log-triage 看 build.log，合并重复报错，告诉我最早出错的行号和出现次数。” |
| 补看上下文 | “再读 build.log 第 120 到 135 行，检查出错前发生了什么。” |
| 核对命令 | “用 windows-shell-check 检查这条命令适合哪种终端，先不要执行。” |

日常对话会使用你在 DSH 中选择的模型。安装检查和下方离线验证不会请求在线模型。

## 权限和隐私

- **命令**　只读、仅工作区可写或无法确认权限时使用 PowerShell。只有明确授予完全访问时才允许使用不受沙箱限制的 Git Bash。切换权限不会停止已经启动的任务。插件不会自动扩大权限或用另一个终端重试被拒绝的操作。
- **文件**　内置文件工具修改已有文件前需要原生读取。若文件已被其他人改动，先重读再决定如何合并。项目导航的读取无法替代这次检查。直接使用终端改文件不经过这项版本保护。
- **日志**　混合模式下，内置 `read`、指定行读取和 `grep` 会对识别出的日志隐藏部分常见敏感值。支持 `.log`、`.log.txt`、`.jsonl`、`.ndjson` 和部分数字轮转文件。默认读取可以合并重复报错及连续进度，指定范围可补读脱敏后的行。
- **边界**　普通文本、源码、终端输出、文件路径、工具参数、上传内容和历史消息不受原生日志过滤保护。未知格式的秘密仍可能漏过。普通 `.txt` 日志可明确要求使用 `log-triage`。请事先清理真实密钥，切勿把摘要或脱敏内容写回原日志。

## 排查、升级与卸载

**体检显示异常**　确认选中了含有 `package.json` 的插件子目录，解压后没有移动文件夹，四项技能也已连接。若只有某个项目无法启动受限 PowerShell，可将该项目文件夹拖到 **DSH目录检测.cmd**。它在临时子目录里进行读写和命令测试，然后清理样本，不更改现有目录权限。

**找不到 DSH 自带的 Node.js**　先启动一次桌面版。也可以在解压目录打开 PowerShell，使用 Node.js 24 运行下面的命令。

```powershell
node scripts/link-skills.mjs --install --all
node scripts/doctor.mjs
```

**卸载或迁移**　先切换到其他预设，在 DSH 的插件管理中停用并移除本插件，退出 DSH。在旧解压目录双击 **断开技能.cmd**，或运行 `node scripts/link-skills.mjs --remove --all`。这个命令仅移除指向当前副本的技能链接，保留源文件。确认链接已断开后再移动或删除旧目录。升级时保留旧包，按安装步骤连接新目录。需要回退时再切换回旧包。

## 离线验证

开发者可以在本仓库根目录用 Node.js 24 核对三项带指纹的技能、两个会话入口和公开版测试。第四项 `win-native-boundaries` 是文字指南。

```powershell
node scripts/skill-manifest.mjs
node --test tests/*.test.mjs
```

安装了 DSH 和 Git for Windows 后，还可以在独立副本中运行桌面工具测试。请将示例路径替换为受信任的桌面程序路径。测试会在临时会话内运行预设的 PowerShell 和 Git Bash 命令，并检查权限切换、文件编辑和虚构日志过滤。

```powershell
node scripts/check-standalone.mjs "C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe"
```

本项目由社区独立维护，使用 DSH 桌面版提供的宿主模块。更新 DSH 后建议重新体检。第三方组件见 [NOTICE.md](NOTICE.md)。
