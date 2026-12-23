// Only touch the named directory junctions. Verify the entire selection
// before installing, and never replace existing files or foreign links.
import { lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { skillNames, verifySkill } from '../hybrid-shell-preset/guard/skill-sync.js'
export { skillNames, skillFiles, verifySkill } from '../hybrid-shell-preset/guard/skill-sync.js'

const base = fileURLToPath(new URL('../hybrid-shell-preset/skills/', import.meta.url))

const guide = 'win-native-boundaries'
export const allSkills = Object.freeze([...skillNames, guide])

function checkSource(target, name) {
  if (!lstatSync(target).isDirectory() || relative(realpathSync.native(target), target)) {
    throw new Error('请使用完整解压的本地目录 ' + target)
  }
  if (name !== guide) return verifySkill(target, name)
  const file = lstatSync(join(target, 'SKILL.md'))
  if (!file.isFile() || !file.size) throw new Error('缺少 Windows 使用指南')
}

export function linkSkills(home, action, names) {
  if (!isAbsolute(home) || !['--install', '--remove'].includes(action)) throw new Error('请核对 DSH 主目录和操作')
  if (action === '--remove' && !names?.length) throw new Error('请指定要断开的技能名')
  names ??= skillNames
  const plan = [...new Set(names)].map(name => {
    if (!allSkills.includes(name)) throw new Error('未知的技能名称')
    const dir = join(home, 'skills', name)
    const target = join(base, name)
    const exists = () => {
      const entry = lstatSync(dir, { throwIfNoEntry: false })
      if (!entry) return false
      if (!entry.isSymbolicLink() || relative(realpathSync.native(dir), realpathSync.native(target))) {
        throw new Error('保留已有的其他文件或入口，请先备份并核对 ' + dir)
      }
      return true
    }
    exists()
    if (action === '--install') checkSource(target, name)
    return { name, dir, target, exists }
  })
  for (const { name, dir, target, exists } of plan) {
    if (action === '--remove') {
      if (exists()) unlinkSync(dir)
      continue
    }
    if (!exists()) {
      mkdirSync(dirname(dir), { recursive: true })
      symlinkSync(target, dir, 'junction')
    }
    if (!exists()) throw new Error('未连接到技能目录 ' + dir)
  }
  return (action === '--install' ? '已连接 DSH 技能 ' : '已断开本项目的 DSH 技能入口，保留源文件 ') +
    plan.map(row => row.name).join('、')
}

if (import.meta.main) {
  try {
    const [action, ...names] = process.argv.slice(2)
    if (names.length === 1 && names[0] === '--all') names.splice(0, 1, ...allSkills)
    if (!action || (action === '--remove' && !names.length)) {
      throw new Error('用法  node scripts/link-skills.mjs --install --all 或 --remove --all（也可将 --all 换为技能名）')
    }
    console.log(linkSkills(process.env.DSH_HOME || join(homedir(), '.dsh'), action, names.length ? names : skillNames))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
