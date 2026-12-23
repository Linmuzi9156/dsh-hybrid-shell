import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanScratch } from '../scripts/check-scratch.mjs'
import { localInstallers } from './local-installers.mjs'

async function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const scratch = mkdtempDisposableSync(join(parent, 'dsh-links-'))
  t.after(() => cleanScratch(scratch, parent))
  const { allSkills } = await localInstallers(scratch.path)
  const home = join(scratch.path, '用户 自定义')
  const script = join(scratch.path, 'package/scripts/link-skills.mjs')
  const root = join(scratch.path, 'package/hybrid-shell-preset/skills')
  const link = name => join(home, 'skills', name)
  const run = action => spawnSync(process.execPath, [script, action, '--all'], {
    cwd: scratch.path, encoding: 'utf8', windowsHide: true, env: { ...process.env, DSH_HOME: home },
  })
  return { allSkills, root, link, run }
}

test('安装包支持自定义主目录，可重复连接并仅断开自己的四个技能入口', async t => {
  const { allSkills, root, link, run } = await fixture(t)
  assert.equal(allSkills.length, 4)
  for (const action of ['--install', '--install', '--remove', '--remove']) {
    const result = run(action)
    assert.equal(result.status, 0, result.stderr)
    for (const name of allSkills) {
      const expected = join(root, name)
      assert.ok(existsSync(join(expected, 'SKILL.md')))
      if (action === '--install') assert.equal(realpathSync.native(link(name)), expected)
      else assert.equal(existsSync(link(name)), false)
    }
  }
})

test('第四项已有用户目录时不创建其他链接，也不删除用户内容', async t => {
  const { allSkills, link, run } = await fixture(t)
  const guide = link('win-native-boundaries')
  mkdirSync(guide, { recursive: true })
  const file = join(guide, 'SKILL.md')
  writeFileSync(file, 'keep')
  for (const action of ['--install', '--remove']) {
    const result = run(action)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /保留已有/)
    assert.equal(readFileSync(file, 'utf8'), 'keep')
    for (const name of allSkills.slice(0, 3)) assert.equal(existsSync(link(name)), false)
  }
})
