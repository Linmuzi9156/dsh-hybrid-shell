import assert from 'node:assert/strict'
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

// Called only by the parent Node process, never Electron. Check every real
// directory, reject external destinations and unlink internal fixture links
// before invoking the platform's recursive temporary-directory cleanup.
export function cleanScratch(scratch, parent) {
  const root = realpathSync.native(scratch.path)
  assert.equal(root, scratch.path)
  assert.equal(dirname(root), parent)
  const links = []
  function inspect(dir) {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      const stat = lstatSync(file)
      if (stat.isFile()) continue
      const resolved = realpathSync.native(file)
      const key = relative(root, resolved)
      assert.ok(key && key !== '..' && !key.startsWith('..' + sep) && !isAbsolute(key),
        '检测到指向临时目录之外的入口，停止清理。')
      if (stat.isSymbolicLink()) links.push(file)
      else {
        assert.ok(stat.isDirectory() && !relative(file, resolved))
        inspect(file)
      }
    }
  }
  inspect(root)
  for (const file of links) {
    assert.ok(lstatSync(file).isSymbolicLink())
    unlinkSync(file)
  }
  scratch.remove()
}
