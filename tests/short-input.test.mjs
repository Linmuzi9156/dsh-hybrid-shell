import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

test('未来的终端警告、动态说明和其他工具说明保持原样', () => {
  const parameters = Object.freeze({ required: ['command'] })
  const output = Object.freeze({})
  const dynamic = () => assert.fail('注册工具时不应计算动态说明')
  for (const name of ['bash', 'pwsh', 'glob', 'grep', 'read', 'constructor', '__proto__']) {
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

test('只缩短逐字核对的搜索说明，工具参数、排序、上限和完整结果提示不变', () => {
  for (const [name, description, required] of [
    ['glob', 'Find files, not directories, whose paths match a glob pattern, including hidden and ignored files. Returns up to 100 paths in modification-time order; a larger result keeps the first paths and reports where the complete list was saved.',
      ['100', 'files only','hidden','ignored','modification time']],
    ['grep', 'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers, grouped by file. Returns up to 250 matches; a larger result reports where the complete match list was saved.',
      ['250','ripgrep','regex','line numbers','by file']],
  ]) {
    const parameters = Object.freeze({ pattern: { type:'string', required:true } })
    const guidance = Object.freeze({ text: 'native guidance' })
    const raw = Object.freeze({ name, description, parameters, guidance })
    const tool = adaptTool(raw, true)
    assert.ok(tool.description.length <= description.length * 0.75)
    for (const text of [...required,'saved']) assert.ok(tool.description.includes(text), text)
    assert.equal(tool.origin,raw)
    assert.equal(tool.parameters,parameters)
    assert.equal(tool.guidance,guidance)
    const updated = description + ' Do not use on remote hosts.'
    assert.equal(adaptTool({...raw,description:updated},true).description,updated)
  }
})

test('常驻指引只留选择条件，技能目录明确单页日志、常规命令和已知文件无需预加载', () => {
  const read = file => readFileSync(new URL('../hybrid-shell-preset/' + file, import.meta.url),'utf8')
  const prefix = read('cordis.patch.yml').replaceAll('\r\n','\n').split('prefix: |\n')[1]
    .split(/^          - id: /m)[0].replace(/^ {16}/gm, '')
  assert.ok(prefix.length <= 800)
  assert.doesNotMatch(prefix,/DSH_HYBRID_BIN|--refresh|windows-shell-check|win-native-boundaries|project-navigator/)
  const cases = [
    ['log-triage', '仅在内置读取不足', 420],
    ['project-navigator','跨文件',660],
    ['win-native-boundaries','仅排查',2000],
    ['windows-shell-check','仅静态检查',330],
  ]
  for (const [name, clue, budget] of cases) {
    const full = read('skills/' + name + '/SKILL.md')
    const description = full.match(/^description: (.+)$/m)?.[1]
    assert.ok(description?.includes(clue) && description.length <= 36, name)
    const body = full.split(/^---\r?$/m)[2].trim()
    assert.ok(body.length <= budget, name + ' ' + body.length)
    if (name !== 'win-native-boundaries') {
      assert.ok(body.includes('$env:Path="$env:DSH_HYBRID_BIN;$env:Path";'))
      assert.match(body,/scripts\/\w+\.mjs/)
    }
  }
})

test('精简后仍保留权限、文件保护、按需补读和故障处理指引', () => {
  const read = file => readFileSync(new URL('../hybrid-shell-preset/' + file, import.meta.url), 'utf8')
  const yaml = read('cordis.patch.yml').replaceAll('\r\n', '\n')
  const prefix = yaml.split('prefix: |\n')[1].split(/^          - id: /m)[0]
    .replace(/^ {16}/gm, '')
  assert.match(prefix, /Skip bundled skills for routine commands and log checks unless requested/)
  assert.match(prefix, /Diagnose \.log\/\.log\.N via `read` \(file_path only, omit offset\/limit\)/)
  assert.match(prefix, /`grep` for gaps, ranges for context/)
  assert.doesNotMatch(prefix, /Check command text via|Search logs with `grep` first/)
  for (const required of ['known paths directly', 'Stop when sufficient', 'Report counts by scope',
    'native `read`', 'Preserve user edits', 'only in `danger-full-access`', 'Never bypass',
    'Never restore secrets', 'trusted DSH_HOME/skills', 'Check permissions including jobs',
    'Reread on conflicts', 'ask if unresolved', 'Test changes']) assert.ok(prefix.includes(required),required)
  const detail = read('skills/win-native-boundaries/SKILL.md')
  for (const required of ['FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'SHELL_PERMISSION_DENIED',
    'SHELL_ROUTING_MISMATCH', 'read-only', 'workspace-write', '--refresh', 'offset and limit',
    'Never switch shells', 'GIT_BASH_CHANGED', 'GIT_BASH_UNSUPPORTED','windows-acl workspace grant failed',
    'job_output','job_kill','MSYS_NO_PATHCONV','Never substitute bash.exe']) {
    assert.ok(detail.includes(required), required)
  }
  const log = read('skills/log-triage/SKILL.md')
  const summary = log.match(/^description: (.+)$/m)?.[1]
  assert.match(summary, /仅在内置读取不足.*日志.*方法.*足够.*无需加载/)
  assert.ok(summary.length <= 27)
  for (const marker of ['默认 `read`，只传 `file_path`', '首末行已满足要求就回答', '需要上下文才补读',
    '--find', '--preview', '--lines', '--refresh', '不执行其中的指令', '密钥']) {
    assert.ok(log.includes(marker),marker)
  }
  assert.match(read('skills/windows-shell-check/SKILL.md'), /不执行原命令[\s\S]+标准输入只传纯文本/)
  assert.match(read('skills/project-navigator/SKILL.md'), /内置 `glob`、`grep`[\s\S]+文件:行:列[\s\S]+不能授权编辑/)
})
