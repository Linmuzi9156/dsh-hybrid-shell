# 混合 Shell 预设

面向 Windows 版 DeepSeek Harness 的社区插件。完全访问会话可以使用 Git Bash 运行开发命令，受限会话使用 PowerShell。插件也会核对内置文件工具的编辑版本，对识别出的日志合并重复报错并隐藏部分常见敏感值。

**安装**　下载 [v1.10.0 完整包](https://github.com/Libin1839016/dsh-hybrid-shell/releases/tag/v1.10.0) 并解压。在 DSH 中添加本地插件时选择本目录。在解压后的上一级目录运行 `连接技能.cmd`，完成后重启 DSH 并在新对话选择「混合 Shell」。

**使用边界**　Git Bash 在完全访问时不受沙箱限制。原生日志过滤不覆盖普通源码、终端输出或未知凭据格式。请事先清理真实密钥。

[中文安装、权限说明与卸载方法](https://github.com/Libin1839016/dsh-hybrid-shell/blob/v1.10.0/README.md)

## 随附技能

- [Windows 命令与权限指南](skills/win-native-boundaries/SKILL.md)
- [项目导航](skills/project-navigator/SKILL.md)
- [日志分析](skills/log-triage/SKILL.md)
- [命令文本检查](skills/windows-shell-check/SKILL.md)

## Local skills

The four user-level skills are visible to all presets. The scripts in the release connect them to this folder. Keep this directory in place while it is linked. See the repository guide for verification and removal.
