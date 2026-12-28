// Offline acceptance check for the Windows desktop build. Only the tool calls
// are scripted. The prompt, preset, file observations and tools come from DSH.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { offlineStep, withPreset } from './dsh-fixture.mjs'
import { checkLog } from './check-log.mjs'
import { checkPrivacy } from './check-privacy.mjs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkInstalledLog } from './check-installed-log.mjs'
import { checkInstalledNavigation } from './check-installed-navigation.mjs'
import { checkSkillSession } from './check-skill-session.mjs'
import { checkPaths } from './check-paths.mjs'
import { cleanScratch } from './check-scratch.mjs'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

const bundle = fileURLToPath(new URL('../hybrid-shell-preset/', import.meta.url))

if (process.versions.electron) {
  const project = process.cwd()
  assert.match(basename(process.env.DSH_HOME), /^dsh-course-[a-zA-Z0-9]{6}$/)
  assert.equal(project, join(process.env.DSH_HOME, 'project'))
  assert.deepEqual(readdirSync(project), [])
  if (process.argv.includes('--installed') || process.argv.includes('--preset-only')) {
    await withPreset({ project, bundle, full: true }, checkFullPreset)
  }
  if (!process.argv.includes('--preset-only')) await run(project, process.argv.includes('--shell'))
  if (process.argv.includes('--installed')) {
    const skillHome = process.env.DSH_CHECK_HOME
    await withPreset({ project, bundle, skillHome }, runtime => checkInstalledLog(runtime, skillHome))
    // Independent, fixed scenarios. Never escalate a failed navigation call.
    if (process.argv.includes('--shell')) {
      await withPreset({ project, bundle, skillHome, benchmark: true },
        runtime => checkInstalledNavigation(runtime, skillHome, 'danger-full-access'))
    }
    await withPreset({ project, bundle, skillHome },
      runtime => checkInstalledNavigation(runtime, skillHome, 'workspace-write'))
    await withPreset({ project, bundle, skillHome }, runtime => checkSkillSession(runtime, skillHome))
  }
} else {
  const [exe, ...flags] = process.argv.slice(2)
  if (!exe || exe.startsWith('--') || new Set(flags).size !== flags.length ||
      flags.some(flag => !['--shell', '--installed', '--preset-only'].includes(flag)) ||
      (flags.includes('--preset-only') && flags.length !== 1)) {
    console.error('用法  node scripts/check-coding.mjs "DeepSeek Harness.exe 的完整路径" [--shell] [--installed] 或 [--preset-only]')
    process.exit(2)
  }
  // Keep cleanup in the parent, including when the desktop runtime times out.
  const parent = realpathSync(tmpdir())
  const scratch = mkdtempDisposableSync(join(parent, 'dsh-course-'))
  try {
    const project = join(scratch.path, 'project')
    const temp = join(scratch.path, 'temp')
    mkdirSync(project)
    mkdirSync(temp)
    execFileSync(resolve(exe), ['--expose-internals', fileURLToPath(import.meta.url), ...flags], {
      cwd: project,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: scratch.path, TEMP: temp, TMP: temp,
        DSH_CHECK_NODE: process.execPath, DSH_CHECK_HOME: resolve(process.env.DSH_HOME || join(homedir(), '.dsh')) },
      stdio: 'inherit',
      windowsHide: true,
      // Each skill check starts a fresh restricted shell. Keep the per-call
      // deadlines, including during the longer multi-session acceptance run.
      timeout: flags.includes('--installed') ? 180_000 : 90_000,
    })
  } finally {
    cleanScratch(scratch, parent)
  }
}

// Registration can succeed while DSH marks a preset as broken. Check the
// whole tree, create a real session and complete a synthetic tool round.
async function checkFullPreset({ ctx, load, mount, preset }) {
  const item = await ctx.agentPresets.resolve(preset.id)
  assert.equal(item.id, 'hybrid')
  assert.ok(!item.broken, '完整混合预设加载失败 ' + item.broken)
  const llm = await load('dsh-llm')
  const cwd = join(process.cwd(), 'full-preset')
  mkdirSync(cwd)
  const file_path = 'sample.log'
  const sample = 'ERROR task.js:34 ENOENT\n'
  writeFileSync(join(cwd, file_path), sample, { flag: 'wx' })
  const seen = []
  class Inspector extends llm.LlmAdapter {
    async *stream(request) {
      seen.push({
        tools: request.tools.map(t => t.name),
        system: request.messages.filter(m => m.role === 'system').flatMap(m => m.content.map(b => b.text)).join('\n'),
        output: request.messages.filter(m => m.role === 'tool').flatMap(m => m.content.map(b => b.text)).join('\n'),
      })
      yield* offlineStep(seen.length === 1 ? { name: 'read', args: { file_path } } : undefined, seen.length, 'done')
    }
  }
  ctx.llm.registerAdapter(['offline'], new Inspector())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handle = await ctx.agents.create({
    sessionId: 'full-preset', meta: { cwd, agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed-steps' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    const { agent } = handle
    assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'hybrid')
    const prompt = await ctx.systemPrompt.assemble({ scope: agent, agent, signal: AbortSignal.timeout(10_000) })
    const progress = prompt.sections.filter(row => row.name === 'behavior:progress-updates' && !row.retire)
    assert.equal(progress.length, 1, '新会话应且仅应有一份进度指引')
    assert.ok(progress[0].text?.trim())
    agent.followup(llm.createUserMessage({
      content: [{type:'text',text:'Inspect sample.log.'}], source: { kind: 'user' },
    }))
    await agent.whenIdle()
    assert.equal(seen.length, 2, '新建混合会话未能完成离线工具回合')
    for (const name of ['read', 'edit', 'grep', 'pwsh', 'bash', 'skill', 'list_agents', 'send_message',
      'wait_agent', 'subagent', 'subagent_fork', 'list_subagent_models']) {
      assert.ok(seen[0].tools.includes(name), '完整混合会话缺少 ' + name)
    }
    assert.ok(!seen[0].tools.includes('workflow') && !seen[0].tools.includes('interrupt_agent'))
    assert.ok(seen[0].system.includes(progress[0].text.trim()))
    assert.ok(seen[1].output.includes('task.js:34 ENOENT'))
    assert.equal(readFileSync(join(cwd,file_path),'utf8'), sample)
    console.log('通过：完整混合预设可新建会话并完成离线读取，进度指引和子代理工具已加载。')
  } finally { await handle.dispose() }
}

async function run(project, checkShell) {
  await withPreset({ project, bundle }, async runtime => {
    const { ctx, version, load, registry, preset, control, splitStore } = runtime
    console.log('DSH', version)
    const session = await createSession(ctx, project, splitStore)
    const agent = { id: 'practice', session }
    const { createScope } = await load('dsh-scope')
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    await ctx.agentPresets.mount(agent.ctx, preset.id)
    const removeMockModel = ctx.systemPrompt.variable('model', () => 'offline')
    const prompt = await ctx.systemPrompt.assemble({ scope: agent, agent, signal: AbortSignal.timeout(10_000) })
    // The log check mounts the actual agent loop, which supplies this variable.
    await removeMockModel()
    const { renderPrompt } = await load('dsh-system-prompt')
    const rendered = renderPrompt(prompt)
    const prefix = preset.plugins.find(row => row.id === 'persona').config.prefix
    assert.ok(rendered.includes(prefix.replace('{{model}}', 'offline')))
    for (const marker of [
      'coursework', '`grep`', '`read`', '`edit`', '`write`', 'trusted DSH_HOME/skills',
      'reuse a current native `read`', 'Preserve user edits', 'Reread on conflicts',
      'Diagnose .log/.log.N via `read` (file_path only, omit offset/limit)', 'Report counts by scope', 'Check permissions including jobs',
      'Skip bundled skills for routine commands and log checks unless requested', '`grep` for gaps, ranges for context',
      'Use known paths directly', 'Stop when sufficient', 'Follow project rules',
      'only in `danger-full-access`', 'Never bypass denials or file checks', 'Never restore secrets',
    ]) assert.ok(prefix.includes(marker), `助手指引缺少 ${marker}`)
    assert.ok(prefix.length <= 800, '复核新增常驻说明是否可以移至按需指引')
    // These instructions already come from DSH. Check the actual assembled
    // prompt, not a duplicate in the Hybrid persona.
    for (const marker of ['DeepSeek Harness','Use the glob tool','Use the grep tool','offset and limit',
      'Read a file before editing','exit code: N']) assert.ok(rendered.includes(marker), '检查宿主指引 ' + marker)
    checkShellDescriptions(ctx, agent, prompt.tools)
    const tools = prompt.tools.map(tool => tool.name)
    for (const name of ['glob', 'grep', 'read', 'edit', 'write', 'pwsh']) assert.ok(tools.includes(name), name)
    assert.ok(!tools.includes('apply_patch'))
    console.log('通过：混合预设已加载学习和编程指引，文件工具可用。')

    let id = 0
    async function call(name, args, expectedError) {
      const { results } = await ctx.tools.execute({
        agent, signal: AbortSignal.timeout(25_000),
        calls: [{ id: String(++id), name, arguments: JSON.stringify(args) }],
      })
      const { result } = results[0]
      assert.equal(result.isError, !!expectedError, result.error?.message ?? `${name} 应拒绝并返回 ${expectedError}`)
      if (expectedError) assert.equal(result.error.info.code, expectedError)
      return result.value
    }
    await exercise(call)
    await checkPaths({ ctx, agent, project })

    // A bare control preset must still reach the host's original intent handlers.
    await registry.mount(agent.ctx, control.id)
    assert.equal(registry.composedPreset(agent.ctx), control.id)
    const target = await ctx.fs.resolve('notes.txt', { cwd: project })
    for (const event of ['fs/edit-intent', 'fs/write-intent', 'fs/delete-intent']) {
      const result = await ctx.waterfall(event, target, { agent }, () => 'unchanged')
      assert.equal(result, 'unchanged', event)
    }
    await call('read', { file_path: 'notes.txt' })
    await registry.mount(agent.ctx, preset.id)
    await call('edit', { file_path: 'notes.txt', old_string: '保留', new_string: '改写' }, 'FS_NOT_OBSERVED')
    assert.equal(readFileSync('notes.txt', 'utf8'), '保留这份笔记。\n')
    console.log('通过：对照预设沿用原有规则，切回混合模式后不能沿用对照预设的读取记录。')
    if (checkShell) {
      const { setSandboxMode } = await load('dsh-sandbox-policy')
      await exerciseShell(call, mode => {
        setSandboxMode(session, mode)
        assert.equal(ctx.sandboxPolicy.resolve({ session }).mode, mode)
      })
    }
    await scope.dispose()
    await checkLog(runtime)
  })
  await withPreset({ project, bundle }, checkPrivacy)
  if (checkShell) await withPreset({ project, bundle, jobs: true }, checkBackground)
}

// Check the model's actual view and the native definitions. An upstream
// change must stay visible until reviewed, including for background jobs.
function checkShellDescriptions(ctx, agent, tools, jobs = false) {
  for (const name of ['bash', 'pwsh', 'glob', 'grep']) {
    const projection = tools.find(t => t.name === name)
    const tool = ctx.tools.get(name, agent)
    assert.ok(projection && tool?.origin, name)
    assert.equal(projection.description, tool.description)
    assert.equal(tool.parameters, tool.origin.parameters)
    assert.deepEqual(projection.parameters, tool.origin.parameters)
    const shell = name === 'bash' || name === 'pwsh'
    if (shell) assert.equal(!!projection.parameters.properties.run_in_background, jobs)
    const updated = tool.origin.description + ' Additional policy warning.'
    const newer = adaptTool({ ...tool.origin, description: updated }, true)
    assert.equal(newer.description, updated, '宿主更新说明时必须保留新原文')
    if (tool.description === tool.origin.description) {
      console.warn(name + ' 使用宿主原文，请复核新版说明与输入开销。')
      continue
    }
    if (!shell) {
      assert.equal(tool.guidance, tool.origin.guidance)
      assert.match(tool.description, name === 'glob' ? /100 paths by modification time/ : /250 matching lines/)
      assert.ok(tool.description.length < tool.origin.description.length)
      continue
    }
    assert.ok(tool.description.length < tool.origin.description.length / 2)
    assert.match(tool.description, /resolved absolute targets/)
    assert.match(tool.description, /Never bypass/)
    assert.match(tool.description, name === 'bash' ? /Full access only/ : /ConstrainedLanguage/)
  }
}

// Use a live local agent so the official jobs registry tracks the owner.
// This check never submits a prompt to a provider.
async function checkBackground({ ctx, load, mount, preset }) {
  const llm = await load('dsh-llm')
  await mount(llm)
  class Offline extends llm.LlmAdapter {
    async *stream() { throw new Error('后台验证不应请求模型') }
  }
  ctx.llm.registerAdapter(['offline'], new Offline())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handle = await ctx.agents.create({
    sessionId: 'job-check', meta: { cwd: process.cwd(), agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    const { agent } = handle
    const { setSandboxMode } = await load('dsh-sandbox-policy')
    const prompt = await ctx.systemPrompt.assemble({ scope: agent, agent, signal: AbortSignal.timeout(10_000) })
    checkShellDescriptions(ctx, agent, prompt.tools, true)
    const run = id => ctx.tools.execute({
      agent, signal: AbortSignal.timeout(15_000),
      calls: [{ id, name: 'bash', arguments: JSON.stringify({
        command: 'printf job-ok', description: 'Check a local job', run_in_background: true,
      }) }],
    })
    setSandboxMode(agent.session, 'danger-full-access')
    const { results: [{ result }] } = await run('full')
    assert.equal(result.value?.kind, 'background', result.error?.message)
    const job = await ctx.jobs.wait(result.value.jobId, 10_000, agent.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.exitCode, 0)
    setSandboxMode(agent.session, 'read-only')
    const { results: [denied] } = await run('restricted')
    assert.equal(denied.result.error?.info?.code, 'SHELL_PERMISSION_DENIED')
    console.log('通过：完全访问时后台 Git Bash 任务正常完成，改为只读后不能启动新任务。')
    const { results: [{ result: pwsh }] } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(20000),
      calls: [{ id: 'pwsh-readonly', name: 'pwsh', arguments: JSON.stringify({
        command: "Write-Output '后台中文-63'", description: 'Read-only output check', run_in_background: true,
      }) }],
    })
    assert.equal(pwsh.value?.kind, 'background')
    const done = await ctx.jobs.wait(pwsh.value.jobId, 18000, agent.id)
    assert.equal(done.status, 'completed')
    assert.equal(done.exitCode, 0)
    const output = ctx.jobs.readAt(pwsh.value.jobId, 0, agent.id)
    assert.equal(output.chunks.map(row => row.text).join('').trim(), '后台中文-63')
    console.log('通过：只读 PowerShell 后台任务中文完整，仅返回用户命令输出。')
  } finally {
    await handle.dispose()
  }
}

async function exerciseShell(call, setMode) {
  const run = (name, command, error) => call(name, { command, description: '检查命令选择和会话权限' }, error)
  writeFileSync('commands.txt', 'Example Get-Service\n')
  // Change only this disposable session. Never retry a denied command with more access.
  setMode('danger-full-access')
  // This runs in the disposable child. An empty search directory rules out
  // accidentally invoking bare bash. The original environment is restored.
  const savedPath = process.env.PATH
  const dir = join(process.cwd(), 'Bash 目录')
  mkdirSync(dir)
  writeFileSync(join(dir, 'present.txt'), 'test', { flag: 'wx' })
  try {
    process.env.PATH = dir
    const probe = await call('bash', {
      command: 'test -f present.txt && /usr/bin/uname.exe -s',
      workdir: '/' + dir[0].toLowerCase() + dir.slice(2).replaceAll('\\', '/'),
      description: 'Validate the Git Bash program and working directory without a PATH candidate',
    })
    assert.equal(probe.exitCode, 0, probe.stderr.text)
    assert.match(probe.stdout.text, /^MINGW(?:32|64|ARM64)_NT-/)
    console.log('通过：临时进程 PATH 中没有 bash 时，仍能在中文和空格目录中运行已验证的 Git Bash。')
  } finally {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
  }
  const search = await run('bash', 'grep -F "Get-Service" commands.txt')
  assert.equal(search.exitCode, 0, search.stderr.text)
  assert.equal(search.stdout.text.trim(), 'Example Get-Service')
  const service = await run('pwsh', 'Get-Service -Name EventLog | Select-Object -ExpandProperty Name')
  assert.equal(service.exitCode, 0, service.stderr.text)
  assert.equal(service.stdout.text.trim(), 'EventLog')
  console.log('通过：Git Bash 找到含 Get-Service 的原文，PowerShell 查到 Windows 事件日志服务。')

  await run('bash', 'get-service EventLog', 'SHELL_ROUTING_MISMATCH')
  await run('pwsh', 'export DSH_EXERCISE=1', 'SHELL_ROUTING_MISMATCH')
  console.log('通过：两次选错命令工具均在执行前被拒绝。')

  setMode('read-only')
  await run('bash', 'echo test', 'SHELL_PERMISSION_DENIED')
  const git = await run('pwsh', 'git --version')
  assert.equal(git.sandbox.mode, 'read-only')
  assert.equal(git.exitCode, 0, git.stderr.text)
  assert.match(git.stdout.text, /git version/)
  assert.equal(git.stderr.text, '')
  await checkReadOnlyText(run)
  setMode('workspace-write')
  await run('bash', 'echo test', 'SHELL_PERMISSION_DENIED')
  console.log('通过：只读和只能改项目文件时均禁止 Bash，只读 PowerShell 可查看 Git 版本。')
}

async function checkReadOnlyText(run) {
  const sample = '练习 [中文] 42.txt'
  writeFileSync(sample, '中文文件-42\n', { flag: 'wx' })
  const plain = await run('pwsh', "Write-Output '一'; Get-Content -LiteralPath '" + sample + "' -Encoding UTF8")
  assert.equal(plain.sandbox.mode, 'read-only')
  assert.equal(plain.exitCode, 0)
  assert.equal(plain.stdout.text.trim().replaceAll('\r\n', '\n'), '一\n中文文件-42')
  assert.equal(plain.stderr.text, '')
  // CP936 also encodes this glyph as a valid UTF-8 sequence for a different
  // letter. Check each common spelling on its own, without any other output.
  writeFileSync('one.txt', '一\n', { flag: 'wx' })
  for (const command of ['gc -LiteralPath one.txt -Encoding UTF8', 'cat one.txt -Encoding UTF8',
    'type one.txt -Encoding UTF8', 'Get-Content -Encoding UTF8 one.txt | Where-Object { $_ }',
    "gc one.txt -Encoding UTF8 | ? { $_ -ne '' }"]) {
    const test = await run('pwsh', command)
    assert.equal(test.sandbox.mode, 'read-only')
    assert.equal(test.exitCode, 0)
    assert.equal(test.stderr.text, '')
    assert.equal(test.stdout.text.trim(), '一', command)
  }
  console.log('通过：只读模式的 gc、cat、type 和简单 Where-Object 管道均正确回显单字“一”。')
  const node = process.env.DSH_CHECK_NODE.replaceAll("'", "''")
  const mixed = await run('pwsh', `& '${node}' -e "console.log('中文脚本-52')"; Write-Output '中文终端-53'`)
  assert.equal(mixed.exitCode, 0)
  assert.equal(mixed.stdout.text.trim().replaceAll('\r\n', '\n'), '中文脚本-52\n中文终端-53')
  assert.equal(mixed.stderr.text, '')
  const error = await run('pwsh', "Write-Error '中文错误-43'; exit 9")
  assert.equal(error.exitCode, 9)
  assert.ok(error.stderr.text.includes('中文错误-43'))
  assert.doesNotMatch(error.stderr.text, /InvalidOperation|\uFFFD/)
  const denied = await run('pwsh', "Set-Content -LiteralPath '" + sample + "' -Value 'unexpected' -ErrorAction Stop")
  assert.equal(denied.sandbox.mode, 'read-only')
  assert.notEqual(denied.exitCode, 0)
  assert.equal(readFileSync(sample, 'utf8'), '中文文件-42\n')
  const large = await run('pwsh', "Write-Output ('中文' * 18000)")
  assert.equal(large.exitCode, 0)
  assert.ok(large.stdout.truncated)
  assert.ok(large.stdout.text.trim().endsWith('中文中文'))
  assert.doesNotMatch(large.stdout.text, /DSH-CP:|\uFFFD/)
  const spill = realpathSync.native(large.stdout.spillPath)
  assert.equal(dirname(dirname(spill)), realpathSync.native(tmpdir()))
  assert.match(basename(dirname(spill)), /^dsh-subprocess-/)
  assert.equal(readFileSync(spill, 'utf8').trimEnd(), '中文'.repeat(18000))
  console.log('通过：只读单字、中文路径、Node.js 与 PowerShell 分行回显、错误输出正常，长输出保留完整 UTF-8 文件，写入被拒且样本未改。')
}

async function createSession(ctx, project, splitStore) {
  if (!splitStore) return ctx.sessions.create('practice', { meta: { cwd: project } })
  // No sessionPersistence backend is mounted. This data stays in memory.
  const data = await ctx.sessionData.create('practice', { cwd: project })
  ctx.effect(() => () => data.close())
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.effect(() => detach)
  ctx.sessions.announce(session)
  return session
}

async function exercise(call) {
  const source = 'export function passed(score) {\n  return score > 60\n}\n'
  const student = '// 课堂笔记：60 分也算及格。\n' + source.replaceAll('score', 'points')
  const notes = '保留这份笔记。\n'
  const checks = `import assert from 'node:assert/strict'
const { passed } = await import('./' + process.argv[2])
assert.equal(passed(59), false)
assert.equal(passed(60), true, 'boundary-60')
assert.equal(passed(61), true)
console.log('59/60/61 OK')
`
  await call('write', { file_path: 'check.mjs', content: checks })
  assert.equal(readFileSync('check.mjs', 'utf8'), checks)
  writeFileSync('notes.txt', notes)
  const targets = ['normal.mjs', 'shared.mjs']
  for (const file of targets) writeFileSync(file, source)
  const files = readdirSync('.').sort()
  const listed = await call('glob', { pattern: '*.mjs' })
  const found = await call('grep', { pattern: 'return score > 60', include: '*.mjs' })
  assert.deepEqual(listed.paths.map(p => basename(p)).sort(), ['check.mjs', ...targets])
  assert.deepEqual(found.matches.map(m => basename(m.path)).sort(), targets)

  async function verify(file, fixed) {
    // DSH's bundled Node may not be on the desktop user's PATH.
    const node = process.env.DSH_CHECK_NODE.replaceAll("'", "''")
    const result = await call('pwsh', { description: 'Check the passing grade boundary', command: `& '${node}' check.mjs ${file}` })
    assert.equal(result.sandbox.mode, 'workspace-write')
    assert.equal(result.exitCode, fixed ? 0 : 1, result.stderr.text)
    if (fixed) assert.match(result.stdout.text, /59\/60\/61 OK/)
    else assert.match(result.stderr.text, /boundary-60/)
  }
  async function prepare(file_path) {
    const { lines } = await call('read', { file_path })
    const old_string = lines.find(line => line.text.includes(' > 60')).text
    return { file_path, old_string, new_string: old_string.replace(' > 60', ' >= 60') }
  }

  await call('edit', { file_path: 'normal.mjs', old_string: '> 60', new_string: '>= 60' }, 'FS_NOT_OBSERVED')
  await call('write', { file_path: 'normal.mjs', content: 'unexpected' }, 'FS_NOT_OBSERVED')
  assert.equal(readFileSync('normal.mjs', 'utf8'), source)
  for (const file of targets) {
    // First sandbox startup can change file metadata on Windows.
    await verify(file, false)
    let edit = await prepare(file)
    if (file === 'shared.mjs') {
      // Simulate a student saving the same file in their editor.
      writeFileSync(file, student)
      await call('edit', edit, 'FS_STALE_VERSION')
      await call('write', { file_path: file, content: source }, 'FS_STALE_VERSION')
      assert.equal(readFileSync(file, 'utf8'), student)
      edit = await prepare(file)
      assert.match(edit.old_string, /points/)
    }
    await call('edit', edit)
    await verify(file, true)
  }
  assert.equal(readFileSync('normal.mjs', 'utf8'), source.replace(' > 60', ' >= 60'))
  assert.equal(readFileSync('shared.mjs', 'utf8'), student.replace(' > 60', ' >= 60'))
  assert.equal(readFileSync('check.mjs', 'utf8'), checks)
  assert.equal(readFileSync('notes.txt', 'utf8'), notes)
  assert.deepEqual(readdirSync('.').sort(), files)
  console.log('通过：未读和过期的编辑均被拒绝。两份作业修复后均通过 59、60、61 分测试，批注、变量改名和无关文件保留。')
}
