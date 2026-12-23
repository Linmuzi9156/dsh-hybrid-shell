import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { localInstallers } from './local-installers.mjs'
import { cleanScratch } from '../scripts/check-scratch.mjs'

test('日志联接可重复建立与断开，只移除指向本项目的入口', async () => {
  const parent = realpathSync(tmpdir())
  const temp = mkdtempDisposableSync(join(parent, 'dsh-entry-'))
  try {
    const { linkLog, verifyLogSkill } = await localInstallers(temp.path)
    const dir = join(temp.path, 'skills', 'log-triage')
    for (let i = 0; i < 2; i++) linkLog(temp.path, '--install')
    assert.ok(lstatSync(dir).isSymbolicLink())
    verifyLogSkill(dir)
    for (let i = 0; i < 2; i++) linkLog(temp.path, '--remove')
    assert.ok(!existsSync(dir))
    verifyLogSkill()
    for (const name of ['custom', 'other']) {
      const home = join(temp.path, name)
      const skill = join(home, 'skills', 'log-triage')
      mkdirSync(dirname(skill), { recursive: true })
      if (name === 'custom') mkdirSync(skill)
      else symlinkSync(join(temp.path, 'custom'), skill, 'junction')
      for (const op of ['--install', '--remove']) assert.throws(() => linkLog(home, op), /保留已有/)
      assert.ok(existsSync(skill))
    }
  } finally {
    assert.equal(realpathSync(temp.path), temp.path)
    assert.equal(dirname(temp.path), parent)
    cleanScratch(temp, parent)
  }
})
