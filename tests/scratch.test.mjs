import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanScratch } from '../scripts/check-scratch.mjs'
import { copyAdapterPackage } from '../scripts/dsh-fixture.mjs'

test('隔离检查仅复制文件，清理副本后源程序仍完整', () => {
  const parent = realpathSync(tmpdir())
  const source = mkdtempDisposableSync(join(parent, 'hybrid-source-'))
  const scratch = mkdtempDisposableSync(join(parent, 'hybrid-copy-'))
  try {
    mkdirSync(join(source.path, 'guard'))
    const files = ['package.json', 'cordis.patch.yml', 'guard/fixture.js']
    for (const file of files) writeFileSync(join(source.path, file), 'source')
    const target = join(scratch.path, 'node_modules', '@local', 'dsh-hybrid-shell')
    copyAdapterPackage(source.path, target)
    assert.equal(realpathSync.native(target), target)
    writeFileSync(join(target, 'guard/fixture.js'), 'copy')
    cleanScratch(scratch, parent)
    for (const file of files) assert.equal(readFileSync(join(source.path, file), 'utf8'), 'source')
  } finally {
    if (existsSync(scratch.path)) cleanScratch(scratch, parent)
    cleanScratch(source, parent)
  }
})

test('检测到跨目录联接时禁止递归清理，解除链接后才能清理临时项目', () => {
  const parent = realpathSync(tmpdir())
  const temp = mkdtempDisposableSync(join(parent, 'hybrid-containment-'))
  const source = join(temp.path, 'outside')
  mkdirSync(source)
  writeFileSync(join(source, 'keep'), 'preserve')
  const scratch = mkdtempDisposableSync(join(temp.path, 'inner-'))
  const junction = join(scratch.path, 'link')
  try {
    symlinkSync(source, junction, 'junction')
    assert.throws(() => cleanScratch(scratch, temp.path), /临时目录之外/)
    assert.equal(readFileSync(join(source, 'keep'), 'utf8'), 'preserve')
    assert.equal(realpathSync.native(junction), source)
    unlinkSync(junction)
    cleanScratch(scratch, temp.path)
    assert.equal(readFileSync(join(source, 'keep'), 'utf8'), 'preserve')
  } finally {
    cleanScratch(temp, parent)
  }
})
