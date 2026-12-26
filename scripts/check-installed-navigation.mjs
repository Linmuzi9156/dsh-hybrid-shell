// Exercise installed user skills through the desktop loop in a separate
// synthetic project. No shell command comes from a model or a skill response.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { offlineStep } from './dsh-fixture.mjs'
import { verifySkill } from './link-skills.mjs'

const quote = text => "'" + text.replaceAll("'", "''") + "'"
const marker = 'SyntheticNavPrivate001'
const nav = 'project-navigator'
const shell = 'windows-shell-check'

function sample(mode) {
  const cwd = join(process.cwd(), 'navigation ' + mode)
  mkdirSync(cwd)
  const lines = Array(100).fill('// placeholder')
  lines.splice(35, 4, 'const token = "' + marker + '"', 'export function buildReport(score) {',
    '  return score >= 60', '}')
  const files = {
    'package.json': '{"name":"practice"}',
    'src/index.ts': 'import {buildReport as score} from "./report"\nconsole.log(score(60))\n',
    'src/report.ts': lines.join('\r\n'),
    'tests/report.test.ts': 'import {buildReport as report} from "../src/report"\nassert.ok(report(60))\n',
    'src/unrelated.ts': 'export function calculateOther() {return 1}\n',
    'near.tsv': ['a'.repeat(12000), 'score column', 'b'.repeat(12000)].join('\r\n'),
    'row.tsv': 'a'.repeat(9000) + 'gradeTarget' + 'z'.repeat(3000),
    '.env': 'API_KEY=' + marker,
  }
  for (const [name, body] of Object.entries(files)) {
    const path = join(cwd, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body, { flag: 'wx' })
  }
  return { cwd, files }
}

export async function checkInstalledNavigation({ ctx, load, mount, preset }, home, mode) {
  assert.ok(['workspace-write', 'danger-full-access'].includes(mode))
  const full = mode === 'danger-full-access'
  const { cwd, files } = sample(mode)
  const skills = join(home, 'skills')
  const bundle = fileURLToPath(new URL('../hybrid-shell-preset/skills/', import.meta.url))
  for (const name of [nav, shell]) {
    const dir = join(skills, name)
    assert.equal(relative(realpathSync.native(dir), realpathSync.native(join(bundle, name))), '')
    verifySkill(dir, name)
  }
  const script = name => quote(join(skills, name, 'scripts', name === nav ? 'project.mjs' : 'check.mjs'))
  const rg = await (await load('dsh-util-ripgrep')).resolveRgPath()
  const node = join(dirname(process.execPath), 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe')
  // Drop the caller's PATH in every short-lived shell so neither Codex nor
  // a globally installed tool can make an incomplete DSH installation pass.
  const run = command => ({ name: 'pwsh', args: {
    command: '$env:Path=$env:DSH_HYBRID_BIN; ' + command,
    description: 'Check local tools on an invented sample',
  } })
  const literal = 'echo should-not-run > unexpected.txt | Select-Object -First 1'
  const project = arg => run('node ' + script(nav) + ' ' + arg)
  const byName = project("find 'return score' --file report.ts --context 0")
  const trace = project('trace src/index.ts buildReport')
  // Each session has a fixed plan. Windows workspace-write can deny Node's
  // child process, so its cross-file checks always use DSH's own tools.
  const crossFile = full
    ? [project('map'), byName, trace, project('files report'), project('find buildReport --context 1')]
    : [{ name: 'glob', args: { pattern: '**/*report*.ts' } },
      { name: 'grep', args: { pattern: 'buildReport', include: '*.ts' } }]
  const steps = [
    ...[nav, shell].map(name => ({ name: 'skill', args: { name } })),
    run('(Get-Command node.exe -CommandType Application).Source; (Get-Command rg.exe -CommandType Application).Source'),
    ...crossFile, project('find buildReport --in src/report.ts --context 1'),
    project('read src/report.ts'), project('read src/report.ts 36 38'),
    run(quote(literal) + ' | node ' + script(shell) + ' bash'),
  ]
  const extra = [
    project('read near.tsv:2'), project('find gradeTarget --in row.tsv'),
    project('read row.tsv:1:9001 --budget 800'),
    run(quote("rg -F grade 'src/*.ts'") + ' | node ' + script(shell) + ' pwsh'),
    { name: 'read', args: { file_path: 'row.tsv', offset: 1, limit: 1 } },
    { name: 'grep', args: { path: 'row.tsv', pattern: 'gradeTarget' } },
  ]
  steps.push(...extra)
  const llm = await load('dsh-llm')
  await mount(llm)
  const outputs = []
  let leaked = false
  class Inspector extends llm.LlmAdapter {
    async *stream(request) {
      leaked ||= JSON.stringify(request).includes(marker)
      const tools = request.messages.filter(m => m.role === 'tool')
      if (tools.length) outputs.push(tools.at(-1).content.map(block => block.text).join('\n'))
      yield* offlineStep(steps[outputs.length], outputs.length + 1, 'done')
    }
  }
  ctx.llm.registerAdapter(['offline'], new Inspector())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const calls = []
  ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'pwsh' && exec.parent === undefined) {
      calls.push([result.value?.sandbox?.mode, result.value?.exitCode])
    }
  })
  const handle = await ctx.agents.create({
    sessionId: 'user-navigation-' + mode, meta: { cwd, agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed-steps' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    assert.equal(ctx.sandboxPolicy.resolve({ session: handle.agent.session }).mode, mode)
    handle.agent.followup(llm.createUserMessage({
      content: [{ type: 'text', text: 'Inspect the sample project.' }], source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    assert.equal(leaked, false, '项目导航的模型请求中出现虚构敏感值')
    assert.equal(outputs.length, steps.length)
    for (const [i, name] of [nav, shell].entries()) {
      const base = outputs[i].match(/Base directory for this skill: (.+)/)?.[1]
      assert.ok(base && relative(base, join(skills, name)) === '', '未从用户目录加载 ' + name)
      assert.ok(outputs[i].includes('$env:Path="$env:DSH_HYBRID_BIN;'), '未提供本机技能启动指引 ' + name)
    }
    assert.equal(ctx.sandboxPolicy.resolve({ session: handle.agent.session }).mode, mode)
    const paths = outputs[2]
    const [names, find, local, outline, read, check] = outputs.slice(-6 - extra.length)
    const [near, match, part, advice, ...native] = outputs.slice(-extra.length)
    assert.ok(near.includes('2: score column') && near.length < 300)
    for (const answer of [match, part]) {
      assert.ok(answer.includes('row.tsv:1:9001') && answer.includes('gradeTarget') && answer.length < 800)
    }
    assert.match(part, /未更新读取记录/)
    assert.match(advice, /通配符.*-g.*未执行/)
    for (const answer of native) {
      assert.match(answer, /line truncated[\s\S]*project-navigator/)
      assert.ok(!answer.includes('gradeTarget'), '补读提示不得恢复内置工具截掉的内容')
    }
    for (const exe of [node, rg]) {
      assert.ok(paths.toLowerCase().includes(exe.toLowerCase()), '请核对混合模式的 DSH_HYBRID_BIN 及 ' + exe)
    }
    assert.deepEqual(calls, steps.filter(s => s.name === 'pwsh').map(() => [mode, 0]))
    if (full) {
      const map = outputs[3]
      const located = outputs[steps.indexOf(byName)]
      const traced = outputs[steps.indexOf(trace)]
      assert.ok(located.includes('src/report.ts:38') && located.includes('return score >= 60'))
      for (const site of ['src/index.ts:2', 'src/report.ts:37', 'tests/report.test.ts:2']) {
        assert.ok(traced.includes(site), '跨文件追踪缺少 ' + site)
      }
      assert.ok(!traced.includes('unrelated.ts'))
      assert.ok(['package.json', 'src/index.ts', 'tests/report.test.ts'].every(s => map.includes(s)))
      assert.ok(!map.includes('.env'))
      assert.ok(['src/report.ts:37', 'src/index.ts:1', 'tests/report.test.ts:1', '> 37: export function buildReport']
        .every(s => find.includes(s)))
    } else {
      const hits = find.replaceAll('\\', '/')
      assert.ok(['src/report.ts', 'src/index.ts', 'tests/report.test.ts', 'Line 37: export function buildReport']
        .every(s => hits.includes(s)))
    }
    assert.ok(['src/report.ts', 'tests/report.test.ts'].every(s => names.replaceAll('\\', '/').includes(s)))
    assert.ok(outline.includes('37: export function buildReport') && !outline.includes('placeholder'))
    assert.ok(local.includes('src/report.ts:37') && !local.includes('src/index.ts'))
    for (const text of full ? [find, local, read] : [local, read]) {
      assert.ok(text.includes('36: const token = "【已隐藏】"') && text.includes('38:   return score >= 60'))
    }
    assert.ok(check.includes('Bash') && check.includes('发现 PowerShell 写法') && check.includes('未执行'))
    assert.ok(!existsSync(join(cwd, 'unexpected.txt')))
    for (const [name, body] of Object.entries(files)) assert.equal(readFileSync(join(cwd, name), 'utf8'), body)
    console.log('通过：项目外发现项目导航和命令检查技能。' +
      (full ? '完全访问测试用 DSH 自带 Node.js、rg 完成概览、文件名定位和跨文件追踪。'
        : '受限测试用 DSH 原生 glob、grep 跨文件定位。') +
      '单文件搜索、提纲、长行定位和按列补读均通过，敏感值已隐藏，路径检查未执行待查命令。')
  } finally {
    await handle.dispose()
  }
}
