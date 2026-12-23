import { execFile, execFileSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)
const required = ['bin/bash.exe', 'cmd/git.exe', 'usr/bin/bash.exe', 'usr/bin/uname.exe', 'usr/bin/msys-2.0.dll']
const excluded = /^(?:system32|syswow64|windowsapps|wsl|msys(?:2|32|64)?|cygwin(?:32|64)?)$/i

// A drive-relative path, UNC share, device or PATH delimiter is never a
// local installation directory. Check components before normalizing them.
function localPath(value) {
  if (typeof value !== 'string') return
  const path = value.trim().replace(/^"([^"]+)"$/, '$1')
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || /[\0-\x1f";*?<>|]/.test(path)) return
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':'))) return
  if (path.split(/[\\/]/).some(part => excluded.test(part) || /[. ]$/.test(part))) return
  return normalize(path)
}

// Revalidate the same files when reusing a verified path. Metadata changes
// invalidate a cache entry, even for a same-size replacement.
export function gitBashFingerprint(root) {
  try {
    if (!localPath(root) || !lstatSync(root).isDirectory() || relative(realpathSync.native(root), root)) return
    const files = []
    for (const name of required) {
      const path = join(root, name)
      const item = lstatSync(path, { bigint: true })
      if (!item.isFile() || !item.size || relative(realpathSync.native(path), path)) return
      files.push([item.dev, item.ino, item.size, item.mtimeNs, item.ctimeNs].join(':'))
    }
    return files.join('|')
  } catch { return undefined }
}

// Query only Git for Windows' installation records. No PATH lookup for reg,
// no candidate shell execution and no interpolation of registry values.
function registryRoots() {
  const windows = localPath(process.env.SystemRoot)
  if (process.platform !== 'win32' || !windows) return []
  const dir = join(windows, 'System32')
  const roots = []
  for (const key of ['HKLM\\SOFTWARE\\GitForWindows', 'HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows',
    'HKCU\\SOFTWARE\\GitForWindows']) {
    try {
      const text = execFileSync(join(dir, 'reg.exe'), ['query', key, '/v', 'InstallPath'], {
        windowsHide: true, cwd: dir, shell: false, timeout: 800, maxBuffer: 8192,
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        env: { SystemRoot: windows, windir: windows, Path: dir },
      })
      const path = text.match(/^\s*InstallPath\s+REG_SZ\s+(.+?)\s*$/im)?.[1]
      if (path && !path.includes('\ufffd')) roots.push(path)
    } catch { /* key absent or registry unavailable */ }
  }
  return roots
}

function* roots({ env = process.env, configured, registryRoots: registry }) {
  if (configured !== undefined && configured !== '') {
    const file = localPath(configured)
    if (file && basename(file).toLowerCase() === 'bash.exe' && basename(dirname(file)).toLowerCase() === 'bin') {
      yield [dirname(dirname(file)), 'configured']
    }
    return
  }
  for (const base of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]) {
    const path = localPath(base)
    if (path) yield [join(path, 'Git'), 'default']
  }
  const local = localPath(env.LOCALAPPDATA)
  if (local) {
    yield [join(local, 'Programs', 'Git'), 'default']
    yield [join(local, 'Programs', 'GitPortable'), 'default']
  }
  for (const path of registry ?? (env.SystemRoot === process.env.SystemRoot ? registryRoots() : [])) {
    yield [localPath(path), 'registry']
  }
  for (const item of (env.PATH ?? env.Path ?? '').split(';')) {
    const path = localPath(item)
    if (!path || !/^(bin|cmd)$/i.test(basename(path))) continue
    const parent = dirname(path)
    yield [basename(parent).toLowerCase() === 'usr' ? dirname(parent) : parent, 'path']
  }
}

function* candidates(options) {
  const seen = new Set()
  for (const [root, source] of roots(options)) {
    if (!root || seen.has(root.toLowerCase())) continue
    seen.add(root.toLowerCase())
    const fingerprint = gitBashFingerprint(root)
    if (!fingerprint) continue
    const path = join(root, 'bin', 'bash.exe')
    if (source === 'path') {
      // An arbitrary PATH entry can imitate the whole file layout. Finding
      // it is useful, but it must not confer permission to execute it.
      yield { ok: false, source, path, root, reason: '仅在 PATH 发现未确认的安装，请核实并显式指定 Git 的 bin\\bash.exe。' }
      return
    }
    yield { ok: true, path, source, root, fingerprint, verified: false }
  }
}

function unavailable({ configured }) {
  return configured !== undefined && configured !== ''
    ? { ok: false, source: 'configured', reason: '指定的 Git Bash 路径无效或安装不完整，请填写真实安装目录中 bin\\bash.exe 的绝对路径。' }
    : { ok: false, reason: '未找到完整的 Git for Windows，请检查安装位置。' }
}

// The desktop doctor may inspect the directory layout without launching Git.
export function staticGitBash(options = {}) {
  return candidates(options).next().value ?? unavailable(options)
}

// Run only these fixed identity probes, in the candidate's own directory.
// No inherited BASH_ENV, exported functions, user PATH or project cwd.
export async function resolveGitBash(options = {}, execute = runFile) {
  const { signal } = options
  signal?.throwIfAborted()
  let failure
  for (const candidate of candidates(options)) {
    if (!candidate.ok) return failure ?? candidate
    const { root, path, source } = candidate
    const windows = localPath(process.env.SystemRoot)
    const dirs = [join(root, 'bin'), join(root, 'usr', 'bin')]
    if (windows) dirs.push(join(windows, 'System32'))
    const settings = {
      cwd: root, windowsHide: true, shell: false, timeout: 2500, maxBuffer: 8192, signal,
      env: {
        ...(windows && { SystemRoot: windows, windir: windows }),
        PATH: dirs.join(';'), LC_ALL: 'C', HOME: root, USERPROFILE: root,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL',
      },
    }
    failure = { ok: false, source, reason: 'Git for Windows 版本或 Git Bash 运行环境验证失败，已停止使用该候选。' }
    try {
      const gitVersion = (await execute(join(root, 'cmd', 'git.exe'), ['--version'], settings)).stdout.trim()
      signal?.throwIfAborted()
      if (!/^git version \d[\w.-]*\.windows(?:[.-][\w.-]+)?$/i.test(gitVersion) ||
          gitBashFingerprint(root) !== candidate.fingerprint) continue
      const uname = (await execute(path, ['--noprofile', '--norc', '-c', 'exec /usr/bin/uname.exe -s'], settings)).stdout.trim()
      signal?.throwIfAborted()
      if (/^MINGW(?:32|64|ARM64)_NT-[\w.-]+$/i.test(uname) &&
          gitBashFingerprint(root) === candidate.fingerprint) {
        return { ...candidate, verified: true, gitVersion, uname }
      }
    } catch { signal?.throwIfAborted() }
  }
  return failure ?? unavailable(options)
}
