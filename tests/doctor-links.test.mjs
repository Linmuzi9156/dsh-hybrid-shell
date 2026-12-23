import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { checkLinks } from '../scripts/doctor-links.mjs'
import { checkLocalSkills } from '../scripts/doctor-desktop.mjs'
import { skillFiles } from '../scripts/link-skills.mjs'
import { installedFile } from '../hybrid-shell-preset/guard/skill-sync.js'

const plugin = '@local/dsh-hybrid-shell'
const logFiles = ['SKILL.md', 'scripts/log.mjs', 'scripts/progress.mjs', 'scripts/privacy.mjs', 'scripts/diagnostics.mjs']
const bridge = readFileSync(new URL('../hybrid-shell-preset/guard/session-bridge.mjs.template', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')

// Every link, including deliberately incorrect ones, stays inside this fixture.
function fixture(t, { mode = 'linked', omit = '' } = {}) {
  const parent = realpathSync(tmpdir())
  const temp = mkdtempDisposableSync(join(parent, 'dsh-links-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(temp.path)), parent)
    assert.equal(realpathSync(temp.path), temp.path)
    temp.remove()
  })
  const bundle = join(temp.path, '新 位置', 'hybrid-shell-preset')
  const home = join(temp.path, '.dsh')
  const profile = join(home, 'profiles', 'desktop')
  const manifest = join(profile, 'package.json')
  const old = join(temp.path, '旧位置')
  const guide = 'win-native-boundaries'
  const pluginLink = join(profile, 'node_modules', plugin)
  const skillLink = join(home, 'skills', guide)
  const logLink = join(home, 'skills', 'log-triage')
  const log = join(bundle, 'skills', 'log-triage')
  const write = (file, content) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const register = (path = relative(profile, bundle), bundles = [plugin]) => {
    write(manifest, JSON.stringify({ dsh: { profile: { bundles } }, dependencies: { [plugin]: 'link:' + path } }))
  }
  register()
  for (const file of ['cordis.patch.yml', 'guard/index.js', 'guard/dialect.js', 'guard/file-observation.js',
    'guard/git-bash.js', 'guard/bash-executor.js', 'guard/host-compat.js', 'guard/tool-adapter.js', 'guard/paths.js',
    'guard/log-read.js', 'guard/log-preview.js', 'guard/log-privacy.js', 'guard/skill-runtime.js',
    'guard/skill-sync.js', 'guard/native/privacy.mjs', 'guard/native/diagnostics.mjs',
    'guard/session-bridge.mjs.template',
    'skills/' + guide + '/SKILL.md']) {
    if (file !== omit) write(join(bundle, file), file === 'guard/session-bridge.mjs.template' ? bridge : 'content')
  }
  write(join(bundle, 'package.json'), JSON.stringify({ name: plugin, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  const hashes = {}
  for (const file of logFiles) {
    const physical = installedFile('log-triage', file)
    if (omit !== 'skills/log-triage/' + physical) write(join(log, physical), 'content')
    hashes[file] = createHash('sha256').update('content').digest('hex')
  }
  if (omit !== 'skills/log-triage/scripts/privacy.mjs') write(join(log, 'scripts/privacy.mjs'), bridge)
  if (omit !== 'skills/log-triage/.sync.json') write(join(log, '.sync.json'), JSON.stringify(hashes))
  const extra = ['project-navigator', 'windows-shell-check'].map(name => {
    const folder = join(bundle, 'skills', name)
    const index = {}
    for (const file of skillFiles(name)) {
      const physical = installedFile(name, file)
      if (omit !== 'skills/' + name + '/' + physical) write(join(folder, physical), 'content')
      if (physical !== file && omit !== 'skills/' + name + '/' + file) write(join(folder, file), bridge)
      index[file] = createHash('sha256').update('content').digest('hex')
    }
    write(join(folder, '.sync.json'), JSON.stringify(index))
    return [join(home, 'skills', name), folder]
  })
  for (const [link, target] of [[pluginLink, bundle], [skillLink, join(bundle, 'skills', guide)], [logLink, log], ...extra]) {
    mkdirSync(dirname(link), { recursive: true })
    mkdirSync(target, { recursive: true })
    if (mode === 'missing') continue
    if (mode === 'copy') {
      write(join(link, '保留.txt'), 'old')
      continue
    }
    if (mode === 'wrong') write(join(old, '保留.txt'), 'old')
    symlinkSync(mode === 'linked' ? target : old, link, 'junction')
  }
  const run = () => Object.fromEntries(checkLinks({ bundle, home }).map(item => [item.id, item]))
  return { run, bundle, old, pluginLink, skillLink, logLink, manifest, register }
}

test('桌面配置中的相对路径和绝对路径都能匹配当前项目', t => {
  const { run, bundle, register } = fixture(t)
  for (const path of [undefined, bundle.split('\\').join('/'), process.platform === 'win32' ? bundle.toUpperCase() : bundle]) {
    register(path)
    const result = run()
    for (const id of ['profile', 'plugin', 'skill', 'log-skill', 'project-navigator', 'windows-shell-check']) {
      assert.equal(result[id].status, 'ok', result[id].detail)
    }
  }
})

test('独立技能检查只读本地文件，能检测遗留同步入口和会话模板变化', t => {
  const { bundle } = fixture(t, { mode: 'missing' })
  const check = (...rows) => checkLocalSkills(rows, bundle)
  assert.equal(check().status, 'ok')
  assert.equal(check({ id: 'hybrid-auto-sync', disabled: true }).status, 'ok')
  assert.equal(check({ id: 'hybrid-auto-sync' }).status, 'error')
  assert.equal(check({ name: './guard/auto-sync.js' }).status, 'error')
  const template = join(bundle, 'guard/session-bridge.mjs.template')
  writeFileSync(template, 'edited by user')
  assert.equal(check().status, 'error')
  assert.equal(readFileSync(template, 'utf8'), 'edited by user')
})

test('独立技能检查拒绝任一技能副本的意外修改，保留改动', t => {
  const { bundle } = fixture(t, { mode: 'missing' })
  for (const name of ['log-triage', 'project-navigator', 'windows-shell-check']) {
    const path = join(bundle, 'skills', name, 'SKILL.md')
    const previous = readFileSync(path)
    writeFileSync(path, 'independent edit')
    const result = checkLocalSkills([], bundle)
    assert.equal(result.status, 'error')
    assert.match(result.fix, /先备份.*node scripts\/doctor\.mjs/)
    assert.equal(readFileSync(path, 'utf8'), 'independent edit')
    writeFileSync(path, previous)
  }
  assert.equal(checkLocalSkills([], bundle).status, 'ok')
})

for (const [mode, expected] of [['missing', '找不到'], ['wrong', '指错了'], ['copy', '普通目录'], ['dangling', '链接已断开']]) {
  test(`插件和指南报告“${expected}”，不更改入口及已有文件`, t => {
    const { run, pluginLink, skillLink, logLink, old } = fixture(t, { mode })
    const result = run()
    for (const [id, link] of [['plugin', pluginLink], ['skill', skillLink], ['log-skill', logLink]]) {
      const { status, detail, fix } = result[id]
      assert.equal(status, 'error')
      assert.ok(detail.includes(expected), detail)
      assert.ok(detail.includes(link))
      assert.match(detail, /桌面版可能|助手可能/)
      assert.match(fix, /hybrid-shell-preset/)
      if (id === 'log-skill') assert.ok(fix.includes('node scripts/link-log.mjs --install'))
      if (mode === 'missing') assert.equal(existsSync(link), false)
      else if (mode === 'dangling') {
        assert.ok(lstatSync(link).isSymbolicLink())
        assert.equal(existsSync(old), false)
      } else {
        assert.equal(readFileSync(join(link, '保留.txt'), 'utf8'), 'old')
        if (mode === 'wrong') assert.equal(realpathSync(link), old)
      }
    }
  })
}

test('保护文件或指南缺失时，指向正确也不能判定为正常', t => {
  for (const [id, omit] of [['plugin', 'guard/file-observation.js'], ['plugin', 'guard/log-read.js'],
    ['plugin', 'guard/log-preview.js'], ['plugin', 'guard/log-privacy.js'],
    ['plugin', 'guard/native/privacy.mjs'], ['plugin', 'guard/native/diagnostics.mjs'],
    ['plugin', 'guard/skill-sync.js'],
    ['skill', 'skills/win-native-boundaries/SKILL.md']]) {
    const { run } = fixture(t, { omit })
    const item = run()[id]
    assert.equal(item.status, 'error')
    assert.ok(item.detail.includes(omit.split('/').at(-1)))
    assert.match(item.fix, /恢复/)
  }
})

test('导航和命令检查的独立模块缺失时体检会明确指出技能', t => {
  for (const [name, file] of [['project-navigator', 'privacy.mjs'], ['windows-shell-check', 'dialect.mjs']]) {
    const { run } = fixture(t, { omit: 'skills/' + name + '/scripts/' + file })
    const result = run()
    assert.equal(result[name].status, 'error')
    assert.match(result[name].fix, /先备份.*node scripts\/doctor\.mjs/)
    assert.equal(result['log-skill'].status, 'ok')
  }
})

test('日志技能需要本地指纹、核心和会话入口，校验失败不改写内容', t => {
  for (const file of ['.sync.json', ...logFiles, 'scripts/privacy-core.mjs']) {
    const { run, logLink } = fixture(t, { omit: 'skills/log-triage/' + file })
    assert.equal(run()['log-skill'].status, 'error', file)
    assert.ok(!existsSync(join(logLink, file)))
  }
  const { run, logLink } = fixture(t)
  for (const file of [...logFiles, 'scripts/privacy-core.mjs', '.sync.json']) {
    const path = join(logLink, file)
    const old = readFileSync(path)
    writeFileSync(path, 'modified')
    const item = run()['log-skill']
    assert.equal(item.status, 'error', file)
    assert.match(item.fix, /先备份.*node scripts\/doctor\.mjs/)
    assert.equal(readFileSync(path, 'utf8'), 'modified')
    writeFileSync(path, old)
  }
})

test('插件清单可以指定多个预设文件，遗漏本项目的预设时明确报告', t => {
  const { bundle, run } = fixture(t)
  const file = join(bundle, 'package.json')
  const setPatch = patch => writeFileSync(file, JSON.stringify({ name: plugin, dsh: { bundle: { patch } } }))
  setPatch(['cordis.patch.yml'])
  assert.equal(run().plugin.status, 'ok')
  setPatch(['other.patch.yml'])
  assert.equal(run().plugin.status, 'error')
  assert.match(run().plugin.detail, /预设文件路径/)
})

test('只修复了实际链接但安装记录仍指向旧目录时，报告重装风险', t => {
  const { run, old, register } = fixture(t)
  mkdirSync(old)
  register(old)
  const result = run()
  assert.equal(result.plugin.status, 'ok')
  assert.equal(result.profile.status, 'warn')
  assert.ok(result.profile.detail.includes(old))
  assert.match(result.profile.detail, /重装/)
})

test('插件未登记或桌面配置损坏时保留原文件，仍检查三处链接', t => {
  const { run, bundle, register, manifest } = fixture(t)
  register(bundle, [])
  assert.match(run().profile.detail, /未登记/)
  writeFileSync(manifest, 'invalid json')
  const result = run()
  assert.equal(result.profile.status, 'error')
  assert.equal(result.skill.status, 'ok')
  assert.equal(result['log-skill'].status, 'ok')
  assert.equal(result.plugin.status, 'ok')
  assert.equal(readFileSync(manifest, 'utf8'), 'invalid json')
})
