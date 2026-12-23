import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../', import.meta.url))

export function snapshot(src, dest) {
  mkdirSync(dest, { recursive: true })
  for (const item of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, item.name)
    const to = join(dest, item.name)
    if (item.isDirectory()) snapshot(from, to)
    else {
      assert.ok(item.isFile() && !relative(realpathSync.native(from), from))
      copyFileSync(from, to)
    }
  }
}
