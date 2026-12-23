// Retain the single-skill entry point used by 1.3.0.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { linkSkills, verifySkill } from './link-skills.mjs'

const target = fileURLToPath(new URL('../hybrid-shell-preset/skills/log-triage/', import.meta.url))
export function verifyLogSkill(folder = target) {
  verifySkill(folder, 'log-triage')
}

export function linkLog(home, action) {
  return linkSkills(home, action, ['log-triage'])
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error('用法  node scripts/link-log.mjs --install 或 --remove')
    console.log(linkLog(process.env.DSH_HOME || join(homedir(), '.dsh'), process.argv[2]))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
