import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cleanScratch } from '../scripts/check-scratch.mjs'

const skill = name => fileURLToPath(new URL('../hybrid-shell-preset/skills/' + name, import.meta.url))
const nav = skill('project-navigator/scripts/project.mjs')
const log = skill('log-triage/scripts/log.mjs')
const secret = 'FakeSessionValueOnly'
const read = ['read', 'sample.ts']
const check = ['check', 'sample.ts']
const code = ['const token = "' + secret + '"',
  ...Array.from({ length: 10 }, (_, i) => 'export const score' + i + ' = ' + i)].join('\n')

function fixture(t) {
  const parent = realpathSync(tmpdir())
  const tmp = mkdtempDisposableSync(join(parent, 'dsh17-session-'))
  t.after(() => cleanScratch(tmp, parent))
  const cache = join(tmp.path, 'cache')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)))
  Object.assign(env, { TEMP: cache, TMP: cache, TMPDIR: cache, CODEX_THREAD_ID: 'thread-a',
    CODEX_SESSION_ID: 'thread-b', DSH_SHELL: '1', DSH_SESSION_ID: 'thread-a',
    DSH_PROFILE: 'desktop', DSH_HYBRID_CONTEXT: '1' })
  const dirs = [join(tmp.path, '项目 A'), join(tmp.path, '项目 B')]
  mkdirSync(cache)
  for (const dir of dirs) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'sample.ts'), code)
    writeFileSync(join(dir, 'out.log'), ('ERROR retry token=' + secret + '\n').repeat(12) +
      Array.from({ length: 8 }, (_, i) => 'ERROR failed batch ' + i + ' with missing data').join('\n'))
  }
  function run(script, args, vars = {}, cwd = dirs[0], status = 0) {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd, env: { ...env, ...vars }, windowsHide: true, encoding: 'utf8', timeout: 10000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, status)
    assert.ok(!(result.stdout + result.stderr).includes(secret))
    return status ? result.stderr : result.stdout
  }
  return { run, cache, dirs }
}

test('DSH 的两项技能在独立进程间复用，缺少路径提示也能工作，缓存只有指纹和时间', t => {
  const { run, cache } = fixture(t)
  for (const [tool, args] of [[nav, read], [log, ['out.log']]]) {
    const first = run(tool, args)
    assert.ok(first.includes('【已隐藏】'))
    assert.ok(run(tool, args).includes('--refresh'))
    assert.equal(run(tool, [...args, '--refresh']), first)
    assert.ok(run(tool, args, { CODEX_THREAD_ID: 'foreign' }).includes('--refresh'))
  }
  const entries = readdirSync(cache, { recursive: true }).filter(path => path.endsWith('.stamp'))
  assert.ok(entries.length)
  for (const path of entries) {
    assert.match(path, /[\\/][a-f0-9]{64}\.stamp$/)
    assert.match(readFileSync(join(cache, path), 'utf8'), /^\d{13} [a-f0-9]{64}$/)
  }
})

test('同名 Codex 会话、不同项目、不同 DSH 配置和不同真实会话不能互借版本或省略内容', t => {
  const { run, dirs } = fixture(t)
  const codex = { DSH_HYBRID_CONTEXT: undefined, DSH_SHELL: undefined, DSH_SESSION_ID: undefined, DSH_HYBRID_BIN: '' }
  const first = run(nav, read, codex)
  assert.ok(run(nav, read, codex).includes('--refresh'))
  assert.equal(run(nav, read), first)
  assert.ok(run(nav, [...check, '--session', 'thread-a']).includes('核对通过'))
  for (const [vars, cwd] of [[{ DSH_SESSION_ID: 'second' }, dirs[0]],
    [{ DSH_PROFILE: 'other' }, dirs[0]], [{}, dirs[1]]]) {
    assert.ok(run(nav, check, vars, cwd, 1).includes('没有读取'))
    assert.equal(run(nav, read, vars, cwd), first)
  }
  assert.equal(run(nav, [...read, '--session', 'explicit']), first)
  assert.equal(run(nav, [...read, '--session', 'explicit'], { DSH_SESSION_ID: 'second' }), first)
  assert.ok(run(nav, [...read, '--session', 'explicit']).includes('--refresh'))
})

test('DSH 会话失效或非混合模式时忽略继承来的 Codex 编号，不复用、不写入缓存', t => {
  const { run, cache } = fixture(t)
  for (const vars of [
    { DSH_SESSION_ID: undefined }, { DSH_SESSION_ID: ' ' }, { DSH_SESSION_ID: 'bad\ninput' },
    { DSH_SESSION_ID: 'x'.repeat(257) }, { DSH_HYBRID_CONTEXT: undefined }, { DSH_SHELL: undefined },
  ]) {
    for (const tool of [nav, log]) {
      const text = run(tool, tool === nav ? read : ['out.log'], vars)
      assert.ok(text.includes('【已隐藏】') && !text.includes('--refresh'))
    }
    assert.ok(run(nav, check, vars, undefined, 1).includes('缺少会话标识'))
  }
  assert.deepEqual(readdirSync(cache), [])
})

test('缓存位置不安全时仍能看完整的脱敏结果，版本核对不假装成功', t => {
  const { run, dirs } = fixture(t)
  const restricted = { TEMP: dirs[0], TMP: dirs[0], TMPDIR: dirs[0] }
  for (const [tool, args] of [[nav, read], [log, ['out.log']]]) {
    const first = run(tool, args, restricted)
    assert.ok(first.includes('【已隐藏】'))
    assert.equal(run(tool, args, restricted), first)
  }
  assert.ok(run(nav, check, restricted, undefined, 1).includes('临时目录'))
  assert.deepEqual(readdirSync(dirs[0]).sort(), ['out.log', 'sample.ts'])
})
