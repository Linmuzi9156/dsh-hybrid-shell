// Fixed, offline round-trip through DSH's real tool and the copied Hybrid
// sandbox executor. No user profiles, logged-in providers, or model calls.
import assert from 'node:assert/strict'
import { readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withPreset } from './dsh-fixture.mjs'

const message = '中文回显-42'
const sample = '作业 [样本] 1.txt'
const expected = '中文文件-73'
const command = [
  '$PSVersionTable.PSVersion.ToString()', '$PSVersionTable.PSEdition',
  '$ExecutionContext.SessionState.LanguageMode', '[Console]::OutputEncoding.CodePage',
  '[Console]::InputEncoding.CodePage', '$OutputEncoding.CodePage',
  "Write-Output '" + message + "'", "Get-Content -Encoding UTF8 -LiteralPath '" + sample + "'",
].join('; ')

export function measurement(result, mode) {
  const value = result?.value
  const lines = value?.stdout?.text?.trimEnd().split(/\r?\n/) ?? []
  const [version, edition, language, consoleCP, inputCP, pipelineCP, literal, file] = lines
  const shown = result?.content?.map(block => block.text).join('\n') ?? ''
  return {
    mode, version, edition, language, consoleCP: Number(consoleCP), inputCP: Number(inputCP), pipelineCP: Number(pipelineCP),
    chinese: literal === message && file === expected && shown.includes(message) && shown.includes(expected),
    clean: !result?.isError && value?.exitCode === 0 && value.sandbox?.mode === mode &&
      value.sandbox.denied === false && !value.aborted && !value.timedOut && !value.stderr?.text &&
      lines.length === 8 && !/DSH-CP:|\uFFFD/.test(shown),
  }
}

async function exercise({ ctx, preset, load, mount, project }) {
  const llm = await load('dsh-llm')
  await mount(llm)
  class Offline extends llm.LlmAdapter {
    async *stream() { throw new Error('仅允许离线检查') }
  }
  ctx.llm.registerAdapter(['offline'], new Offline())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handle = await ctx.agents.create({
    sessionId: 'pwsh-sample', meta: { cwd: project, agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    const { agent } = handle
    const { setSandboxMode } = await load('dsh-sandbox-policy')
    const rows = []
    // Independent fixed checks, never a retry of a denied user operation.
    for (const mode of ['read-only', 'workspace-write']) {
      setSandboxMode(agent.session, mode)
      assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, mode)
      const { results: [{ result }] } = await ctx.tools.execute({
        agent, signal: AbortSignal.timeout(20000),
        calls: [{ id: mode, name: 'pwsh', arguments: JSON.stringify({ command, description: 'Check PowerShell text encoding' }) }],
      })
      rows.push(measurement(result, mode))
    }
    return rows
  } finally { await handle.dispose() }
}

if (process.versions.electron && process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = realpathSync.native(dirname(process.argv[1]))
  const project = process.cwd()
  assert.match(basename(root), /^dsh-pwsh-[a-zA-Z0-9]{6}$/)
  assert.equal(project, join(root, 'project'))
  assert.equal(process.env.DSH_HOME, join(root, 'home'))
  assert.equal(process.env.USERPROFILE, process.env.DSH_HOME)
  assert.deepEqual(readdirSync(project), [])
  const bundle = join(root, 'hybrid-shell-preset')
  const pwshPath = process.argv[2]
  assert.ok(pwshPath)
  writeFileSync(join(project, sample), expected + '\n', { flag: 'wx' })
  const rows = await withPreset({ project, bundle, pwshPath }, runtime => exercise({ ...runtime, project }))
  console.log('DSH_PWSH ' + JSON.stringify(rows))
}
