import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

test('未来的终端警告、动态说明和其他工具说明保持原样', () => {
  const parameters = Object.freeze({ required: ['command'] })
  const output = Object.freeze({})
  const dynamic = () => assert.fail('注册工具时不应计算动态说明')
  for (const name of ['bash', 'pwsh', 'read', 'constructor', '__proto__']) {
    for (const description of ['New sandbox restriction. '.repeat(80), dynamic, undefined]) {
      const native = Object.freeze({ name, description, parameters, output })
      const view = adaptTool(native, true)
      assert.equal(view.description, description)
      assert.equal(view.origin, native)
      assert.equal(view.parameters, parameters)
      assert.equal(view.output, output)
    }
  }
})

test('精简后仍保留权限、文件保护、按需补读和故障处理指引', () => {
  const read = file => readFileSync(new URL('../hybrid-shell-preset/' + file, import.meta.url), 'utf8')
  const yaml = read('cordis.patch.yml').replaceAll('\r\n', '\n')
  const prefix = yaml.split('prefix: |\n')[1].split('          - id: agent-instructions')[0]
    .replace(/^ {16}/gm, '')
  assert.ok(prefix.length <= 1200)
  assert.match(prefix, /Skip skills for simple permitted commands/)
  assert.match(prefix, /windows-shell-check for syntax checks only/)
  assert.match(prefix, /\.log diagnosis use default `read` first/)
  assert.doesNotMatch(prefix, /Check command text via|Search logs with `grep` first/)
  for (const [skill, marker] of [['win-native-boundaries', '仅排查权限拒绝'],
    ['windows-shell-check', '常规执行无需加载'], ['log-triage', '先用默认 read']]) {
    const description = read('skills/' + skill + '/SKILL.md').match(/^description: (.+)$/m)?.[1]
    assert.ok(description?.includes(marker), skill)
  }
  for (const required of ['known paths directly', 'only for unknown paths', 'sufficient evidence',
    'native `read`', 'Preserve user edits', 'only in `danger-full-access`', 'Never bypass',
    'Never restore secrets', 'DSH_HYBRID_BIN', 'win-native-boundaries']) assert.ok(prefix.includes(required))
  const detail = read('skills/win-native-boundaries/SKILL.md')
  for (const required of ['FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'SHELL_PERMISSION_DENIED',
    'SHELL_ROUTING_MISMATCH', 'read-only', 'workspace-write', '--refresh', 'offset and limit']) {
    assert.ok(detail.includes(required), required)
  }
})
