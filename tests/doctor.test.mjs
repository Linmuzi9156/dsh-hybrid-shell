import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkShells, summarize } from '../scripts/doctor.mjs'
import { checkBashInstall, checkSettings, checkPresetModules } from '../scripts/doctor-desktop.mjs'
import { alignShells, compare, comparePresets, snapshot } from '../scripts/doctor-presets.mjs'

function temporary(t) {
  const parent = realpathSync(tmpdir())
  const scratch = mkdtempDisposableSync(join(parent, 'dsh-doctor-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(scratch.path)), parent)
    assert.equal(realpathSync(scratch.path), scratch.path)
    scratch.remove()
  })
  return scratch.path
}

function touch(file) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, 'placeholder')
}

test('旧版对照仍检查 PATH 首选项，不把 WindowsApps 判为通过', t => {
  const dir = temporary(t)
  const git = join(dir, 'Portable Git')
  for (const name of ['bin/bash.exe', 'usr/bin/bash.exe', 'cmd/git.exe', 'usr/bin/msys-2.0.dll']) touch(join(git, name))
  const alias = join(dir, 'WindowsApps')
  touch(join(alias, 'bash.exe'))
  const bash = PATH => checkShells({ PATH, SystemRoot: dir, ProgramFiles: dir })[0]
  const bin = join(git, 'bin')
  const wrong = bash(`${alias};${bin}`)
  assert.equal(wrong.status, 'error')
  assert.ok(wrong.detail.includes(alias))
  assert.ok(wrong.fix.includes(bin))
  assert.equal(bash(`"${bin}";${alias}`).status, 'ok')
  assert.equal(bash(join(git, 'usr/bin')).status, 'ok')
  assert.equal(bash(dir).status, 'error')
  touch(join(dir, 'bin/bash.exe'))
  assert.equal(bash(join(dir, 'bin')).status, 'error')
})

test('新版体检独立于 PATH 首选项，显式错误路径不会被其他候选顶替', t => {
  const dir = temporary(t)
  const base = join(dir, 'Programs', 'GitPortable')
  for (const file of ['cmd/git.exe', 'bin/bash.exe', 'usr/bin/bash.exe', 'usr/bin/msys-2.0.dll', 'usr/bin/uname.exe']) {
    touch(join(base, file))
  }
  const options = { env: { LOCALAPPDATA: dir, PATH: join(dir, 'WindowsApps') }, registryRoots: [] }
  assert.equal(checkBashInstall('', options).source, 'default')
  assert.equal(checkBashInstall(join(base, 'bin/bash.exe'), options).source, 'configured')
  assert.equal(checkBashInstall(join(dir, 'WindowsApps/bash.exe'), options).status, 'error')
})

test('PowerShell 按安装目录、PATH、系统自带版的顺序查找，不启动候选文件', t => {
  const dir = temporary(t)
  const env = { PATH: dir, SystemRoot: dir, ProgramFiles: dir }
  assert.equal(checkShells(env)[1].status, 'error')
  for (const file of ['System32/WindowsPowerShell/v1.0/powershell.exe', 'pwsh.exe', 'PowerShell/7/pwsh.exe']) {
    const path = join(dir, file)
    touch(path)
    assert.ok(checkShells(env)[1].detail.includes(path))
  }
})

test('新增、移除、嵌套配置变化和位置调整分别报告，忽略对象属性顺序', () => {
  const a = { id: 'a', config: { max: 2, enabled: true } }
  const b = { id: 'b', config: [{ id: 'sub', flag: false }] }
  const before = snapshot([a, b, { id: 'gone' }])
  const after = snapshot([
    { ...b, config: [{ id: 'sub', flag: true }] },
    { id: 'new' },
    { config: { enabled: true, max: 2 }, id: 'a' },
  ])
  assert.deepEqual(compare(before, after), { added: ['new'], removed: ['gone'], changed: ['b'], reordered: true })
  assert.equal(compare(before, snapshot([a, { id: 'new' }, b])).reordered, false)
})

test('已知定制保留，官方仅更改同一个定制项或仅升级版本也会提示复核', () => {
  const official = [{ id: 'tool-bash', name: 'shipped' }]
  const hybrid = [{ id: 'shell-bash', name: 'custom' }]
  const baseline = { version: '1', official: snapshot(official), custom: alignShells(snapshot(hybrid)) }
  const [stock, local] = comparePresets('1', official, hybrid, baseline)
  assert.equal(stock.status, 'ok')
  assert.equal(local.status, 'ok')
  assert.deepEqual(local.diff, { added: [], removed: [], changed: ['tool-bash'], reordered: false })
  assert.equal(comparePresets('2', official, hybrid, baseline)[0].status, 'warn')
  const [update, stillLocal] = comparePresets('1', [{ id: 'tool-bash', name: 'changed' }], hybrid, baseline)
  assert.equal(update.status, 'warn')
  assert.deepEqual(update.diff.changed, ['tool-bash'])
  assert.equal(stillLocal.status, 'ok')
  assert.equal(comparePresets('1', official, [{ id: 'shell-bash', name: 'other' }], baseline)[1].status, 'warn')
  assert.equal(hybrid[0].name, 'custom')
})

test('缺失、重复或含冲突 ID 的配置不能静默通过', () => {
  assert.throws(() => snapshot([]))
  assert.throws(() => snapshot([{}]))
  assert.throws(() => snapshot([{ id: 'tool' }, { id: 'tool' }]))
  assert.throws(() => alignShells(snapshot([{ id: 'shell-bash' }, { id: 'tool-bash' }])))
})

test('旧工作流组件即使藏在预设组里也必须报告，保留其他模式和用户路径的隔离', () => {
  const group = { group:true, name:'cordis:group', config:[
    { name:'@deepseek-ai/dsh-tool-subagent' }, { name:'@deepseek-ai/dsh-workflow-ptc' },
    { name:'@deepseek-ai/dsh-tool-workflow' },
  ] }
  const rows = [
    { id:'preset-other', config:{ plugins:[{name:'@deepseek-ai/dsh-other'}] } },
    { id:'preset-hybrid', config:{ plugins:[group, {name:'./user-file'}, {name:'@local/dsh-hybrid-shell/tools'}] } },
  ]
  const seen = []
  const check = () => checkPresetModules(rows, name => {
    seen.push(name)
    if (name.includes('workflow')) throw new Error('private path')
  })
  const failed = check()
  assert.equal(failed.status,'error')
  assert.match(failed.detail,/dsh-workflow-ptc/)
  assert.match(failed.detail,/dsh-tool-workflow/)
  assert.doesNotMatch(failed.detail,/private path/)
  assert.deepEqual(seen, group.config.map(r=>r.name))
  group.disabled = true
  rows[1].config.plugins.push({name:'@deepseek-ai/dsh-progress-updates'})
  assert.equal(check().status,'ok')
  group.disabled = {__jsExpr:'neverEvaluate()'}
  assert.equal(check().status,'warn')
  assert.equal(checkPresetModules([],()=>assert.fail()).status,'error')
})

test('新版混合预设与官方进度及子代理入口对齐，保留六处混合定制', () => {
  const read = name => readFileSync(new URL('../'+name,import.meta.url),'utf8')
  const yaml = read('hybrid-shell-preset/cordis.patch.yml')
  const baseline = JSON.parse(read('scripts/doctor-baseline.json'))
  const ids = [...yaml.matchAll(/^          - id: ([\w-]+)\s*$/gm)].map(m => m[1])
  assert.deepEqual(ids.map(id=>id.replace(/^shell-(bash|pwsh)$/,'tool-$1')),Object.keys(baseline.official))
  for (const id of ['progress-updates','tool-subagent-control','tool-subagent','tool-subagent-fork']) {
    assert.ok(ids.includes(id))
  }
  assert.doesNotMatch(yaml,/dsh-workflow-ptc|dsh-tool-workflow|workflowEngine|id: delegation/)
  assert.deepEqual(Object.keys(baseline.custom),['persona','tool-bash','tool-pwsh','tool-fs','tool-fs-search','tool-skill'])
})

function settings(t) {
  const bundle = join(temporary(t), 'hybrid-shell-preset')
  for (const file of ['index.js', 'file-observation.js', 'log-read.js', 'log-privacy.js', 'skill-runtime.js']) {
    touch(join(bundle, 'guard', file))
  }
  const guard = name => pathToFileURL(join(bundle, 'guard', name)).href
  const group = (id, exec, tool) => ({ id, group: true, isolate: { shell: true },
    config: [exec, tool].map(name => ({ name: '@deepseek-ai/dsh-' + name })) })
  const rows = [
    { id: 'agent-preset-registry', config: { selectedDefault: 'hybrid' } },
    { id: 'preset-hybrid', config: { id: 'hybrid', plugins: [
      group('shell-bash', 'bash-local', 'tool-bash'), group('shell-pwsh', 'pwsh-sandbox', 'tool-pwsh'),
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
      { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search' },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    ] } },
    { id: 'shell-routing-guard', name: guard('index.js') },
    { id: 'hybrid-file-observation', name: guard('file-observation.js') },
    { id: 'fs-observation-policy', disabled: true },
    { id: 'hybrid-log-preview', name: guard('log-read.js') },
    { id: 'hybrid-log-privacy', name: guard('log-privacy.js') },
    { id: 'hybrid-skill-runtime', name: guard('skill-runtime.js') },
  ]
  const check = (resolveModule = () => {}) => checkSettings(rows, bundle, resolveModule)
  return { rows, check }
}

test('桌面覆盖设置关闭保护或改掉工具隔离时报告错误，切换默认预设只提示', t => {
  const { rows, check } = settings(t)
  assert.deepEqual(check().map(item => item.status), ['ok', 'ok', 'ok', 'ok', 'ok'])
  rows[0].config.selectedDefault = 'standard'
  assert.equal(check()[0].status, 'warn')
  rows[1].disabled = true
  assert.equal(check()[0].status, 'error')
  rows[2].disabled = true
  assert.equal(check()[1].status, 'error')
  rows[2].disabled = false
  rows[2].config = { presetId: 'not-hybrid' }
  assert.equal(check()[1].status, 'error')
  delete rows[2].config
  rows[1].config.plugins[2].disabled = true
  assert.match(check()[1].detail, /文件工具不可用/)
  rows[1].config.plugins[0].isolate.shell = false
  assert.match(check()[1].detail, /shell-bash/)
})

test('日志预览缺失、停用或指向其他文件时单独提示，原有保护检查不受影响', t => {
  const { rows, check } = settings(t)
  const preview = rows.find(row => row.id === 'hybrid-log-preview')
  preview.disabled = true
  assert.deepEqual(check().map(item => item.status), ['ok', 'ok', 'warn', 'ok', 'ok'])
  preview.disabled = false
  preview.name = rows[2].name
  assert.equal(check()[2].status, 'warn')
  rows.splice(rows.indexOf(preview), 1)
  assert.equal(check()[2].status, 'warn')
  assert.match(check()[3].detail, /指定行号读取时仍隐藏/)
})

test('日志脱敏缺失、停用或指错路径必须报错，其他配置正常也不能掩盖', t => {
  const { rows, check } = settings(t)
  const privacy = rows.find(row => row.id === 'hybrid-log-privacy')
  privacy.disabled = true
  assert.deepEqual(check().map(item => item.status), ['ok', 'ok', 'ok', 'error', 'ok'])
  assert.match(check()[3].fix, /hybrid-log-privacy/)
  privacy.disabled = false
  privacy.name = rows.find(row => row.id === 'hybrid-log-preview').name
  assert.equal(check()[3].status, 'error')
  rows.splice(rows.indexOf(privacy), 1)
  assert.equal(check()[3].status, 'error')
})

test('停用技能发现、用户目录、运行环境或桌面依赖时提示异常', t => {
  const { rows, check } = settings(t)
  const sources = rows[1].config.plugins.find(row => row.id === 'skill-filesystem')
  sources.config = { includeDefaultRoots: false }
  assert.equal(check()[4].status, 'error')
  delete sources.config
  for (const item of [sources, rows[1].config.plugins.find(row => row.id === 'tool-skill'), rows.at(-1)]) {
    item.disabled = true
    assert.equal(check()[4].status, 'error')
    item.disabled = false
  }
  assert.equal(check(name => { if (name.endsWith('util-ripgrep')) throw new Error() })[4].status, 'error')
  assert.equal(check()[4].status, 'ok')
})

test('停用或替换任一原生文件工具时不声称脱敏正常', t => {
  const { rows, check } = settings(t)
  for (const [id, name] of [['tool-fs', 'read'], ['tool-fs-search', 'grep']]) {
    const item = rows[1].config.plugins.find(row => row.id === id)
    const original = item.name
    item.disabled = true
    assert.equal(check()[3].status, 'error')
    assert.ok(check()[3].detail.includes(name))
    item.disabled = false
    item.name = 'custom'
    assert.equal(check()[3].status, 'error')
    item.name = original
    const result = check(mod => { if (mod === item.name) throw new Error('missing') })
    assert.equal(result[3].status, 'error')
  }
  rows[1].config.plugins.find(row => row.id === 'tool-fs').config = { read: false }
  assert.equal(check()[3].status, 'error')
  assert.match(check()[3].detail, /read 不可用/)
})

test('自带文件保护开关变化需要复核，组件缺失或保护脚本指错要报错', t => {
  const { rows, check } = settings(t)
  rows[4].disabled = false
  assert.equal(check()[1].status, 'warn')
  const result = check(name => {
    if (name.endsWith('fs-observation-policy')) throw new Error('not installed')
  })
  assert.equal(result[1].status, 'error')
  rows[3].name = rows[2].name
  assert.match(check()[1].detail, /文件保护未正确连接/)
})

test('退出码区分通过、需核对和异常，异常优先级最高', () => {
  const warn = { status: 'warn' }
  assert.equal(summarize([{ status: 'ok' }]).exitCode, 0)
  assert.equal(summarize([warn]).exitCode, 2)
  assert.equal(summarize([warn, { status: 'error' }]).exitCode, 1)
})

test('命令行在全新目录中报告缺失，不创建配置或修复目录', t => {
  const dir = temporary(t)
  const script = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, join(dir, 'DeepSeek Harness.exe'), '--json'], {
    cwd: dir, env: { ...process.env, DSH_HOME: join(dir, '.dsh') }, encoding: 'utf8', windowsHide: true,
  })
  assert.equal(result.status, 1, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.exitCode, 1)
  for (const id of ['desktop', 'plugin', 'skill', 'log-skill', 'profile']) {
    const item = report.checks.find(check => check.id === id)
    assert.equal(item.status, 'error')
    assert.ok(item.fix)
  }
  assert.deepEqual(readdirSync(dir), [])
})
