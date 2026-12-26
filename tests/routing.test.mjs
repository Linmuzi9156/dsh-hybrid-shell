import { test } from 'node:test'
import { classifyShellCall } from '../hybrid-shell-preset/guard/index.js'
import { checkDecision, createGuard } from './guard-fixture.mjs'

// 示例只传给分类函数和模拟的 DSH，不启动 Shell。
const cases = [
  ['01 允许 Bash 查看 Git 状态', 'bash', 'git status', 'allow'],
  ['02 允许 PowerShell 查询 Windows 服务', 'pwsh', 'Get-Service', 'allow'],
  ['03 允许搜索含命令名的文字', 'bash', 'rg "示例 Get-Service" .', 'allow'],
  ['04 允许提交说明提及命令名', 'bash', 'git commit -m "fix Get-Service example"', 'allow'],
  ['05 Bash 中的 Get-Service 应改用 PowerShell', 'bash', 'Get-Service', 'pwsh'],
  ['05 小写的 get-service 也应改用 PowerShell', 'bash', 'get-service', 'pwsh'],
  ['06 允许 PowerShell 处理 Git 输出', 'pwsh', 'git status | Select-Object -First 5', 'allow'],
  ['06 同一管道中允许小写命令', 'pwsh', 'git status | select-object -First 5', 'allow'],
  ['07 注册表查询应改用 PowerShell', 'bash', 'reg query HKCU\\Software', 'pwsh'],
  ['07 权限查询应改用 PowerShell', 'bash', 'icacls .', 'pwsh'],

  ['无引号的搜索词是参数', 'bash', 'rg Get-Service .', 'allow'],
  ['文件名里有命令名', 'bash', 'cat get-service.txt', 'allow'],
  ['单引号保留内层双引号和管道符', 'bash', `echo '"示例" | Get-Service'`, 'allow'],
  ['双引号内的转义引号和分号仍是文字', 'bash', 'echo "示例 \\"文字\\"; Get-Service"', 'allow'],
  ['引号内的井号和逻辑符仍是文字', 'bash', 'echo "# && Get-Service"', 'allow'],
  ['转义的竖线不分隔命令', 'bash', 'echo a \\| Get-Service', 'allow'],
  ['多行输入中的命令示例是文字', 'bash', "cat <<'EOF'\nGet-Service\nEOF", 'allow'],
  ['算术变量 reg 不是注册表命令', 'bash', 'printf "%d" $((reg + 1))', 'allow'],
  ['允许在单引号中搜索 PowerShell 表达式', 'bash', "rg '示例 $env:PATH [System.IO.File]' .", 'allow'],
  ['保留显式启动 PowerShell 时的引号内脚本', 'bash', 'powershell -Command "Get-Service | Select-Object Name"', 'allow'],
  ['没有闭合的引号交由当前工具处理', 'bash', 'rg "示例 | Get-Service', 'allow'],
  ['注释中的命令不执行', 'bash', 'git status # 切勿执行 | Get-Service', 'allow'],
  ['允许常见的连字符程序名', 'bash', 'update-alternatives --get-selections', 'allow'],
  ['允许 Bash 选项', 'bash', 'set -e', 'allow'],
  ['真实管道后识别混合大小写的命令', 'bash', 'git status | SeLeCt-ObJeCt -First 5', 'pwsh'],
  ['引号结束后的分号可分隔命令', 'bash', 'echo "# 示例"; Get-Service', 'pwsh'],
  ['注释在换行处结束', 'bash', 'git status # 注释\nGet-Service', 'pwsh'],
  ['逻辑与后识别注册表程序', 'bash', 'git status && REG.EXE query HKCU\\Software', 'pwsh'],
  ['识别带扩展名的权限程序', 'bash', 'icacls.exe .', 'pwsh'],
  ['识别环境变量赋值之后的命令', 'bash', 'LANG=C Get-Volume', 'pwsh'],
  ['识别 PowerShell 的环境变量', 'bash', 'echo $ENV:Path', 'pwsh'],
  ['识别注册表路径', 'bash', 'dir hkcu:\\Software', 'pwsh'],
  ['识别证书路径', 'bash', 'cd Cert:\\LocalMachine', 'pwsh'],
  ['识别类型表达式', 'bash', '[System.IO.Path]::GetTempPath()', 'pwsh'],
  ['识别创建 COM 对象的命令', 'bash', 'new-object -ComObject WScript.Shell', 'pwsh'],

  ['允许 PowerShell 使用 Git', 'pwsh', 'git status', 'allow'],
  ['允许 PowerShell 使用 Python', 'pwsh', 'python --version', 'allow'],
  ['允许 PowerShell 使用 Node', 'pwsh', 'node --version', 'allow'],
  ['rg 路径提示不改走 Bash', 'pwsh', 'rg -n needle scripts/{a,b}.mjs', 'allow'],
  ['rg 通配符诊断不介入执行', 'pwsh', "rg -F needle 'scripts/*.mjs'", 'allow'],
  ['允许 PowerShell 传递包含 export 的文字', 'pwsh', 'Write-Output "export KEY=demo"', 'allow'],
  ['忽略 PowerShell 多行注释内的命令', 'pwsh', '<#\nexport KEY=demo\n#>', 'allow'],
  ['完全访问时 export 赋值应改用 Bash', 'pwsh', 'export KEY=demo', 'bash'],
  ['识别后续命令里的 Bash 选项', 'pwsh', 'git status; set -euo pipefail', 'bash'],
  ['识别 Bash 双括号条件', 'pwsh', 'if [[ -f file ]]; then echo yes; fi', 'bash'],
]

for (const [title, name, command, expected] of cases) {
  test(title, async (t) => {
    checkDecision(t, classifyShellCall({ name, arguments: { command } }), expected)
    const call = createGuard()
    checkDecision(t, await call(name, { command }), expected)
  })
}

for (const preset of ['cordis', 'standard']) {
  test(`08 不干预 ${preset} 预设的命令`, async (t) => {
    const call = createGuard({ preset })
    checkDecision(t, await call('bash', { command: 'Get-Service' }), 'allow')
  })
}

test('08 在混合模式下不干预文件阅读工具', async (t) => {
  const call = createGuard()
  checkDecision(t, await call('read', { path: 'Get-Service.md' }), 'allow')
})

for (const mode of ['read-only', 'workspace-write']) {
  test(`${mode} 下即使含有 export 也不建议切换到无沙箱 Bash`, async (t) => {
    const call = createGuard({ mode })
    checkDecision(t, await call('pwsh', { command: 'export KEY=demo' }), 'allow')
  })
}
