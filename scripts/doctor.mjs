// Installation checks never boot the user's desktop profile. The PowerShell
// round trip uses an ordinary isolated copy and can be skipped with --static.
import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkLinks } from './doctor-links.mjs'
import { probePwsh } from './doctor-pwsh.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = join(root, 'hybrid-shell-preset')
const desktopName = 'DeepSeek Harness.exe'
const systemPowerShell = env => join(env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')

function isFile(file) {
  try { return statSync(file).isFile() } catch { return false }
}

function candidate(file) {
  try {
    const item = lstatSync(file)
    return item.isFile() || item.isSymbolicLink()
  } catch { return false }
}

function isGitBash(file) {
  try {
    const bin = dirname(realpathSync.native(file))
    if (basename(bin).toLowerCase() !== 'bin') return false
    const parent = dirname(bin)
    const git = basename(parent).toLowerCase() === 'usr' ? dirname(parent) : parent
    return ['cmd/git.exe', 'usr/bin/msys-2.0.dll', 'usr/bin/bash.exe'].every(name => isFile(join(git, name)))
  } catch { return false }
}

export function checkShells(env) {
  const dirs = (env.PATH ?? '').split(';').map(dir => dir.trim().replace(/^"|"$/g, '')).filter(Boolean)
  // Check the first match, even when the WindowsApps launcher shadows Git.
  const paths = dirs.map(dir => join(dir, 'bash.exe'))
  const bash = paths.find(candidate)
  const git = paths.find(path => candidate(path) && isGitBash(path))
  const pwsh = [
    join(env.ProgramFiles || 'C:\\Program Files', 'PowerShell/7/pwsh.exe'),
    ...dirs.map(dir => join(dir, 'pwsh.exe')),
    systemPowerShell(env),
  ].find(candidate)
  return [
    bash && bash === git
      ? { id: 'bash', status: 'ok', title: 'Git Bash', detail: `当前 PATH 首选 ${bash}` }
      : { id: 'bash', status: 'error', title: 'Git Bash',
        detail: (bash ? `首选 ${bash}，无法确认为 Git Bash。` : 'PATH 中找不到 bash.exe。') + '混合模式可能无法运行 Bash 命令。',
        fix: (git ? `把 ${dirname(git)} 调到 PATH 中更靠前的位置。` : '检查 Git for Windows 的安装位置，将其 bin 目录放到 PATH 中的 WindowsApps 前面。') + '重启 DSH 后复查。' },
    pwsh
      ? { id: 'pwsh', status: 'ok', title: 'PowerShell', detail: `找到候选程序 ${pwsh}` }
      : { id: 'pwsh', status: 'error', title: 'PowerShell', detail: '未找到 PowerShell，受限会话可能无法运行命令。',
        fix: '检查 PowerShell 7 的安装位置或系统自带的 Windows PowerShell。' },
  ]
}

export function locateDesktop() {
  // The Windows installer records custom install drives in the uninstall key.
  const search = String.raw`
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $roots = 'HKCU:\Software','HKLM:\Software','HKLM:\Software\WOW6432Node'
    foreach ($root in $roots) {
      Get-ChildItem -LiteralPath "$root\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
        Get-ItemProperty -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -eq 'DeepSeek Harness' } |
        Select-Object -ExpandProperty InstallLocation -ErrorAction SilentlyContinue
    }
  `
  let locations = []
  try {
    locations = execFileSync(systemPowerShell(process.env), ['-NoProfile', '-NonInteractive', '-Command', search],
      { windowsHide: true, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\r?\n/)
  } catch { /* The registry can be unavailable. Try common installation roots. */ }
  if (process.env.LOCALAPPDATA) locations.push(join(process.env.LOCALAPPDATA, 'Programs/DeepSeek Harness'))
  if (process.env.ProgramFiles) locations.push(join(process.env.ProgramFiles, 'DeepSeek Harness'))
  return locations.filter(Boolean).map(dir => join(dir, desktopName)).find(isFile)
}

function inspect(exe, home, probe) {
  const title = 'DSH 桌面版'
  if (!exe || basename(exe).toLowerCase() !== desktopName.toLowerCase() || !isFile(exe) ||
      !isFile(join(dirname(exe), 'resources/app.asar'))) {
    return [{ id: 'desktop', status: 'error', title,
      detail: `找不到完整的桌面安装${exe ? ' ' + exe : ''}，无法判断版本和预设差异。`,
      fix: '确认软件的安装目录，用 node scripts/doctor.mjs "DeepSeek Harness.exe 的完整路径" 重试。' }]
  }
  try {
    const helper = join(root, 'scripts/doctor-desktop.mjs')
    const flags = probe ? ['--select-pwsh'] : []
    const output = execFileSync(exe, ['--expose-internals', helper, '--inspect-desktop', home, bundle, ...flags], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
      encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return JSON.parse(output)
  } catch {
    return [{ id: 'desktop', status: 'error', title, detail: `已找到 ${exe}，但读取新版配置失败，兼容性暂未确认。`,
      fix: '检查桌面程序和 scripts 目录是否完整。若刚升级，请核对新版 DSH 的加载方式。' }]
  }
}

export function summarize(checks) {
  const errors = checks.filter(item => item.status === 'error').length
  const warnings = checks.filter(item => item.status === 'warn').length
  return { passed: checks.length - errors - warnings, warnings, errors, exitCode: errors ? 1 : warnings ? 2 : 0 }
}

function main(args) {
  const paths = args.filter(arg => arg !== '--json' && arg !== '--static')
  if (args.includes('--help') || paths.length > 1 || paths.some(arg => arg.startsWith('-'))) {
    console.log('用法  node scripts/doctor.mjs ["DeepSeek Harness.exe 的完整路径"] [--json] [--static]')
    return args.includes('--help') ? 0 : 1
  }
  const exe = paths.length ? resolve(paths[0]) : locateDesktop()
  const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  const probe = process.platform === 'win32' && !args.includes('--static')
  const desktop = inspect(exe, home, probe)
  // The old benchmark still launches bare bash. Only the v1.6 desktop
  // executor resolves a Git installation independently of PATH.
  const [legacy, candidate] = checkShells(process.env)
  const bash = desktop.find(row => row.id === 'bash') ?? legacy
  const pwsh = desktop.find(row => row.id === 'pwsh') ?? candidate
  const checks = [...checkLinks({ bundle, home }), bash, pwsh,
    ...desktop.filter(row => !['bash', 'pwsh'].includes(row.id))]
  if (probe) {
    const ready = ['plugin', 'profile', 'preset-modules', 'guards', 'windows-compat', 'pwsh'].every(id =>
      checks.some(item => item.id === id && item.status === 'ok'))
    if (ready && pwsh.program) {
      if (!args.includes('--json')) console.log('正在独立临时项目中实测 PowerShell 版本与中文输出…')
      checks.push(...probePwsh(exe, bundle, pwsh.program))
    } else {
      checks.push({ id: 'pwsh-runtime', status: 'warn', title: 'PowerShell 运行检查',
        detail: '运行条件未核实，已跳过。候选路径不能证明实际版本和编码。',
        fix: '请先核对插件入口、沙箱、工具兼容性和 PowerShell 安装。' })
    }
  }
  const summary = summarize(checks)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ home, exe, summary, checks }, null, 2))
    return summary.exitCode
  }
  console.log('\nDSH 安装与升级体检')
  console.log(`通过 ${summary.passed} 项　需核对 ${summary.warnings} 项　异常 ${summary.errors} 项\n`)
  const labels = { ok: '通过', warn: '核对', error: '异常' }
  for (const item of checks) {
    console.log(`[${labels[item.status]}] ${item.title}　${item.detail}`)
    if (item.fix) console.log(`       建议　${item.fix}\n`)
  }
  console.log(probe ? '\n实测使用独立副本，不修改原项目或会话。已运行的 DSH 可能使用不同的 PATH。' :
    '\n本次仅检查配置和候选路径，未实测 PowerShell 版本和编码。')
  console.log('若某个项目无法启动受限 PowerShell，可将该项目文件夹拖到 DSH目录检测.cmd 单独检查。')
  if (summary.errors) console.log('请先处理标为“异常”的项目。保留原文件和旧链接目标，修复后再体检。')
  else if (summary.warnings) console.log('请先核对上面标出的变化。软件升级后建议再运行离线实测。')
  else console.log('安装和配置检查通过。需要验证实际读写或命令执行时，见 README.md 中的离线验证说明。')
  return summary.exitCode
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
