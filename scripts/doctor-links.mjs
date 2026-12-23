import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

// Keep the diagnostic usable if the local verifier itself went missing.
const { verifySkill } = await import('../hybrid-shell-preset/guard/skill-sync.js').catch(() => ({}))

const plugin = '@local/dsh-hybrid-shell'
const skill = 'win-native-boundaries'

// realpath follows junctions and parent links. Windows path.relative also
// handles drive-letter and directory casing differences.
function sameTarget(actual, expected) {
  return relative(realpathSync.native(actual), realpathSync.native(expected)) === ''
}

function readManifest(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
}

function checkProfile(profile, bundle) {
  const item = { id: 'profile', title: '桌面插件登记' }
  const file = join(profile, 'package.json')
  const fix = `在 DSH 桌面版的插件管理中重新关联本地插件目录 ${bundle}。`
  let manifest
  try {
    manifest = readManifest(file)
  } catch (error) {
    const reason = error.code === 'ENOENT' ? '找不到' : '无法读取或解析'
    return { ...item, status: 'error', detail: `${reason} ${file}，无法确认桌面版会加载插件。`,
      fix: '核对 DSH 主目录，并检查桌面配置文件是否完整。' }
  }
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || !bundles.includes(plugin)) {
    return { ...item, status: 'error', detail: `${file} 未登记 ${plugin}，桌面版不会加载混合预设。`, fix }
  }
  const spec = manifest.dependencies?.[plugin]
  if (typeof spec === 'string' && spec.startsWith('link:') && spec.length > 5) {
    const declared = resolve(profile, spec.slice(5))
    try {
      if (sameTarget(declared, bundle)) return { ...item, status: 'ok', detail: '已登记混合预设，配置中的路径指向本项目。' }
    } catch {
      // A dead declaration can coexist with a working node_modules link.
    }
    return { ...item, status: 'warn', detail: `${file} 登记的 ${declared} 不可用或指向其他目录，重装时可能找错插件。`, fix }
  }
  return { ...item, status: 'warn', detail: `${file} 未声明本地 link: 路径，重装后可能失去与本项目的连接。`, fix }
}

function declaresPreset(folder, manifest) {
  const patch = manifest?.dsh?.bundle?.patch
  const paths = Array.isArray(patch) ? patch : [patch]
  return manifest?.name === plugin && paths.some(path =>
    typeof path === 'string' && relative(resolve(folder, path), join(folder, 'cordis.patch.yml')) === '')
}

function checkLink({ id, title, link, target, files, impact, repair, verify }) {
  const item = { id, title }
  const fail = (detail, fix) => ({ ...item, status: 'error', detail: `${detail}。${impact}`, fix })
  const safeRepair = `先核对并备份原有内容，保留旧链接的目标目录。确认入口空出后，${repair}`
  try {
    const entry = lstatSync(link, { throwIfNoEntry: false })
    if (!entry) return fail(`找不到 ${link}`, repair)
    if (!entry.isSymbolicLink()) {
      return fail(`${link} 是普通${entry.isDirectory() ? '目录' : '文件'}，无法同步项目更新`, safeRepair)
    }
    if (!statSync(link, { throwIfNoEntry: false })) return fail(`${link} 的链接已断开，找不到目标`, safeRepair)
    if (!sameTarget(link, target)) {
      return fail(`${link} 存在但指错了，实际指向 ${realpathSync.native(link)}`, safeRepair)
    }
  } catch (error) {
    return fail(`无法核对 ${link} 与 ${target}（${error.code}）`, '检查两个路径是否存在、能否访问，以及链接是否循环。')
  }
  for (const file of files) {
    const path = join(link, file)
    const restore = verify ? skillRepair(target) : `检查并从项目备份恢复 ${join(target, file)}。`
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || !stat.size) return fail(`${path} 不是有效的非空文件`, restore)
      accessSync(path, constants.R_OK)
      if (file === 'package.json' && !declaresPreset(link, readManifest(path))) {
        return fail(`${path} 中的插件名称或预设文件路径与项目不符`, restore)
      }
    } catch {
      return fail(`已连接，但 ${path} 缺失、不可读或内容异常`, restore)
    }
  }
  if (verify) {
    try {
      verify(link)
    } catch (error) {
      return fail(`技能文件缺失或与本地指纹不一致（${error.path ?? target}）`, skillRepair(target))
    }
  }
  return { ...item, status: 'ok', detail: `已正确连接到 ${target}。` }
}

function skillRepair(target) {
  return `先备份现有内容，核对 DSH 项目中的 ${target} 和 .sync.json。按需从项目备份恢复后，运行 node scripts/doctor.mjs 复查。`
}

export function checkLinks({ bundle, home }) {
  const profile = join(home, 'profiles', 'desktop')
  const guide = join(bundle, 'skills', skill)
  const log = join(bundle, 'skills', 'log-triage')
  return [
    checkProfile(profile, bundle),
    checkLink({
      id: 'plugin', title: '插件目录', link: join(profile, 'node_modules', plugin), target: bundle,
      files: ['package.json', 'cordis.patch.yml', 'guard/index.js', 'guard/dialect.js', 'guard/file-observation.js',
        'guard/git-bash.js', 'guard/bash-executor.js', 'guard/host-compat.js', 'guard/tool-adapter.js', 'guard/paths.js',
        'guard/session-bridge.mjs.template',
        'guard/log-read.js', 'guard/log-preview.js', 'guard/log-privacy.js', 'guard/skill-runtime.js',
        'guard/skill-sync.js', 'guard/native/privacy.mjs', 'guard/native/diagnostics.mjs'],
      impact: '桌面版可能无法载入本项目的混合模式和保护规则。',
      repair: `在 DSH 桌面版重新关联本地插件目录 ${bundle}。`,
    }),
    checkLink({
      id: 'skill', title: 'Windows 使用指南', link: join(home, 'skills', skill), target: guide,
      files: ['SKILL.md'], impact: '助手可能读不到本项目的命令选择说明。',
      repair: "在项目根目录运行 node scripts/link-skills.mjs --install win-native-boundaries，或双击“连接技能.cmd”。目标目录 " + guide,
    }),
    checkLink({
      id: 'log-skill', title: '跨项目日志技能', link: join(home, 'skills', 'log-triage'), target: log,
      files: ['.sync.json'], verify: folder => verifySkill(folder, 'log-triage'),
      impact: '助手可能无法在其他项目中使用 log-triage。',
      repair: `在项目根目录运行 node scripts/link-log.mjs --install 连接到 ${log}。`,
    }),
    ...[['project-navigator', '项目导航'], ['windows-shell-check', 'Windows 命令文本检查']].map(([name, title]) =>
      checkLink({
        id: name, title, link: join(home, 'skills', name), target: join(bundle, 'skills', name),
        files: ['.sync.json'], verify: folder => verifySkill(folder, name),
        impact: `助手可能无法在其他项目中使用 ${name}。`,
        repair: `在项目根目录运行 node scripts/link-skills.mjs --install ${name} 连接到 ${join(bundle, 'skills', name)}。`,
      })),
  ]
}
