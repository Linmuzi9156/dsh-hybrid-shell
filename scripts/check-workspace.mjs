// Private offline worker. The launcher supplies an empty workspace and a
// separate disposable profile. Never mount a model service with an account.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withPreset } from './dsh-fixture.mjs'

const project = process.cwd()
const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
assert.ok(process.versions.electron)
assert.match(basename(root), /^dsh-standalone-[a-zA-Z0-9]{6}$/)
assert.equal(process.env.DSH_HOME, join(root, 'home'))
assert.equal(realpathSync.native(project), process.env.DSH_CHECK_PROJECT)
assert.match(basename(project), /^\.dsh-check-[a-zA-Z0-9]{6}$/)
assert.deepEqual(readdirSync(project), [])

const bundle = join(root, 'hybrid-shell-preset')
const checks = await withPreset({ project, bundle }, async ({ ctx, preset, load, mount }) => {
  const llm = await load('dsh-llm')
  await mount(llm)
  class Offline extends llm.LlmAdapter {
    async *stream() { throw new Error('仅允许离线检测') }
  }
  ctx.llm.registerAdapter(['offline'], new Offline())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handle = await ctx.agents.create({
    sessionId: 'workspace-check', meta: { cwd: project, agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    const { agent } = handle
    const file = 'sample.txt'
    writeFileSync(file, 'before\n', { flag: 'wx' })
    const call = async (name, args) => {
      assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write')
      const { results: [{ result }] } = await ctx.tools.execute({
        agent, signal: AbortSignal.timeout(25000),
        calls: [{ id: 'check-' + name, name, arguments: JSON.stringify(args) }],
      })
      return result
    }
    const shell = await call('pwsh', { command: "Write-Output 'dsh-local-check'", description: 'Print a local test marker' })
    const content = shell.content.map(b => b.text).join('\n')
    const pwsh = !shell.isError && shell.value?.sandbox?.mode === 'workspace-write' &&
      shell.value.exitCode === 0 && content.includes('dsh-local-check') ? 'ok' :
      shell.isError && /windows-acl workspace grant failed:/.test(content) ? 'workspace-grant' : 'error'
    // The initial Windows grant can change file state. Read only after it.
    const read = await call('read', { file_path: file })
    const observed = !read.isError && read.value?.lines?.[0]?.text === 'before'
    const edit = observed && await call('edit', { file_path: file, old_string: 'before', new_string: 'after' })
    return { pwsh, read: observed, edit: !!edit && !edit.isError && readFileSync(file, 'utf8') === 'after\n',
      explained: content.includes('命令未执行') }
  } finally {
    await handle.dispose()
  }
})
console.log('WORKSPACE_CHECK ' + JSON.stringify(checks))
