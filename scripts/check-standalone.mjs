// Offline acceptance on ordinary copies. No desktop profile, credential
// service, real skill junctions, online model or tool selected by a model.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, parse, relative, resolve } from 'node:path'
import { staticGitBash } from '../hybrid-shell-preset/guard/git-bash.js'
import { root, snapshot } from './snapshot.mjs'
import { cleanScratch } from './check-scratch.mjs'
import { locateDesktop } from './doctor.mjs'
import { trustedPwsh, windowsPath } from './doctor-pwsh.mjs'

const args = process.argv.slice(2)
if (args[0] === '--workspace') {
  const detected = locateDesktop()
  if (!detected) {
    console.error('没有找到 DSH 桌面版。请先运行 DSH体检.cmd 核对安装位置。')
    process.exit(1)
  }
  args.unshift(detected)
}
const [exe, option, where, ...rest] = args
assert.ok(exe && !rest.length && (option === undefined || (option === '--workspace' && where)),
  '用法  node scripts/check-standalone.mjs "DeepSeek Harness.exe 的完整路径" [--workspace 现有项目目录]')
const desktop = realpathSync.native(resolve(exe))
assert.equal(basename(desktop), 'DeepSeek Harness.exe')
const node = join(dirname(desktop), 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe')
assert.ok(lstatSync(node).isFile(), '请核对 DSH 自带的 Node.js')
const git = where ? null : staticGitBash()
if (git) assert.ok(git.ok, git.reason)

const parent = realpathSync.native(tmpdir())
const scratch = mkdtempDisposableSync(join(parent, 'dsh-standalone-'))
try {
  const cwd = scratch.path
  const folders = ['hybrid-shell-preset', 'scripts']
  if (!where) folders.push('tests')
  for (const name of folders) {
    const source = join(root, name)
    assert.ok(lstatSync(source).isDirectory() && !relative(realpathSync.native(source), source))
    snapshot(source, join(cwd, name))
  }
  const user = join(cwd, 'home')
  const temp = join(cwd, 'temp')
  for (const folder of [user, temp]) mkdirSync(folder)
  // LocalAppData locates GitPortable. The shell runtime supplies its own rg.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|WINDIR|COMSPEC|SYSTEMDRIVE|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|LANG|LOCALAPPDATA)$/i.test(k)))
  const windows = process.env.SystemRoot
  const paths = [dirname(node), join(windows, 'System32'),
    windows, join(windows, 'System32/WindowsPowerShell/v1.0')]
  if (git) paths.push(join(git.root, 'cmd'), join(git.root, 'bin'))
  // Without the Store alias this isolated PATH can silently select Windows
  // PowerShell 5.1 instead of the desktop's PowerShell 7.
  const store = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft/WindowsApps/pwsh.exe')
  if (trustedPwsh(store) && windowsPath().split(';').some(p => !relative(p, dirname(store)))) {
    paths.push(dirname(store))
  }
  Object.assign(env, {
    HOME: user, USERPROFILE: user, APPDATA: user, DSH_HOME: join(cwd, 'hybrid-shell-preset'),
    TEMP: temp, TMP: temp, TMPDIR: temp, PATH: paths.join(delimiter),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0',
  })
  const run = (...args) => execFileSync(node, args, { cwd, env, windowsHide: true, stdio: 'inherit' })
  run('scripts/skill-manifest.mjs')
  if (where) {
    try {
      process.exitCode = probe(resolve(where), cwd, env)
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') console.error('找不到项目目录，请拖入一个现有的本地文件夹。')
      else if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) console.error('无法准备或清理临时目录。请核对目录权限，未提升权限。')
      else console.error('目录检测未完成。' + (e.code === 'ERR_ASSERTION' ? e.message : '请核对 DSH 安装和项目目录。'))
      process.exitCode = 1
    }
  } else {
    run('--test', 'tests/*.test.mjs')
    run('scripts/check-coding.mjs', desktop, '--shell', '--installed')
    console.log('通过：已用 DSH 自带 Node.js 和独立技能副本完成离线验证。')
  }
} finally {
  cleanScratch(scratch, parent)
}

// No shell command is run in the real project. Only its empty, disposable
// child can receive a workspace grant. Never retry in a wider mode.
function probe(target, copy, env) {
  assert.ok(/^[a-z]:[\\/]/i.test(target) && target !== parse(target).root &&
    lstatSync(target).isDirectory() && !relative(target, realpathSync.native(target)),
    '请选择真实的本机项目目录，不要选盘根、链接或网络目录')
  const base = realpathSync.native(target)
  console.log('检测目录 ' + base)
  const sample = mkdtempDisposableSync(join(base, '.dsh-check-'))
  try {
    assert.equal(realpathSync.native(sample.path), sample.path)
    const entry = join(copy, 'scripts/check-workspace.mjs')
    const output = execFileSync(desktop, ['--expose-internals', entry], {
      cwd: sample.path, encoding: 'utf8', timeout: 90000, windowsHide: true,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: env.HOME, DSH_CHECK_PROJECT: sample.path },
    })
    const line = output.split(/\r?\n/).find(s => s.startsWith('WORKSPACE_CHECK '))
    assert.ok(line, '未收到目录检测结果')
    const { read, edit, pwsh, explained } = JSON.parse(line.slice('WORKSPACE_CHECK '.length))
    console.log('已在所选目录的临时子目录中测试“只能修改项目文件”模式。')
    console.log('内置读取' + (read ? '正常' : '失败') + '，局部编辑' + (edit ? '正常' : '未通过') + '。')
    if (pwsh === 'workspace-grant') {
      console.log('Windows 拒绝为该目录初始化受限 PowerShell，命令未执行。保留当前权限。')
      if (!explained) console.log('本机宿主未展示插件的补充说明。')
    } else console.log('受限 PowerShell ' + (pwsh === 'ok' ? '正常。' : '未通过，请检查终端和沙箱。'))
    return !read || !edit || pwsh === 'error' ? 1 : pwsh === 'ok' ? 0 : 2
  } finally {
    cleanScratch(sample, base)
  }
}
