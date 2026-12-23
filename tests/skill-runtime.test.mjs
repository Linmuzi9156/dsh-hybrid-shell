import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { runtimeEnvironment, skillBins } from '../hybrid-shell-preset/guard/skill-runtime.js'
import { localInstallers } from './local-installers.mjs'
import { cleanScratch } from '../scripts/check-scratch.mjs'

function tempHome(t) {
  const parent = realpathSync(tmpdir())
  const dir = mkdtempDisposableSync(join(parent, 'dsh-runtime-'))
  t.after(() => {
    assert.equal(realpathSync(dir.path), dir.path)
    assert.equal(dirname(dir.path), parent)
    cleanScratch(dir, parent)
  })
  return dir.path
}

test('三个用户技能可重复安装，只断开指定入口，保留旧日志技能和源文件', async t => {
  const home = tempHome(t)
  const { linkSkills, skillNames, verifySkill } = await localInstallers(home)
  const location = name => join(home, 'skills', name)
  for (let i = 0; i < 2; i++) linkSkills(home, '--install')
  for (const name of skillNames) verifySkill(location(name), name)
  assert.throws(() => linkSkills(home, '--remove'), /指定/)
  assert.throws(() => linkSkills(home, '--remove', ['..']), /未知/)
  linkSkills(home, '--remove', ['project-navigator', 'windows-shell-check'])
  assert.ok(!existsSync(location('project-navigator')))
  assert.ok(!existsSync(location('windows-shell-check')))
  verifySkill(location('log-triage'), 'log-triage')
  linkSkills(home, '--install')
  for (const name of skillNames) verifySkill(location(name), name)
  linkSkills(home, '--remove', skillNames)
})

test('最后一项与已有安装冲突时首项也不改动', async t => {
  const home = tempHome(t)
  const { linkSkills } = await localInstallers(home)
  const folder = join(home, 'skills', 'windows-shell-check')
  mkdirSync(folder, { recursive: true })
  const user = join(folder, 'SKILL.md')
  writeFileSync(user, 'user content')
  assert.throws(() => linkSkills(home, '--install'), /保留已有/)
  assert.ok(!existsSync(join(home, 'skills', 'log-triage')))
  assert.ok(!existsSync(join(home, 'skills', 'project-navigator')))
  assert.equal(readFileSync(user, 'utf8'), 'user content')
})

test('技能环境只提供确实存在的两个程序目录，不接受相对路径和分号拼接', t => {
  const dir = tempHome(t)
  const node = join(dir, 'Node 空格', 'node.exe')
  const rg = join(dir, 'search', 'rg.exe')
  const other = join(dir, 'test;other', 'rg.exe')
  for (const path of [node, rg, other]) {
    mkdirSync(dirname(path))
    writeFileSync(path, 'fixture')
  }
  assert.equal(skillBins(node, rg), dirname(node) + delimiter + dirname(rg))
  assert.equal(skillBins(node, 'rg.exe'), undefined)
  assert.equal(skillBins(node, join(dir, 'rg.exe')), undefined)
  assert.equal(skillBins(rg, node), undefined)
  assert.equal(skillBins(node, other), undefined)
})

test('只为本机混合模式提供路径，其他预设、远端、上下文缺失和未知权限入口不继承', () => {
  const original = process.env.PATH
  const presets = { composedPreset(ctx) { if (!ctx.id) throw new Error(); return ctx.id } }
  const resolve = runtimeEnvironment(presets, 'example')
  const agent = { ctx: { id: 'hybrid' } }
  assert.deepEqual(resolve({ agent }), { DSH_HYBRID_BIN: 'example' })
  for (const call of [{}, { agent, host: {} }, { agent: { ctx: {} } }, { agent: { ctx: { id: 'standard' } } }]) {
    assert.deepEqual(resolve(call), {})
  }
  assert.equal(process.env.PATH, original)
})

test('会话标记只提供给本机混合会话，不依赖是否找到自带 Node.js', () => {
  const agent = { ctx: {}, session: { header: { id: 'local-agent' } } }
  const env = runtimeEnvironment({ composedPreset: () => 'hybrid' }, undefined)
  assert.deepEqual(env({ agent }), { DSH_HYBRID_CONTEXT: '1' })
  for (const extra of [{ host: {} }, { environment: {} }, { parent: { host: {} } }, { parent: { environment: {} } }]) {
    assert.deepEqual(env({ agent, ...extra }), {})
  }
  assert.deepEqual(runtimeEnvironment({ composedPreset: () => 'standard' }, 'tools')({ agent }), {})
})

test('搜索建议每次重新查询当前会话权限，不能从调用参数获得更宽权限', () => {
  const agent = { ctx: { id: 'hybrid' }, session: { header: { id: 'student' } } }
  const presets = { composedPreset: ctx => ctx.id }
  const exec = { agent, arguments: { mode: 'danger-full-access' } }
  let mode
  const env = runtimeEnvironment(presets, 'local', session => {
    assert.equal(session, agent.session)
    return mode
  })
  for (mode of ['workspace-write', 'danger-full-access', 'read-only', 'unknown', undefined]) {
    assert.equal(env(exec).DSH_HYBRID_SEARCH, mode === 'danger-full-access' ? undefined : 'native')
    assert.equal(env(exec).DSH_HYBRID_CONTEXT, '1')
  }
  const unavailable = runtimeEnvironment(presets, 'local', () => { throw Error('no service') })
  assert.equal(unavailable(exec).DSH_HYBRID_SEARCH, 'native')
  assert.equal(unavailable({ agent: { ctx: agent.ctx } }).DSH_HYBRID_SEARCH, 'native')
  assert.deepEqual(unavailable({ ...exec, host: {} }), {})
  assert.deepEqual(unavailable({ ...exec, parent: { environment: {} } }), {})
  agent.ctx.id = 'standard'
  assert.deepEqual(env(exec), {})
})
