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
const aliasCommand = 'gc -Encoding UTF8 -LiteralPath one.txt | Where-Object { $_ }'
const command = [
  '$PSVersionTable.PSVersion.ToString()', '$PSVersionTable.PSEdition',
  '$ExecutionContext.SessionState.LanguageMode', '[Console]::OutputEncoding.CodePage',
  '[Console]::InputEncoding.CodePage', '$OutputEncoding.CodePage',
  "Write-Output '" + message + "'", "Get-Content -Encoding UTF8 -LiteralPath '" + sample + "'",
].join('; ')

const rendered = result => result?.content?.map(block => block.text).join('\n') ?? ''

function cleanResult(result, mode) {
  const value = result?.value
  return !result?.isError && value?.exitCode === 0 && value.sandbox?.mode === mode &&
    value.sandbox.denied === false && !value.aborted && !value.timedOut && !value.stderr?.text &&
    !/DSH-CP:|\uFFFD/.test(rendered(result))
}

export function measurement(result, mode, alias) {
  const value = result?.value
  const lines = value?.stdout?.text?.trimEnd().split(/\r?\n/) ?? []
  const [version, edition, language, consoleCP, inputCP, pipelineCP, literal, file] = lines
  const shown = rendered(result)
  const aliasClean = mode !== 'read-only' || cleanResult(alias, mode)
  const single = mode !== 'read-only' ||
    (aliasClean && alias.value.stdout?.text?.trimEnd() === '一' && rendered(alias).includes('一'))
  return {
    mode, version, edition, language, consoleCP: Number(consoleCP), inputCP: Number(inputCP), pipelineCP: Number(pipelineCP),
    ...(mode === 'read-only' && { single }),
    chinese: literal === message && file === expected && shown.includes(message) && shown.includes(expected) && single,
    clean: cleanResult(result, mode) && lines.length === 8 && aliasClean,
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
    async function run(id, command) {
      const { results: [{ result }] } = await ctx.tools.execute({
        agent, signal: AbortSignal.timeout(20000),
        calls: [{ id, name: 'pwsh', arguments: JSON.stringify({ command, description: 'Check PowerShell text encoding' }) }],
      })
      return result
    }
    // Independent fixed checks, never a retry of a denied user operation.
    for (const mode of ['read-only', 'workspace-write']) {
      setSandboxMode(agent.session, mode)
      assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, mode)
      const result = await run(mode, command)
      // Keep the single-character probe separate from commands containing
      // .NET expressions so it actually exercises the text-only decoder.
      const alias = mode === 'read-only' && cleanResult(result, mode)
        ? await run('alias-filter', aliasCommand) : undefined
      rows.push(measurement(result, mode, alias))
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
  writeFileSync(join(project, 'one.txt'), '一\n', { flag: 'wx' })
  const rows = await withPreset({ project, bundle, pwshPath }, runtime => exercise({ ...runtime, project }))
  console.log('DSH_PWSH ' + JSON.stringify(rows))
}
