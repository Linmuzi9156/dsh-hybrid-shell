// Load the installer from a private ordinary copy. Its links can only point
// into this fixture, never back to the running plugin or developer checkout.
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { root, snapshot } from '../scripts/snapshot.mjs'

export async function localInstallers(parent) {
  const folder = join(parent, 'package')
  const scripts = join(folder, 'scripts')
  mkdirSync(scripts, { recursive: true })
  snapshot(join(root, 'hybrid-shell-preset'), join(folder, 'hybrid-shell-preset'))
  for (const file of ['link-log.mjs', 'link-skills.mjs']) {
    copyFileSync(join(root, 'scripts', file), join(scripts, file))
  }
  return {
    ...await import(pathToFileURL(join(scripts, 'link-skills.mjs')).href),
    ...await import(pathToFileURL(join(scripts, 'link-log.mjs')).href),
  }
}
