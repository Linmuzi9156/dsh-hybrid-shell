// Probe a new, isolated desktop session. Never launch a shell from an
// arbitrary PATH entry or feed user-provided text into the fixed test.
import { execFileSync } from 'node:child_process'
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempDisposableSync, readlinkSync, realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanScratch } from './check-scratch.mjs'
import { copyAdapterPackage } from './dsh-fixture.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const modes = ['read-only', 'workspace-write']
const same = (a, b) => win32.relative(a, b) === ''
const standard = env => win32.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')

// Use the registered PATH that a new Windows desktop normally inherits.
// The terminal launching doctor may put a different, private pwsh first.
export function windowsPath(env = process.env) {
  const script = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "[Environment]::GetEnvironmentVariable('Path','Machine')",
    "[Environment]::GetEnvironmentVariable('Path','User')",
  ].join('; ')
  const result = execFileSync(standard(env), ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000,
  })
  return result.split(/[;\r\n]/).map(p => p.trim().replace(/^"|"$/g, ''))
    .filter(p => /^[a-z]:[\\/]/i.test(p)).join(';')
}

export function trustedPwsh(file, env = process.env) {
  if (typeof file !== 'string' || !/^[a-z]:[\\/]/i.test(file) || /[;"\r\n]/.test(file)) return false
  const regular = path => lstatSync(path).isFile() && same(realpathSync.native(path), path)
  try {
    const installed = win32.join(env.ProgramFiles, 'PowerShell/7/pwsh.exe')
    if (same(file, installed) || same(file, standard(env))) return regular(file)
    const alias = win32.join(env.LOCALAPPDATA, 'Microsoft/WindowsApps/pwsh.exe')
    if (!same(file, alias) || !lstatSync(file).isSymbolicLink()) return false
    const target = readlinkSync(file)
    const sub = win32.relative(win32.join(env.ProgramFiles, 'WindowsApps'), target)
    return /^Microsoft\.PowerShell_7\.\d+\.\d+\.\d+_(?:x64|arm64|x86)__8wekyb3d8bbwe\\pwsh\.exe$/i.test(sub) &&
      regular(target)
  } catch { return false }
}

export function describeEncoding(cp) {
  return ({ 65001: 'UTF-8', 936: 'GBK', 950: 'Big5', 54936: 'GB18030', 20127: 'ASCII' })[cp] ?? '代码页'
}

export function describeProbe(row, mode) {
  const item = { id: 'pwsh-' + mode, mode, title: mode === 'read-only' ? 'PowerShell 只读实测' : 'PowerShell 项目写入实测' }
  const code = n => Number.isSafeInteger(n) && n > 0 && n <= 65535
  if (!row || row.mode !== mode || !/^\d+\.\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?$/.test(row.version) ||
      !['Core', 'Desktop'].includes(row.edition) || !['ConstrainedLanguage', 'FullLanguage'].includes(row.language) ||
      ![row.consoleCP, row.inputCP, row.pipelineCP].every(code)) {
    return { ...item, status: 'error', detail: '未取得可核验的版本与编码，命令可能未启动。',
      fix: '核对 DSH、PowerShell 安装与临时目录权限。不要提高会话权限重试。' }
  }
  const { version, edition, language, consoleCP, inputCP, pipelineCP } = row
  const chinese = row.chinese === true && (mode !== 'read-only' || row.single === true)
  const ok = chinese && row.clean === true
  const label = cp => describeEncoding(cp) + '（' + cp + '）'
  const result = !chinese ? '中文回显异常' : !row.clean ? '输出含异常或执行未通过' : '中文回显正常'
  const pipe = pipelineCP === 20127 ? '管道使用 ASCII，中文传给外部程序时可能丢失，建议用 PowerShell 7。' : ''
  return { ...item, status: ok ? 'ok' : 'error', version, edition, language, consoleCP, inputCP, pipelineCP,
    chinese, clean: row.clean === true,
    ...(mode === 'read-only' && { single: row.single === true }),
    detail: version + ' ' + edition + ' · ' + language + '，控制台输出 ' + label(consoleCP) +
      '，输入 ' + label(inputCP) + '，管道 ' + label(pipelineCP) + '。' + result + '。' +
      (mode !== 'read-only' ? '' : row.single ? '别名和管道单字测试正常。' : '别名和管道单字测试未通过。') + pipe,
    ...(!ok && { fix: '请保留原权限，核对混合模式的编码适配和 DSH 版本。查看中文文件可先用内置 read 或 grep。' }),
  }
}

export function probePwsh(exe, bundle, program) {
  const parent = realpathSync.native(tmpdir())
  const scratch = mkdtempDisposableSync(join(parent, 'dsh-pwsh-'))
  const root = scratch.path
  let measurements = []
  try {
    if (!trustedPwsh(program)) throw new Error('无法核对 PowerShell 安装路径')
    const project = join(root, 'project'), home = join(root, 'home'), temp = join(root, 'temp')
    for (const dir of [project, home, temp]) mkdirSync(dir)
    if (relative(bundle, realpathSync.native(bundle))) throw new Error('插件目录不是普通目录')
    copyAdapterPackage(bundle, join(root, 'hybrid-shell-preset'))
    for (const name of ['check-pwsh.mjs', 'dsh-fixture.mjs']) {
      const src = join(here, name)
      if (!lstatSync(src).isFile()) throw new Error('不是普通检测文件')
      copyFileSync(src, join(root, name))
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(SystemRoot|WINDIR|COMSPEC|SYSTEMDRIVE|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|LANG)$/i.test(k)))
    const windows = process.env.SystemRoot
    const output = execFileSync(exe, ['--expose-internals', join(root, 'check-pwsh.mjs'), program], {
      cwd: project, encoding: 'utf8', timeout: 60000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, USERPROFILE: home, HOME: home,
        APPDATA: home, LOCALAPPDATA: home, TMP: temp, TEMP: temp, TMPDIR: temp,
        PATH: [join(windows, 'System32'), windows, dirname(standard(env))].join(';') },
    })
    const record = output.split(/\r?\n/).find(line => line.startsWith('DSH_PWSH '))
    if (record) measurements = JSON.parse(record.slice('DSH_PWSH '.length))
  } catch { /* A failed check is reported without printing shell or host data. */ }
  finally { cleanScratch(scratch, parent) }
  return modes.map(mode => describeProbe(Array.isArray(measurements) && measurements.find(r => r?.mode === mode), mode))
}
