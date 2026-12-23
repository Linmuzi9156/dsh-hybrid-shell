import { spawnSync } from 'node:child_process'
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'

const root = realpathSync(process.cwd())
const blockedDirs = [
  '.git', '.hg', '.svn', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.codex', '.dsh',
  'node_modules', 'vendor', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.idea', '.vs', '.gradle', '.cache', '.next', '.nuxt', '.turbo', '.yarn', '.pnpm-store',
  'dist', 'build', 'target', 'coverage', 'out', 'obj', 'bin', 'Pods', 'DerivedData',
]
const secretNames = [
  '.env', '.env.*', '*.env', '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials',
  'id_rsa*', 'id_ed25519*', 'id_ecdsa*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks',
  'credentials', 'credentials.*', 'secrets', 'secrets.*', '*.kdbx', '*service-account*.json',
]
const artifacts = [
  '*.min.js', '*.min.css', '*.map', '*.bundle.js', '*.lock', 'package-lock.json',
  'pnpm-lock.yaml', '*.tsbuildinfo', '*.log', '*.log.*', '*.zip', '*.tar', '*.gz', '*.7z',
  '*.sqlite*', '*.db', '*.dll', '*.exe', '*.class', '*.jar', '*.pyc', '*.wasm', '*.bin',
  '*.jpg', '*.jpeg', '*.gif', '*.png', '*.webp', '*.ico', '*.pdf', '*.woff*', '*.mp4',
]
const ignored = [...blockedDirs, ...secretNames, ...artifacts]
const blocked = new RegExp('^(?:' + ignored.map(name => name.replaceAll('.', '\\.').replaceAll('*', '.*')).join('|') + ')$', 'i')
const portable = path => path.split(sep).join('/')
const withinRoot = path => {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function allowed(name) {
  return !/[\x00-\x1f\x7f:\\]/.test(name) && !name.split('/').some(p =>
    !p || p === '.' || p === '..' || blocked.test(p) || /[. ]$/.test(p))
}

// Resolve a user path without traversing links, junctions, or device paths.
// Reading a named file can bypass ignore patterns, never these hard exclusions.
export function checked(input, type = 'file') {
  if (!input || /[\x00-\x1f\x7f]/.test(input) || input.split(/[\\/]/).includes('..')) {
    throw new Error('请提供当前项目内的路径。')
  }
  const absolute = resolve(root, input)
  const name = portable(relative(root, absolute))
  if (!name && type !== 'file') return { name: '.', absolute: root }
  if (!withinRoot(absolute) || !allowed(name)) throw new Error('路径在项目外，或属于默认跳过的目录、凭据或产物。')
  let cursor = root
  let stat
  for (const part of name.split('/')) {
    cursor = join(cursor, part)
    stat = lstatSync(cursor)
    if (stat.isSymbolicLink()) throw new Error('跳过符号链接或目录连接。')
  }
  const valid = (type !== 'directory' && stat.isFile()) || (type !== 'file' && stat.isDirectory())
  if (!valid || !withinRoot(realpathSync(cursor))) {
    throw new Error('请检查项目内的文件或目录类型。')
  }
  return { name, absolute, stat }
}

// Find the actual executable outside the working tree. Never launch an rg
// from the repository or interpret a query as shell syntax.
export function executable(program) {
  for (const item of (process.env.PATH ?? '').split(delimiter)) {
    const dir = item.replace(/^"|"$/g, '')
    if (!isAbsolute(dir)) continue
    if (program === 'python' && /[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(dir)) continue
    try {
      const exe = realpathSync(join(dir, process.platform === 'win32' ? program + '.exe' : program))
      if (withinRoot(exe)) continue
      accessSync(exe, constants.X_OK)
      return exe
    } catch { /* try the next PATH entry */ }
  }
}

// For frequently used names, find declaration candidates before spending the
// per-file read budget. Only our own pattern is used; punctuation stays literal.
export function declarationCandidates(scope, needle) {
  if (!/^[$_\p{L}][$_\p{L}\p{N}]{0,127}$/u.test(needle)) return new Set()
  const id = needle.replaceAll('$', '\\$')
  const keyword = /\b(?:def|function\*?|func|fun|fn|class|struct|enum|interface|trait|type|var|let|const|module|namespace)\s+(?:\([^)]*\)\s+)?/
  const method = /(?:^|\s)/
  const pattern = keyword.source + id + /(?:\b|[\s({=:;]|$)/.source + '|' +
    method.source + id + /\s*(?:<[^>]+>)?\s*\([^);{}]*\)\s*(?:\{|:|=>)/.source
  return new Set(list(scope, pattern, false).files)
}

export function catalog(scope, literal) {
  return list(scope, literal, true)
}

const nativeSearch = '在允许范围内用 DSH 内置 glob 定位文件、grep 查内容。已知文件可用 find 词 --in 文件。'

// Only describe observed failures. Error objects may contain the entire
// query and local paths, so never echo their raw messages or arguments.
export function searchFailure({ error, status, signal }) {
  if (!error && !signal && [0, 1, 2].includes(status)) return
  switch (error?.code) {
    case 'EACCES':
    case 'EPERM':
      return '当前权限不允许启动搜索程序。保留权限，不要重复尝试。' + nativeSearch
    case 'ENOENT':
      return '找不到搜索程序 rg，请检查安装。' + nativeSearch
    case 'ETIMEDOUT':
      return '搜索超过 20 秒。请用 --in 缩小范围。'
    case 'ENOBUFS':
      return '搜索结果超出容量上限。请用 --in 缩小范围。'
    default:
      return '搜索程序未正常完成，不能据此判断没有匹配。' + nativeSearch
  }
}

function list(scope, query, literal) {
  const folder = checked(scope, query === undefined ? 'directory' : 'either')
  if (folder.stat?.isFile()) return { single: folder, files: [folder.name] }
  // Restricted Windows sessions cannot reliably capture a child process.
  // Do not start one, scan around it or guess which basename is unique.
  if (process.env.DSH_SHELL === '1' && process.env.DSH_HYBRID_SEARCH === 'native') {
    throw new Error('当前会话按受限模式处理，本次未扫描目录。' + nativeSearch)
  }
  const flags = ['--no-config', '--no-require-git', '--no-ignore-parent', '--no-follow',
    '--hidden', '--color', 'never', '--null', '--no-messages', '--threads', '2']
  for (const name of ignored) flags.push('--iglob', '!' + name)
  if (query !== undefined) {
    if (literal) flags.push('--fixed-strings')
    flags.push('--files-with-matches', '--ignore-case', '--max-filesize', '2M')
    for (const term of Array.isArray(query) ? query : [query]) flags.push('-e', term)
  } else flags.push('--files')
  flags.push('--', folder.name === '.' ? '.' : './' + folder.name)
  const rg = executable('rg')
  if (!rg) throw new Error('未找到可用的搜索程序 rg。' + nativeSearch)
  const result = spawnSync(rg, flags, {
    cwd: root, shell: false, windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 24 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const failure = searchFailure(result)
  if (failure) throw new Error(failure)
  const files = result.stdout.split('\0').map(p => portable(p).replace(/^\.\//, '')).filter(allowed)
  if (!files.length && result.status === 2) throw new Error('无法检索目录，请核对读取权限和 rg 版本。')
  return { files, partial: result.status === 2, folder: folder.name }
}

const manifest = /^(?:package\.json|pyproject\.toml|requirements\.txt|setup\.py|pom\.xml|build\.gradle(?:\.kts)?|cargo\.toml|go\.mod|composer\.json|gemfile|cmakelists\.txt|makefile|dockerfile|[^.]+\.(?:csproj|sln)|tsconfig\.json)$/i
const entry = /^(?:main|index|app|server|cli|__main__|program|lib|manage)\.[a-z0-9]+$/i
const testPath = /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?)(?:\/|$)|(?:^|\/)test_|[._-](?:test|spec)\.|test\.(?:java|kt|cs)$/i
const docs = /(?:^|\/)(?:docs?|examples?)\/|\.(?:mdx?|rst|txt)$/i
const source = /\.(?:[cm]?[jt]sx?|vue|svelte|pyi?|go|rs|java|kt|swift|h|c|cpp|hpp|cs|rb|php|dart|sql|sh|ps1|lua|scala|r)$/i
export function kind(name) {
  if (testPath.test(name)) return '测试'
  if (docs.test(name)) return '文档'
  if (manifest.test(basename(name))) return '配置'
  if (source.test(name)) return '源码'
  return '其他'
}

export function overview({ files, folder }) {
  const counts = new Map()
  const types = new Map()
  const picks = { '项目配置': [], '可能入口': [], '测试示例': [], '说明': [] }
  for (const name of files) {
    const local = folder === '.' ? name : name.slice(folder.length + 1)
    const area = local.includes('/') ? local.split('/')[0] + '/' : './'
    counts.set(area, (counts.get(area) ?? 0) + 1)
    const type = kind(name)
    types.set(type, (types.get(type) ?? 0) + 1)
    const leaf = basename(name)
    if (type === '配置') picks['项目配置'].push(name)
    else if (type === '测试') picks['测试示例'].push(name)
    else if (type === '源码' && entry.test(leaf)) picks['可能入口'].push(name)
    else if (/^(?:readme(?:\..+)?|agents\.md|contributing\.md)$/i.test(leaf)) picks['说明'].push(name)
  }
  const summary = [folder + '  ·  候选文件 ' + files.length + ' 个（仅统计路径）']
  const top = map => [...map].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  if (types.size) summary.push(top(types).map(([t, n]) => t + ' ' + n).join('，'))
  if (counts.size) {
    summary.push('目录  ' + top(counts).slice(0, 12).map(([p, n]) => p + ' ' + n).join('，') +
      (counts.size > 12 ? '，另有 ' + (counts.size - 12) + ' 项' : ''))
  }
  for (const [label, names] of Object.entries(picks)) {
    if (!names.length) continue
    names.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    summary.push(label + '  ' + names.slice(0, 5).join('，') + (names.length > 5 ? ' 等 ' + names.length + ' 个' : ''))
  }
  return summary
}
