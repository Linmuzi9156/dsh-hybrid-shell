import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { gitBashFingerprint, resolveGitBash, staticGitBash } from '../hybrid-shell-preset/guard/git-bash.js'

// No executable is launched in these tests. Probe calls are recorded even
// when they throw, so an unexpected attempt cannot silently pass a test.
const layout = ['bin/bash.exe', 'cmd/git.exe', 'usr/bin/bash.exe', 'usr/bin/uname.exe', 'usr/bin/msys-2.0.dll']
function fixture(t) {
  const parent = realpathSync(tmpdir())
  const dir = mkdtempDisposableSync(join(parent, 'git-discovery-'))
  t.after(() => {
    assert.equal(realpathSync(dir.path), dir.path)
    assert.equal(dirname(dir.path), parent)
    dir.remove()
  })
  const make = (subpath, omit) => {
    const root = join(dir.path, subpath)
    for (const file of layout) {
      if (omit === file) continue
      const path = join(root, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'fixture', { flag: 'wx' })
    }
    return root
  }
  return { dir: dir.path, make }
}

function probes({ version = 'git version 2.56.1.windows.2', uname = 'MINGW64_NT-10.0-26300', before } = {}) {
  const calls = []
  const run = async (file, args, options) => {
    calls.push({ file, args, options })
    before?.(calls.length)
    return { stdout: (file.endsWith('git.exe') ? version : uname) + '\r\n' }
  }
  return { run, calls }
}

test('优先选择本机常见的 GitPortable，跳过排在 PATH 前面的系统别名，不改变原环境', async t => {
  const { dir, make } = fixture(t)
  const alias = make('WindowsApps')
  const root = make('Programs/GitPortable')
  const env = Object.freeze({ LOCALAPPDATA: dir, PATH: join(alias, 'bin'), BASH_ENV: 'unused', GIT_EXEC_PATH: 'unused' })
  const options = { env, registryRoots: [] }
  const expected = join(root, 'bin/bash.exe')
  const found = staticGitBash(options)
  assert.equal(found.verified, false)
  assert.equal(found.source, 'default')
  assert.equal(found.path, expected)
  const { run, calls } = probes()
  const result = await resolveGitBash(options, run)
  assert.equal(result.ok && result.verified, true)
  assert.equal(result.path, expected)
  assert.equal(result.fingerprint, found.fingerprint)
  assert.deepEqual(calls.map(c => c.file), [join(root, 'cmd/git.exe'), expected])
  assert.deepEqual(calls[0].args, ['--version'])
  assert.deepEqual(calls[1].args, ['--noprofile', '--norc', '-c', 'exec /usr/bin/uname.exe -s'])
  for (const { options: opts } of calls) {
    assert.equal(opts.cwd, root)
    assert.equal(opts.windowsHide, true)
    assert.equal(opts.shell, false)
    assert.ok(opts.timeout > 0 && opts.timeout < 5000)
    assert.equal(opts.env.BASH_ENV, undefined)
    assert.equal(opts.env.GIT_EXEC_PATH, undefined)
    assert.ok(!opts.env.PATH.includes(alias))
  }
})

test('显式 Git Bash 优先并支持中文和空格，显式错误时绝不回退', async t => {
  const { dir, make } = fixture(t)
  make('Git')
  const configured = join(make('开发 工具/Portable Git'), 'bin/bash.exe')
  const options = { env: { ProgramFiles: dir }, configured: '"' + configured + '"' }
  assert.equal(staticGitBash(options).path, configured)
  const { run, calls } = probes()
  for (const path of [join(dir, 'missing/bin/bash.exe'), 'bin/bash.exe', 'C:bin\\bash.exe',
    '\\\\server\\share\\Git\\bin\\bash.exe', configured + ';x', join(dir, 'Git/usr/bin/bash.exe'), '   ']) {
    const failure = await resolveGitBash({ ...options, configured: path }, run)
    assert.equal(failure.ok, false)
    assert.equal(failure.source, 'configured')
  }
  assert.deepEqual(calls, [])
  const invalid = probes({ uname: 'Linux' })
  assert.equal((await resolveGitBash(options, invalid.run)).ok, false)
  assert.equal(invalid.calls.length, 2)
})

test('系统占位程序、普通 MSYS2 和 Cygwin 即使伪装成完整结构也不参与探测', async t => {
  const { make } = fixture(t)
  const { run, calls } = probes()
  for (const name of ['System32', 'WINDOWSAPPS', 'WSL', 'msys64', 'MSYS2', 'cygwin64']) {
    const root = make(name + '/Git')
    const options = { env: { PATH: join(root, 'bin') }, registryRoots: [root] }
    assert.equal((await resolveGitBash(options, run)).ok, false)
    assert.equal(staticGitBash({ configured: join(root, 'bin/bash.exe') }).ok, false)
  }
  assert.equal(calls.length, 0)
})

test('每项安装标记都必须齐全，目录联接和指向外部的子目录也不执行', async t => {
  const { dir, make } = fixture(t)
  const { run, calls } = probes()
  const roots = layout.map((file, i) => make('missing-' + i, file))
  const good = make('valid')
  const link = join(dir, 'alias')
  symlinkSync(good, link, 'junction')
  const linkedBin = make('partly-linked', 'bin/bash.exe')
  symlinkSync(join(good, 'bin'), join(linkedBin, 'bin'), 'junction')
  for (const root of [...roots, link, linkedBin]) {
    assert.equal(gitBashFingerprint(root), undefined)
    assert.equal((await resolveGitBash({ configured: join(root, 'bin/bash.exe') }, run)).ok, false)
  }
  assert.equal(calls.length, 0)
})

test('只在 PATH 中找到的未知安装根只给出定位建议，显式确认或安装记录可建立来源', async t => {
  const { make } = fixture(t)
  const root = make('unknown/Portable Git')
  const expected = join(root, 'bin/bash.exe')
  const { run, calls } = probes()
  for (const sub of ['bin', 'cmd', 'usr/bin']) {
    const options = { env: { Path: ';.;relative;"' + join(root, sub) + '"' }, registryRoots: [] }
    const result = await resolveGitBash(options, run)
    assert.equal(result.ok, false)
    assert.equal(result.path, expected)
    assert.equal(result.source, 'path')
    assert.match(result.reason, /显式指定/)
  }
  assert.equal(calls.length, 0)
  const allowed = await resolveGitBash({ env: {}, registryRoots: [root] }, run)
  assert.equal(allowed.source, 'registry')
  assert.equal(allowed.verified, true)
  assert.equal((await resolveGitBash({ configured: expected }, run)).verified, true)
})

test('Git 版本及 uname 必须同时通过，失败或超时不返回可执行路径', async t => {
  const { make } = fixture(t)
  const configured = join(make('Git'), 'bin/bash.exe')
  for (const [options, count] of [
    [{ version: 'git version 2.56.1' }, 1], [{ version: 'not.windows.1' }, 1],
    [{ uname: 'Linux' }, 2], [{ uname: 'MSYS_NT-10.0' }, 2],
    [{ before() { throw new Error('timeout') } }, 1],
  ]) {
    const { run, calls } = probes(options)
    const result = await resolveGitBash({ configured }, run)
    assert.equal(result.ok, false)
    assert.equal(result.path, undefined)
    assert.equal(calls.length, count)
  }
})

test('探测期间替换可执行文件会使指纹失效，取消后不启动下一个程序', async t => {
  const { make } = fixture(t)
  for (const step of [1, 2]) {
    const root = make('Git' + step)
    const configured = join(root, 'bin/bash.exe')
    const initial = gitBashFingerprint(root)
    const { run, calls } = probes({ before(n) { if (n === step) writeFileSync(configured, 'changed fixture') } })
    assert.equal((await resolveGitBash({ configured }, run)).ok, false)
    assert.notEqual(gitBashFingerprint(root), initial)
    assert.equal(calls.length, step)
  }
  const configured = join(make('aborted'), 'bin/bash.exe')
  const controller = new AbortController()
  const { run, calls } = probes({ before() { controller.abort() } })
  await assert.rejects(resolveGitBash({ configured, signal: controller.signal }, run), { name: 'AbortError' })
  await assert.rejects(resolveGitBash({ configured, signal: controller.signal }, run), { name: 'AbortError' })
  assert.equal(calls.length, 1)
})
