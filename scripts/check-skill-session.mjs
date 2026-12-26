// Two live DSH sessions, one disposable project. Each invocation gets a fresh
// restricted PowerShell process. Only the user's installed skills are read.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySkill } from './link-skills.mjs'

const quote = text => "'" + text.replaceAll("'", "''") + "'"
const marker = 'SyntheticSessionSecret001'
const mode = 'workspace-write'

export async function checkSkillSession({ ctx, load, mount, preset }, home) {
  assert.equal(process.cwd(), join(process.env.DSH_HOME, 'project'))
  const cwd = mkdtempSync(join(process.cwd(), 'session-check-'))
  const source = fileURLToPath(new URL('../hybrid-shell-preset/skills/', import.meta.url))
  function installed(name, entry) {
    const dir = join(home, 'skills', name)
    assert.equal(relative(realpathSync.native(dir), realpathSync.native(join(source, name))), '')
    verifySkill(dir, name)
    return 'node ' + quote(join(dir, 'scripts', entry)) + ' '
  }
  const nav = installed('project-navigator', 'project.mjs')
  const log = installed('log-triage', 'log.mjs') + 'build.log'
  const read = nav + 'read sample.ts 1 12'
  const check = nav + 'check sample.ts'
  const file = join(cwd, 'sample.ts')
  const code = ['const apiKey = "' + marker + '"',
    ...Array.from({ length: 12 }, (_, i) => 'const score' + i + ' = normalize(grades[' + i + '])'),
  ].join('\n') + '\n'
  const logFile = join(cwd, 'build.log')
  const body = Array.from({ length: 6 }, (_, i) =>
    'ERROR temporary failure for item-' + i + ' in src/jobs.ts:45 token=' + marker
  ).join('\n') + '\n'
  writeFileSync(file, code, { flag: 'wx' })
  writeFileSync(logFile, body, { flag: 'wx' })

  const llm = await load('dsh-llm')
  await mount(llm)
  class Offline extends llm.LlmAdapter {
    async *stream() { throw new Error('会话隔离测试不应调用模型') }
  }
  ctx.llm.registerAdapter(['offline'], new Offline())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handles = []
  async function session() {
    const handle = await ctx.agents.create({
      sessionId: 'isolation-' + randomUUID(), meta: { cwd, agentPreset: preset.id },
      agentOptions: { provider: 'offline', model: 'fixed' },
      setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
    })
    handles.push(handle)
    const { agent } = handle
    let id = 0
    return async (command, failure) => {
      assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, mode)
      const { results: [{ result }] } = await ctx.tools.execute({
        agent, signal: AbortSignal.timeout(25_000),
        calls: [{ id: 'isolation-' + ++id, name: 'pwsh', arguments: JSON.stringify({
          command: '$env:Path=$env:DSH_HYBRID_BIN; ' + command,
          description: 'Verify independent sessions on invented data',
        }) }],
      })
      assert.ok(!JSON.stringify(result).includes(marker), '受限会话结果出现虚构敏感值')
      assert.ok(!result.isError, '受限 PowerShell 调用失败')
      const { sandbox, exitCode, stdout, stderr } = result.value
      assert.equal(sandbox.mode, mode)
      assert.equal(exitCode, failure ? 1 : 0)
      if (failure) assert.ok((stdout.text + stderr.text).includes(failure), '缺少预期提示 ' + failure)
      return stdout.text
    }
  }

  try {
    const a = await session()
    const first = await a(read)
    const initial = await a(log)
    assert.ok(first.includes('【已隐藏】') && first.includes('12: const score10'))
    assert.ok(initial.includes('【已隐藏】') && initial.includes('src/jobs.ts:45'))
    for (const [command, full] of [[read, first], [log, initial]]) {
      const brief = await a(command)
      assert.ok(brief.includes('--refresh') && brief.length < full.length, '同一受限会话没有复用结果')
      assert.ok(await a(command + ' --refresh') === full, '强制重读应恢复完整脱敏内容')
    }
    assert.ok((await a(check)).includes('核对通过'))
    const b = await session()
    await b(check, '还没有读取')
    assert.ok(await b(read) === first, '新会话首次读取继承了其他会话的代码记录')
    assert.ok(await b(log) === initial, '新会话首次读取继承了其他会话的日志记录')
    assert.ok((await a(log)).includes('--refresh'), '第二个会话不应重置第一个会话的日志记录')

    // A student changes the unseen line. Only the session that rereads it
    // should obtain fresh evidence for a subsequent edit.
    const revised = code.replace('score11', 'grade11')
    writeFileSync(file, revised)
    await a(check, '修改或替换')
    assert.ok((await a(read + ' --refresh')).includes('有变化'))
    assert.ok((await a(check)).includes('核对通过'))
    await b(check, '修改或替换')
    assert.ok(readFileSync(file, 'utf8') === revised && readFileSync(logFile, 'utf8') === body)
    console.log('通过：受限会话自动复用代码和日志，强制重读仍脱敏。相同目录中的另一会话首次读取完整，版本核对彼此独立。')
    await a(nav + 'find score --file sample.ts', '本次未扫描目录')
    const wide = join(cwd, 'wide.tsv')
    writeFileSync(wide, 'x'.repeat(9000) + 'lateMatch\nok\n', { flag: 'wx' })
    assert.match(await a(nav + 'read wide.tsv:1:9001'), /未更新读取记录[\s\S]*lateMatch/)
    await a(nav + 'check wide.tsv', '还没有读取')
    assert.match(await a(nav + 'read wide.tsv 2 2'), /2: ok/)
    assert.match(await a(nav + 'check wide.tsv'), /核对通过/)
    await compareEdits(ctx, handles[0].agent, cwd, a, nav)
  } finally {
    for (const handle of handles.reverse()) await handle.dispose()
  }
}

// Count two fixed workflows, not autonomous model behavior. Script reads
// must never stand in for an observation by DSH's native filesystem.
async function compareEdits(ctx, agent, cwd, run, nav) {
  const original = 'export const pass = score => score > 60\n'
  const fixed = original.replace('> 60', '>= 60')
  const calls = []
  async function native(name, file_path, error) {
    const args = name === 'read' ? { file_path } : { file_path, old_string: '> 60', new_string: '>= 60' }
    calls.push(name)
    const { results: [{ result }] } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(15_000),
      calls: [{ id: 'edit-route-' + calls.length, name, arguments: JSON.stringify(args) }],
    })
    assert.equal(result.isError, !!error, result.error?.message)
    if (error) assert.equal(result.error?.info?.code, error)
    if (name === 'read') assert.ok(result.value.lines[0].text.includes('score > 60'))
  }
  for (const f of ['via-skill.ts', 'direct.ts']) writeFileSync(join(cwd, f), original, { flag: 'wx' })
  const script = async command => {
    calls.push('pwsh')
    return run(nav + command)
  }
  assert.match(await script("read via-skill.ts --find 'const pass'"), /score > 60/)
  assert.match(await script('check via-skill.ts'), /核对通过.*内置 read/)
  await native('edit', 'via-skill.ts', 'FS_NOT_OBSERVED')
  assert.equal(readFileSync(join(cwd, 'via-skill.ts'), 'utf8'), original)
  await native('read', 'via-skill.ts')
  await native('edit', 'via-skill.ts')
  const longer = calls.length
  await native('read', 'direct.ts')
  await native('edit', 'direct.ts')
  assert.deepEqual(calls, ['pwsh','pwsh','edit','read','edit','read','edit'])
  for (const f of ['via-skill.ts', 'direct.ts']) assert.equal(readFileSync(join(cwd, f), 'utf8'), fixed)
  console.log('通过：相同修改的两条固定路径分别调用工具 ' + longer + ' 次和 ' + (calls.length - longer) +
    ' 次。导航核对不能授权编辑，受限目录搜索提前给出提示。')
}
