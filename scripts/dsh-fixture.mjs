// Shared isolated desktop runtime for the coding checks and the A/B experiment.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Never put a junction back to the checkout into a disposable profile.
// Copy only ordinary files. The parent Node process owns all cleanup.
export function copyAdapterPackage(bundle, target) {
  const copy = (from, to) => {
    mkdirSync(to, { recursive: true })
    for (const item of readdirSync(from, { withFileTypes: true })) {
      const src = join(from, item.name)
      const dest = join(to, item.name)
      if (item.isDirectory()) copy(src, dest)
      else if (item.isFile()) copyFileSync(src, dest)
      else throw new Error('检查副本不接受链接或特殊文件')
    }
  }
  copy(join(bundle, 'guard'), join(target, 'guard'))
  for (const name of ['package.json', 'cordis.patch.yml']) copyFileSync(join(bundle, name), join(target, name))
}

export async function withPreset({ project, bundle, benchmark = false, skillHome, jobs = false, pwshPath, full = false }, exercise) {
  const entry = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json')
  const fromApp = createRequire(entry)
  const load = name => import(pathToFileURL(fromApp.resolve('@deepseek-ai/' + name)).href)
  const boot = await load('dsh-app-boot')
  const { loadOverlayPatches, mountRootInclude, auditStartupEntries } = boot
  // DSH 0.3 split the session store from the data model and switched to a
  // native tool registry. Use the plugins selected by this desktop build.
  const base = loadOverlayPatches('check-coding', fromApp.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))
  const builtins = new Set(base.flatMap(row => row.insert ?? []).map(row => row.name))
  const splitStore = builtins.has('@deepseek-ai/dsh-session-store')
  const native = builtins.has('@deepseek-ai/dsh-tool-registry-native') ? 'tool-registry-native' : 'tool-executor-native'
  const version = fromApp('./package.json').version
  const patch = loadOverlayPatches('check-coding', join(bundle, 'cordis.patch.yml'))
  const entries = patch.flatMap(row => row.insert ?? [])
  const hybrid = entries.find(row => row.id === 'preset-hybrid')
  const preset = hybrid.config
  // Load the selected bundle's own prompt, file tools, shells and host guards.
  const rows = ['persona', 'tool-fs', 'tool-fs-search', 'shell-bash', 'shell-pwsh']
  if (jobs) rows.push('tool-jobs')
  if (benchmark || skillHome) rows.push('skill-filesystem', 'tool-skill')
  if (!full) preset.plugins = preset.plugins.filter(row => rows.includes(row.id))
  if (pwshPath) {
    const shell = preset.plugins.find(row => row.id === 'shell-pwsh').config.find(row => row.id === 'pwsh-exec')
    assert.equal(shell.name, '@local/dsh-hybrid-shell/pwsh-executor')
    shell.config = { ...shell.config, pwshPath }
  }
  const { Context } = await load('cordis')
  const ctx = new Context()
  const mount = (mod, config) => ctx.plugin(mod.default ?? mod, config).await()
  let baseUrl = pathToFileURL(entry).href
  const parent = realpathSync(process.env.DSH_HOME)
  try {
    // Resolve the bundle's subpath exports as the real desktop does, without
    // providing a live desktop profile or starting the user's sync watcher.
    const name = '@local/dsh-hybrid-shell'
    const useAdapters = preset.plugins.some(row => row.name === name + '/tools')
    if (useAdapters) {
      const profileRoot = mkdtempSync(join(parent, 'check-profile-'))
      const dir = join(profileRoot, 'profiles', 'desktop')
      copyAdapterPackage(bundle, join(dir, 'node_modules', name))
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'check-profile', private: true, version: '1.0.0',
        dsh: { profile: { bundles: [name] } }, dependencies: { [name]: '*' },
      }))
      const profile = boot.loadProfileDirectory('check-coding', dir, entry)
      assert.equal(profile.skippedBundles.length, 0)
      const resolution = await boot.createRuntimeResolution({ installAnchor: entry, home: profileRoot, profile })
      baseUrl = pathToFileURL(dir + '/').href
      await mount(boot.PluginPackages, { resolution })
    }
    await mount(await load('cordis-plugin-loader'), { baseUrl })
    ctx.loader.builtins.group = await load('cordis-plugin-group')
    if (full || benchmark || skillHome) {
      await mount(await load('dsh-skill'))
      // The installation check uses real user-level discovery from a clean
      // project. Replays see only the bundled skills of that snapshot.
      const skills = preset.plugins.find(row => row.id === 'skill-filesystem')
      skills.config = skillHome
        ? { includeDefaultRoots: true, dshHome: skillHome, agentsHome: process.env.DSH_HOME, watch: false }
        : { includeDefaultRoots: false, customSkillDirs: [join(bundle, 'skills')], watch: false }
    }
    const config = {
      'sandbox-policy': { mode: benchmark ? 'danger-full-access' : 'workspace-write', workspaceRoot: project },
      'shell-env': { dshHome: process.env.DSH_HOME },
      'agent-preset-registry': { default: preset.id },
    }
    for (const name of [
      ...(splitStore ? ['session-store', 'session-data-persisted'] : ['session']),
      'session-projection', 'system-prompt', 'agent', 'tools', native,
      'subprocess-local', 'sandbox-policy', 'sandbox-local', 'fs-sandbox',
      'working-directory', 'shell-env', 'agent-preset-registry',
    ]) await mount(await load('dsh-' + name), config[name])
    if (jobs || full) await mount(await load('dsh-jobs-local'))
    if (full) {
      // Mount the services used by the complete desktop preset, but no
      // account, credentials, external model, scheduler or web backend.
      for (const service of ['llm', 'token-meter', 'commands', 'goal', 'subagent',
        'user-questions', 'web', 'cordis-host-runner']) await mount(await load('dsh-' + service))
      for (const providerName of ['spawn', 'fork']) {
        await mount(await load('dsh-subagent-' + providerName + '-in-process'), { providerName })
      }
    }

    const registry = ctx.extend({ baseUrl }).agentPresets
    const control = { id: 'practice-control', plugins: preset.plugins.filter(row =>
      row.id === 'tool-fs' || row.id === 'tool-fs-search').map(row => {
        if (row.name !== name + '/tools') return row
        const { component, ...config } = row.config
        return { ...row, name: '@deepseek-ai/dsh-' + component, config }
      }) }
    for (const definition of benchmark || full ? [preset] : [preset, structuredClone(control)]) {
      const unregister = await registry.register(definition)
      ctx.effect(() => unregister)
    }
    const root = join(process.env.DSH_HOME, 'cordis.yml')
    writeFileSync(root, '[]')
    await mountRootInclude(ctx, root, [{ insert: entries.filter(row => row !== hybrid) }], baseUrl)
    await ctx.loader.await()
    await auditStartupEntries(ctx, 'check-coding')
    return await exercise({ ctx, version, load, mount, registry, preset, control, splitStore })
  } finally {
    await ctx.fiber.dispose()
  }
}

// An offline adapter still goes through the desktop's agent loop. Emit the
// same frames for the A/B replay and the multi-request log check.
export function* offlineStep(step, index, answer) {
  const block = step
    ? { type: 'tool-call', id: 'call-' + index, name: step.name, arguments: JSON.stringify(step.args) }
    : { type: 'text', text: answer }
  yield { type: 'block-start', index: 0, blockType: block.type }
  yield step
    ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
    : { type: 'text-delta', index: 0, text: block.text }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'finish', reason: { kind: step ? 'tool-calls' : 'stop' } }
}
