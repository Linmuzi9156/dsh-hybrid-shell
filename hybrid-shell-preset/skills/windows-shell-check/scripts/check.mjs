import { dialectHint, rgPathHint } from './dialect.mjs'

async function check([shell, ...extra]) {
  if (extra.length || !['pwsh', 'bash'].includes(shell) || process.stdin.isTTY) {
    throw new Error('请将命令文本通过标准输入传给 node check.mjs pwsh 或 node check.mjs bash。')
  }
  let command = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    if (command.length + chunk.length > 65536) throw new Error('命令文本过长，请分段检查。')
    command += chunk
  }
  if (!command.trim() || command.includes('\0')) throw new Error('需要非空的命令文本。')

  const text = command.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
  const hint = dialectHint(shell, text)
  const path = !hint && shell === 'pwsh' && rgPathHint(text)
  if (path) return console.log(path + '仅检查文本，未执行。')
  const current = shell === 'pwsh' ? 'PowerShell' : 'Bash'
  const other = shell === 'pwsh' ? 'Bash' : 'PowerShell'
  console.log(hint
    ? `目标终端为 ${current}，发现 ${other} 写法（${hint}）。请核对整条命令。未执行。`
    : `未发现已知的 ${current} 语法混用。未执行，也未验证权限和完整语法。`)
}

check(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
