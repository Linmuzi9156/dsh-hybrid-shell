// Runs in the installed desktop runtime with ELECTRON_RUN_AS_NODE. Parse
// configuration only. Never boot DSH, mount plugins or evaluate !!js values.
import { realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { comparePresets } from './doctor-presets.mjs'
import { trustedPwsh, windowsPath } from './doctor-pwsh.mjs'
const { verifyLocalSkills } = await import('../hybrid-shell-preset/guard/skill-sync.js').catch(() => ({}))
const { staticGitBash } = await import('../hybrid-shell-preset/guard/git-bash.js').catch(() => ({}))
const { hostCapabilities, toolPlugin } = await import('../hybrid-shell-preset/guard/host-compat.js').catch(() => ({}))
const { supportsOutput } = await import('../hybrid-shell-preset/guard/pwsh-executor.js').catch(() => ({}))

const adapter = '@local/dsh-hybrid-shell/tools'
const executor = '@local/dsh-hybrid-shell/bash-executor'
const powershell = '@local/dsh-hybrid-shell/pwsh-executor'
function provides(row, id) {
  if (!row || row.disabled) return false
  return row.name === '@deepseek-ai/dsh-' + id ||
    (id === 'bash-local' && row.name === executor) ||
    (id === 'pwsh-sandbox' && row.name === powershell) ||
    (row.name === adapter && row.config?.component === id && id.startsWith('tool-'))
}

export function checkBashInstall(configured, options = {}) {
  const found = staticGitBash?.({ ...options, configured })
  const item = { id: 'bash', title: 'Git Bash' }
  if (!found?.ok) return { ...item, status: 'error',
    detail: found?.reason ?? '未能加载 Git Bash 检查程序。',
    fix: '检查 Git for Windows 安装，或核对混合模式 bashPath。勿把 WindowsApps 入口设为 Git Bash。' }
  const labels = { default: '常用安装目录', configured: '手动指定', registry: 'Git 安装记录' }
  return { ...item, status: 'ok', source: found.source,
    detail: `从${labels[found.source]}找到 ${found.path}。文件布局正常，首次获准使用时再验证程序。` }
}

function pwshChoice(row, local) {
  const item = { id: 'pwsh', title: 'PowerShell 程序' }
  const configured = row?.config?.pwshPath
  try {
    if (configured !== undefined && typeof configured !== 'string') throw new Error()
    const env = { ...process.env, PATH: configured ? '' : windowsPath() }
    const program = local.resolvePwshPath(configured, env)
    if (trustedPwsh(program)) {
      return { ...item, status: 'ok', program,
        detail: (configured ? '按桌面配置选择 ' : '按 Windows 已登记的路径选择 ') + program }
    }
  } catch { /* never print arbitrary settings or run a second candidate */ }
  return { ...item, status: 'warn', detail: '无法确认 PowerShell 安装来源，未执行候选程序。',
    fix: '请核对 pwshPath、系统 PATH 或官方安装。体检仅启动标准安装、已核实的商店别名或系统自带版本。' }
}

async function checkAdapters(rows, profile, app, probe) {
  const plugins = rows.find(row => row.id === 'preset-hybrid')?.config?.plugins ?? []
  const shells = id => plugins.find(row => row.id === 'shell-' + id)?.config ?? []
  const bash = shells('bash').find(row => row.id === 'bash-exec')
  const pwsh = shells('pwsh').find(row => row.id === 'pwsh-exec')
  const item = { id: 'windows-compat', title: 'Windows 工具兼容性' }
  const problems = []
  if (bash?.name !== executor || bash.disabled) problems.push('Git Bash 绝对路径执行器未启用')
  if (pwsh?.name !== powershell || pwsh.disabled) problems.push('只读 PowerShell 中文适配未启用')
  const entries = [...plugins, ...shells('bash'), ...shells('pwsh')]
  const ids = ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search']
  for (const id of ids) {
    const row = entries.find(entry => entry.id === id)
    if (row?.name !== adapter || !provides(row, id)) problems.push(id + ' 路径转换未启用')
  }
  const load = id => import(pathToFileURL(app.resolve('@deepseek-ai/dsh-' + id)).href)
  const local = createRequire(join(profile, 'package.json'))
  let caps, choice
  try {
    local.resolve(adapter)
    local.resolve(executor)
    local.resolve(powershell)
    caps = hostCapabilities(await load('bash-local'), await load('tools'))
    const ps = await load('pwsh-sandbox')
    caps.pwshOutput = !!supportsOutput?.(ps.SandboxPwshExecutor ?? ps.default, await load('subprocess-local/output'))
    if (!caps.pwshOutput) problems.push('只读 PowerShell 输出接口不可用')
    if (probe && pwsh?.name === powershell && !pwsh.disabled) choice = pwshChoice(pwsh, await load('pwsh-local'))
    if (!caps.argv) problems.push('缺少安全指定程序的接口，Bash 将停用')
    if (!caps.finalize) problems.push('缺少最终显示接口，结果将保留 Windows 路径')
    for (const id of ids) {
      if (!toolPlugin(await load(id))) problems.push(id + ' 的接口已变化，请复查')
    }
  } catch { problems.push('无法确认插件入口或 DSH 原生接口') }
  return [checkBashInstall(bash?.config?.bashPath), ...(choice ? [choice] : []), { ...item,
    status: problems.length ? 'warn' : 'ok', capabilities: caps,
    detail: problems.length ? problems.join('。') : '已确认绝对路径执行、工具注册和结果显示接口。远程路径保持原样。',
    ...(problems.length && { fix: '保留当前权限，检查插件版本并运行离线实测。' }),
  }]
}

function matchesFile(row, file) {
  if (!row || row.disabled) return false
  try {
    return relative(realpathSync.native(fileURLToPath(row.name)), realpathSync.native(file)) === ''
  } catch {
    return false
  }
}

export function checkLocalSkills(rows, bundle) {
  const item = { id: 'local-skills', title: 'DSH 技能独立性' }
  const legacy = rows.some(row => !row.disabled && (row.id === 'hybrid-auto-sync' ||
    /(?:^|[\\/])guard[\\/]auto-sync\.js(?:[?#]|$)/i.test(row.name)))
  if (legacy) return { ...item, status: 'error', detail: '配置仍启用了旧版技能同步入口。',
    fix: '请先备份 DSH 配置，核对 hybrid-auto-sync 和桌面覆盖设置，再运行 node scripts/doctor.mjs。' }
  try {
    if (!verifyLocalSkills) throw new Error('本地技能校验模块缺失')
    verifyLocalSkills(bundle)
  } catch {
    return { ...item, status: 'error', detail: '无法核实三项 DSH 本地技能的文件、指纹或会话入口。',
      fix: '先备份现有内容，检查 DSH 项目的 guard 和 skills 目录，核对后运行 node scripts/doctor.mjs。' }
  }
  return { ...item, status: 'ok', detail: '三项技能的本地文件、指纹和会话入口完整，配置未启用旧版自动同步。' }
}

// Check the effective desktop tree, including nested groups that the
// focused tool fixtures omit. Resolve only host packages. Never execute
// expressions or import user plugins while inspecting a live profile.
export function checkPresetModules(rows, resolveModule) {
  const title = { id: 'preset-modules', title: '混合预设组件' }
  const preset = rows.find(row => row.id === 'preset-hybrid')
  const plugins = preset?.config?.plugins
  if (!Array.isArray(plugins) || !plugins.length || preset.disabled === true) {
    return { ...title, status: 'error', detail: '未找到启用的混合预设组件清单。', fix: '检查混合预设和桌面覆盖设置。' }
  }
  const required = new Map()
  function collect(entries, conditional) {
    for (const row of entries) {
      if (!row || row.disabled === true) continue
      const dynamic = conditional || (row.disabled !== undefined && row.disabled !== false)
      if (typeof row.name === 'string' && /^@deepseek-ai\/dsh-[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(row.name)) {
        required.set(row.name, !!required.get(row.name) || !dynamic)
      }
      if (row.group === true && Array.isArray(row.config)) collect(row.config, dynamic)
    }
  }
  collect(plugins, false)
  const missing = []
  for (const name of required.keys()) {
    try { resolveModule(name) } catch { missing.push(name) }
  }
  if (missing.length) {
    return { ...title, status: missing.some(name => required.get(name)) ? 'error' : 'warn',
      detail: '桌面版缺少混合预设引用的组件 ' + missing.join('、') + '。新会话可能无法启动。',
      fix: '核对插件与 DSH 版本。可暂用标准模式，升级插件后完全退出并重启 DSH。' }
  }
  return { ...title, status: required.size ? 'ok' : 'warn',
    detail: '静态核对了 ' + required.size + ' 个 DSH 组件包及子路径。完整会话启动由离线验收检查。' }
}

export function checkSettings(rows, bundle, resolveModule) {
  const find = id => rows.find(row => row.id === id)
  const registry = find('agent-preset-registry')
  const preset = find('preset-hybrid')
  const plugins = preset?.config?.plugins
  const active = registry && !registry.disabled && preset && !preset.disabled &&
    preset.config?.id === 'hybrid' && Array.isArray(plugins)
  const selected = registry?.config?.selectedDefault === 'hybrid'
  const results = [{
    id: 'default', title: '桌面预设',
    status: !active ? 'error' : selected ? 'ok' : 'warn',
    detail: !active ? '桌面配置中找不到可用的混合模式。' :
      selected ? '新会话默认选用混合 Shell。' : '混合模式可用，但未设为默认。其他模式不会使用本项目的保护。',
    ...(!active ? { fix: '检查桌面版插件开关和预设配置，确认已启用混合模式。' } :
      !selected && { fix: '需要使用本项目时，在新会话中选择混合 Shell。' }),
  }]
  const issues = []
  const routing = find('shell-routing-guard')
  if (!matchesFile(routing, join(bundle, 'guard/index.js')) ||
      (routing?.config?.presetId ?? 'hybrid') !== 'hybrid') issues.push('命令检查未正确连接到混合模式')
  if (!matchesFile(find('hybrid-file-observation'), join(bundle, 'guard/file-observation.js'))) issues.push('文件保护未正确连接')
  const has = (name) => {
    try { resolveModule('@deepseek-ai/dsh-' + name); return true } catch { return false }
  }
  if (!has('fs-observation-policy')) issues.push('缺少 DSH 文件保护组件')
  const available = id => Array.isArray(plugins) && plugins.find(row =>
    row.id === id && provides(row, id) && has(id))
  const fsPlugin = available('tool-fs')
  const fileTools = fsPlugin && fsPlugin.config?.read !== false
  if (!fileTools) issues.push('内置文件工具不可用')
  for (const [id, exec, tool] of [
    ['shell-bash', 'bash-local', 'tool-bash'], ['shell-pwsh', 'pwsh-sandbox', 'tool-pwsh'],
  ]) {
    const group = Array.isArray(plugins) && plugins.find(row => row.id === id)
    if (!group || group.disabled || !group.group || !group.isolate?.shell || !Array.isArray(group.config) ||
        ![exec, tool].every(name => has(name) && group.config.some(row => provides(row, name)))) {
      issues.push(`${id} 工具或隔离设置异常`)
    }
  }
  const policy = find('fs-observation-policy')
  const changed = policy?.disabled !== true
  results.push({
    id: 'guards', title: '命令和文件保护配置', status: issues.length ? 'error' : changed ? 'warn' : 'ok',
    detail: issues.length ? issues.join('，') + '。工具或保护规则可能无法生效。' :
      changed ? 'DSH 自带文件保护开关有变，可能与插件的规则重复。' : '两项保护均已接入，命令工具分开配置。实际拦截效果需单独实测。',
    ...((issues.length || changed) && { fix: '核对桌面配置和插件版本，运行离线实测。确认前避免用混合模式修改重要文件。' }),
  })
  const preview = matchesFile(find('hybrid-log-preview'), join(bundle, 'guard/log-read.js'))
  results.push({
    id: 'log-preview', title: '长日志预览', status: preview ? 'ok' : 'warn',
    detail: preview ? '已连接混合模式的日志预览。指定行号或行数可跳过摘要，脱敏配置单独检查。' :
      '日志预览未连接或已关闭。直接读取长日志可能带入大量重复进度。',
    ...(!preview && { fix: '如需预览，请核对 hybrid-log-preview 和桌面覆盖设置。' }),
  })
  const privacy = matchesFile(find('hybrid-log-privacy'), join(bundle, 'guard/log-privacy.js'))
  const protection = []
  if (!active) protection.push('混合模式不可用')
  if (!privacy) protection.push('日志脱敏入口缺失、停用或指向其他文件')
  if (!fileTools) protection.push('内置 read 不可用')
  if (!available('tool-fs-search')) protection.push('内置 grep 不可用')
  results.push({
    id: 'log-privacy', title: '混合模式日志脱敏', status: protection.length ? 'error' : 'ok',
    detail: protection.length ? protection.join('，') + '。无法确认日志脱敏。' :
      '已连接 read 和 grep 的日志脱敏。指定行号读取时仍隐藏可识别的敏感值，实际效果需离线验证。',
    ...(protection.length && { fix: '核对 hybrid-log-privacy、内置文件工具和桌面覆盖设置。修复前只使用已脱敏的日志副本。' }),
  })
  const discovery = available('skill-filesystem')
  const skillIssues = []
  if (!active || !discovery || discovery.config?.includeDefaultRoots === false || !available('tool-skill')) {
    skillIssues.push('混合模式的用户技能发现或调用工具未启用')
  }
  if (!matchesFile(find('hybrid-skill-runtime'), join(bundle, 'guard/skill-runtime.js')) ||
      !has('shell-env') || !has('util-ripgrep')) skillIssues.push('技能运行环境未完整接入')
  results.push({
    id: 'skill-runtime', title: '技能发现与运行环境', status: skillIssues.length ? 'error' : 'ok',
    detail: skillIssues.length ? skillIssues.join('，') : '混合模式已接入用户技能和本地运行环境。',
    ...(skillIssues.length && { fix: '请检查 DSH 的技能开关与 hybrid-skill-runtime，再复测项目外的技能调用。' }),
  })
  return results
}

async function inspect(home, bundle, probe) {
  const entry = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json')
  const app = createRequire(entry)
  const boot = await import(pathToFileURL(app.resolve('@deepseek-ai/dsh-app-boot')).href)
  const version = boot.getDshRuntimeVersion()
  const results = [{ id: 'desktop', status: 'ok', title: 'DSH 桌面版', version, detail: `${version}  ${process.execPath}` }]
  const profile = join(home, 'profiles', 'desktop')
  const read = file => boot.loadOverlayPatches('doctor', file)
  const load = (name, exemptions) => {
    const dir = boot.resolveBundleDir('doctor', name, entry, profile)
    const manifest = boot.readProfileManifest('doctor', dir)
    boot.assertBundlePlatform(manifest.dsh.bundle.platforms, process.platform)
    const conflict = boot.evaluatePluginCompatibility(manifest, exemptions ?? {})
    if (conflict && !conflict.exempted) throw new Error('插件不支持当前版本')
    return boot.bundlePatchPaths(dir, manifest.dsh.bundle).flatMap(read)
  }

  // These are the stock and project presets before any user overrides.
  try {
    const official = boot.composeEntries([load('@deepseek-ai/dsh-web-app')]).find(row => row.id === 'preset-cordis')
    const hybrid = boot.composeEntries([read(join(bundle, 'cordis.patch.yml'))]).find(row => row.id === 'preset-hybrid')
    results.push(...comparePresets(version, official?.config?.plugins, hybrid?.config?.plugins))
  } catch {
    results.push({ id: 'upgrade', status: 'error', title: '预设对比', detail: '无法读出两份完整预设，不能判断升级差异。',
      fix: '检查项目的 cordis.patch.yml、体检对照记录及新版 DSH 的 Cordis 预设位置。' })
  }

  // loadProfile()/loadProfileDirectory() may initialize or rewrite a manifest.
  // Read each layer explicitly and compose in memory. Do not print user YAML.
  let location = 'profiles/desktop/package.json'
  try {
    const names = boot.readProfileManifest('doctor', profile).dsh.profile.bundles
    const exemptions = boot.readProfileVersionExemptions(profile)
    const layers = names.map(name => {
      location = typeof name === 'string' && /^[@\w./-]+$/.test(name) ? `插件包 ${name}` : '插件登记'
      return load(name, exemptions)
    })
    for (const dir of [profile, home]) {
      location = join(dir, 'cordis.patch.yml')
      layers.push(boot.loadOptionalPatches('doctor', location) ?? [])
    }
    location = '合并后的桌面配置'
    const rows = boot.composeEntries(layers)
    const settings = checkSettings(rows, bundle, app.resolve)
    const runtime = settings.find(item => item.id === 'skill-runtime')
    if (runtime.status === 'ok') {
      try {
        const rg = await import(pathToFileURL(app.resolve('@deepseek-ai/dsh-util-ripgrep')).href)
        const node = join(dirname(process.execPath), 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe')
        if (!statSync(node).isFile() || !statSync(await rg.resolveRgPath()).isFile()) throw new Error()
        runtime.detail = '已接入用户技能，找到 DSH 自带的 Node.js 和 rg。会话复用效果可用带 --installed 的离线实测核对。'
      } catch {
        runtime.status = 'warn'
        runtime.detail = '无法确认桌面程序附带的 Node.js 和 rg，跨文件导航可能受限。'
        runtime.fix = '检查 DSH 安装版本，运行带 --installed 的离线实测。'
      }
    }
    results.push(checkPresetModules(rows, app.resolve), ...settings, checkLocalSkills(rows, bundle),
      ...await checkAdapters(rows, profile, app, probe))
  } catch {
    results.push({ id: 'settings', status: 'error', title: '桌面配置', detail: `${location} 无法读取或不兼容，无法确认保护开关。`,
      fix: '核对上面标出的配置或插件包，确认文件完整且版本兼容。' })
  }
  return results
}

if (process.versions.electron && process.argv[2] === '--inspect-desktop') {
  const results = await inspect(process.argv[3], process.argv[4], process.argv[5] === '--select-pwsh')
  process.stdout.write(JSON.stringify(results))
}
