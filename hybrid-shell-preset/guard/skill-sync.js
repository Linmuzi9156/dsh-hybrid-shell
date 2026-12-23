// Read-only inventory for the DSH bundle. Keep the original module path
// and the .sync.json fingerprints so existing installations work unchanged.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

const modules = {
  'log-triage': ['log', 'diagnostics', 'privacy', 'progress'],
  'project-navigator': ['project', 'catalog', 'source', 'privacy'],
  'windows-shell-check': ['check', 'dialect'],
}
export const skillNames = Object.freeze(Object.keys(modules))
export function skillFiles(name) {
  if (!Object.hasOwn(modules, name)) throw new Error('未知的技能名称')
  return ['SKILL.md', ...modules[name].map(id => 'scripts/' + id + '.mjs')]
}

// The two privacy modules have a DSH session entry in front of the local
// implementation. The fingerprint index uses the original logical names.
export function installedFile(name, file) {
  return (name === 'log-triage' || name === 'project-navigator') && file === 'scripts/privacy.mjs'
    ? 'scripts/privacy-core.mjs' : file
}

export function installedFiles(name) {
  const files = skillFiles(name)
  return [...new Set([...files, ...files.map(file => installedFile(name, file))])]
}

const bridge = new URL('./session-bridge.mjs.template', import.meta.url)

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const info = path => lstatSync(path, { throwIfNoEntry: false })
const sameKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

function directory(path) {
  if (!isAbsolute(path) || !info(path)?.isDirectory() || relative(realpathSync.native(path), path)) {
    throw new Error('目录不存在或包含意外链接')
  }
  return path
}

function read(path, max = 2 * 1024 * 1024) {
  const entry = info(path)
  if (!entry?.isFile() || !entry.size || entry.size > max) throw new Error('文件异常')
  return readFileSync(path)
}

function hashes(name, folder) {
  const index = JSON.parse(read(join(folder, '.sync.json'), 8192))
  if (!sameKeys(index, skillFiles(name))) throw new Error('技能文件清单有变化')
  return index
}

export function verifySkill(folder, name, template = bridge) {
  const index = hashes(name, folder)
  if (!info(join(folder, 'scripts'))?.isDirectory()) throw new Error('请检查技能目录内部的链接')
  for (const file of skillFiles(name)) {
    const physical = installedFile(name, file)
    if (physical !== file) {
      const expected = Buffer.from(read(template).toString('utf8').replaceAll('\r\n', '\n'))
      if (!read(join(folder, file)).equals(expected)) throw new Error('DSH 会话入口与模板不一致')
    }
    if (hash(read(join(folder, physical))) !== index[file]) throw new Error('技能文件有变化，请核对 DSH 本地指纹')
  }
}

// Validate the bundled files directly, without a user profile or a running
// desktop app. Check the actual bridge supplied by the inspected bundle.
export function verifyLocalSkills(bundle) {
  const root = directory(join(directory(bundle), 'skills'))
  const template = join(directory(join(bundle, 'guard')), 'session-bridge.mjs.template')
  for (const name of skillNames) {
    verifySkill(directory(join(root, name)), name, template)
  }
}
