// Default is read-only. Never import skill code or accept paths from the CLI.
import { createHash } from 'node:crypto'
import {
  closeSync, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const bundle = fileURLToPath(new URL('../hybrid-shell-preset', import.meta.url))
const guard = join(bundle, 'guard')
const root = join(bundle, 'skills')
const index = '.sync.json'
const pending = index + '.pending'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function identity(path, directory = false) {
  const stat = lstatSync(path, { bigint: true })
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      relative(path, realpathSync.native(path))) throw new Error('拒绝链接或异常路径 ' + path)
  return [stat.dev, stat.ino, stat.birthtimeNs]
}

function read(path, max = 2 * 1024 * 1024) {
  const id = identity(path)
  const stat = lstatSync(path, { bigint: true })
  if (!stat.size || stat.size > max) throw new Error('文件为空或超限 ' + path)
  const bytes = readFileSync(path)
  return { bytes, stamp: [...id, stat.mtimeNs, stat.ctimeNs, hash(bytes)] }
}

function layout(dir, expected) {
  if (!isDeepStrictEqual(readdirSync(dir).sort(), expected.sort())) {
    throw new Error('目录内容与 DSH 技能清单不一致，请检查增减的文件或未完成的记录 ' + dir)
  }
}

async function main(args) {
  for (const path of [bundle, guard, root]) identity(path, true)
  const helper = join(guard, 'skill-sync.js')
  identity(helper)
  const { skillNames, skillFiles, installedFile, installedFiles, verifySkill } = await import(pathToFileURL(helper))
  const record = args.length === 2 && args[0] === '--record' && skillNames.includes(args[1])
  if (args.length && !record && !(args.length === 1 && args[0] === '--check')) {
    throw new Error('用法  node scripts/skill-manifest.mjs [--record ' + skillNames.join('|') + ']')
  }
  for (const name of record ? [args[1]] : skillNames) {
    const dir = join(root, name)
    const scripts = join(dir, 'scripts')
    const manifest = join(dir, index)
    const temp = join(dir, pending)
    const directories = () => [bundle, guard, root, dir, scripts].map(p => identity(p, true))

    function snapshot(writing = false) {
      const ids = directories()
      layout(dir, [index, 'SKILL.md', 'scripts', ...(writing ? [pending] : [])])
      layout(scripts, installedFiles(name).filter(p => p.startsWith('scripts/')).map(p => p.slice(8)))
      const files = skillFiles(name).sort()
      const sums = {}
      const stamps = []
      for (const file of files) {
        const physical = installedFile(name, file)
        if (physical !== file) {
          const template = read(join(guard, 'session-bridge.mjs.template'))
          const entry = read(join(dir, file))
          if (!entry.bytes.equals(Buffer.from(template.bytes.toString('utf8').replaceAll('\r\n', '\n')))) {
            throw new Error('会话入口与 DSH 模板不一致，停止记录 ' + name)
          }
          stamps.push(template.stamp, entry.stamp)
        }
        const data = read(join(dir, physical))
        stamps.push(data.stamp)
        sums[file] = data.stamp.at(-1)
      }
      const old = read(manifest, 8192)
      const saved = JSON.parse(old.bytes.toString('utf8'))
      if (!saved || !isDeepStrictEqual(Object.keys(saved).sort(), files) ||
          !files.every(f => typeof saved[f] === 'string' && /^[0-9a-f]{64}$/.test(saved[f]))) {
        throw new Error('原清单格式或文件名异常，停止记录 ' + name)
      }
      stamps.push(old.stamp)
      return { ids, stamps, sums, changed: files.filter(f => saved[f] !== sums[f]) }
    }

    const before = snapshot()
    if (!before.changed.length) {
      console.log(name + ' 本地指纹一致。')
      continue
    }
    const detail = name + ' ' + before.changed.join('、')
    if (!record) {
      console.error('指纹有变化 ' + detail)
      process.exitCode = 1
      continue
    }

    // An exclusive file in the same folder serializes cooperative writers.
    // Check all inputs again immediately before the atomic rename.
    const bytes = Buffer.from(JSON.stringify(before.sums, null, 2) + '\n')
    const fd = openSync(temp, 'wx', 0o600)
    let stat
    const mine = () => {
      try {
        return isDeepStrictEqual(before.ids, directories()) &&
          isDeepStrictEqual(identity(temp), [stat.dev, stat.ino, stat.birthtimeNs]) &&
          readFileSync(temp).equals(bytes)
      } catch { return false }
    }
    let committed = false
    try {
      try {
        stat = fstatSync(fd, { bigint: true })
        writeFileSync(fd, bytes)
        fsyncSync(fd)
      } finally { closeSync(fd) }
      if (!mine() || !isDeepStrictEqual(before, snapshot(true))) {
        throw new Error('记录期间目标发生变化，未替换清单。')
      }
      renameSync(temp, manifest)
      committed = true
      verifySkill(dir, name)
      console.log('已记录并复核 ' + detail)
    } finally {
      if (!committed && mine()) unlinkSync(temp)
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('DSH 技能指纹核对失败。' + error.message)
  process.exitCode = 1
})
