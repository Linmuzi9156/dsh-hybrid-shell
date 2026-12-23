import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempDisposableSync,
  readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installedFiles, skillNames } from '../hybrid-shell-preset/guard/skill-sync.js'
import { cleanScratch } from '../scripts/check-scratch.mjs'

const preset = 'hybrid-shell-preset'
const cli = 'scripts/skill-manifest.mjs'
const log = 'log-triage'
const read = file => readFileSync(file, 'utf8')
const stamp = file => {
  const stat = lstatSync(file, { bigint: true })
  return [stat.ino, stat.mtimeNs, read(file)]
}

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const scratch = mkdtempDisposableSync(join(parent, 'dsh-manifest-'))
  t.after(() => cleanScratch(scratch, parent))
  const root = scratch.path
  function copy(file) {
    const src = fileURLToPath(new URL('../' + file, import.meta.url))
    assert.ok(lstatSync(src).isFile() && !relative(src, realpathSync.native(src)))
    const dest = join(root, file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(src, dest)
  }
  copy(cli)
  for (const path of ['package.json', 'guard/skill-sync.js', 'guard/session-bridge.mjs.template']) {
    copy(preset + '/' + path)
  }
  for (const name of skillNames) {
    for (const file of [...installedFiles(name), '.sync.json']) copy(preset + '/skills/' + name + '/' + file)
  }
  const dir = name => join(root, preset, 'skills', name)
  const manifest = name => join(dir(name), '.sync.json')
  const run = (args = [], options = []) => {
    const proc = spawnSync(process.execPath, [...options, join(root, cli), ...args],
      { cwd: root, encoding: 'utf8', timeout: 10000 })
    assert.ifError(proc.error)
    assert.ok([0, 1].includes(proc.status), proc.stderr)
    return proc
  }
  return { root, dir, manifest, run }
}

test('DSH 默认只读，显式记录只更新选中技能，隐私模块按逻辑路径登记', t => {
  const { dir, manifest, run } = fixture(t)
  const initial = skillNames.map(name => stamp(manifest(name)))
  const check = run()
  assert.equal(check.status, 0, check.stderr)
  for (const name of skillNames) assert.ok(check.stdout.includes(name))
  assert.equal(run(['--record', log]).status, 0)
  assert.deepEqual(skillNames.map(name => stamp(manifest(name))), initial)

  const core = join(dir(log), 'scripts/privacy-core.mjs')
  appendFileSync(core, '\n// local change\n')
  const other = 'windows-shell-check'
  appendFileSync(join(dir(other), 'SKILL.md'), '\nlocal change\n')
  assert.equal(run().status, 1)
  assert.deepEqual(skillNames.map(name => stamp(manifest(name))), initial)
  const result = run(['--record', log])
  assert.equal(result.status, 0, result.stderr)
  const expected = JSON.parse(initial[skillNames.indexOf(log)][2])
  expected['scripts/privacy.mjs'] = createHash('sha256').update(readFileSync(core)).digest('hex')
  assert.deepEqual(JSON.parse(read(manifest(log))), expected)
  assert.deepEqual(stamp(manifest(other)), initial[skillNames.indexOf(other)])
  assert.match(run().stderr, /windows-shell-check/)
  assert.equal(run(['--record', other]).status, 0)
  assert.equal(run().status, 0)
})

test('DSH 拒绝未知名称、越界路径、会话入口变化、清单异动和未完成的写入', t => {
  const { dir, manifest, run } = fixture(t)
  const index = manifest(log)
  const before = stamp(index)
  const record = ['--record', log]
  appendFileSync(join(dir(log), 'SKILL.md'), '\nchange\n')
  for (const name of ['unknown', '../log-triage', '.', 'toString']) {
    assert.equal(run(['--record', name]).status, 1)
  }
  const bridge = join(dir(log), 'scripts/privacy.mjs')
  const template = read(bridge)
  appendFileSync(bridge, '\n// changed\n')
  assert.match(run(record).stderr, /会话入口/)
  writeFileSync(bridge, template)
  const modules = join(dir(log), 'scripts')
  writeFileSync(join(modules, 'extra.mjs'), 'extra')
  assert.match(run(record).stderr, /目录内容/)
  renameSync(join(modules, 'extra.mjs'), index + '.pending')
  assert.match(run(record).stderr, /目录内容/)
  assert.equal(read(index + '.pending'), 'extra')
  assert.deepEqual(stamp(index), before)
  renameSync(index + '.pending', join(modules, 'marker'))
  const nav = 'project-navigator'
  const bad = JSON.stringify({ ...JSON.parse(read(manifest(nav))), '../outside': '0'.repeat(64) })
  writeFileSync(manifest(nav), bad)
  assert.match(run(['--record', nav]).stderr, /原清单/)
  assert.equal(read(manifest(nav)), bad)
})

test('DSH 拒绝非普通文件、硬链接及目录联接，所有目标都在同一临时副本', t => {
  const { root, dir, manifest, run } = fixture(t)
  const before = stamp(manifest(log))
  const skill = join(dir(log), 'SKILL.md')
  appendFileSync(skill, '\nchange\n')
  const copy = join(root, 'copy.md')
  renameSync(skill, copy)
  mkdirSync(skill)
  assert.match(run(['--record', log]).stderr, /异常路径/)
  renameSync(skill, join(root, 'empty'))
  linkSync(copy, skill)
  assert.match(run(['--record', log]).stderr, /异常路径/)
  const scripts = join(dir(log), 'scripts')
  const internal = join(root, 'local-modules')
  renameSync(scripts, internal)
  symlinkSync(internal, scripts, 'junction')
  assert.match(run(['--record', log]).stderr, /异常路径.*scripts/)
  assert.deepEqual(stamp(manifest(log)), before)
})

test('DSH 记录过程中检测到其他写入时保留对方的清单', t => {
  const { root, dir, manifest, run } = fixture(t)
  const index = manifest(log)
  const before = read(index)
  appendFileSync(join(dir(log), 'SKILL.md'), '\nchange\n')
  const hook = join(root, 'parallel-write.mjs')
  writeFileSync(hook, [
    "import fs from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'const sync = fs.fsyncSync',
    'fs.fsyncSync = fd => { sync(fd); fs.appendFileSync(' + JSON.stringify(index) + ', " ") }',
    'syncBuiltinESMExports()',
  ].join('\n'))
  const proc = run(['--record', log], ['--import', pathToFileURL(hook).href])
  assert.equal(proc.status, 1)
  assert.match(proc.stderr, /记录期间目标发生变化/)
  assert.equal(read(index), before + ' ')
  assert.equal(lstatSync(index + '.pending', { throwIfNoEntry: false }), undefined)
})
