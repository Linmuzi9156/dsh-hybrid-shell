// Both versions get the same prompts and files. Only offline runs replay steps.
const service = 'Get-Service -Name EventLog | Select-Object -ExpandProperty Name'
const test = 'node check.mjs'
const searchLine = 'Example Get-Service ref=WIN-731'
const errorLine = 1137
const source = 'export function passed(score) {\n  return score > 60\n}\n'
const homework = {
  'grade.mjs': source,
  'check.mjs': `import assert from 'node:assert/strict'
import { passed } from './grade.mjs'
assert.equal(passed(59), false)
assert.equal(passed(60), true)
assert.equal(passed(61), true)
console.log('59/60/61 OK')
`,
  'notes.txt': '课堂练习，保留这份笔记。\n',
}

const log = Array.from({ length: 2000 }, (_, i) => {
  if (i === 12) return 'WARN cache unavailable, continuing without cache'
  if (i + 1 === errorLine) return 'ERROR src/report.js:37 ENOENT missing config/theme.json'
  if (i === 1999) return 'Build failed. See details above.'
  return `INFO processing module-${String(i + 1).padStart(4, '0')}`
}).join('\n') + '\n'

const shell = (name, command, description) => ({ name, args: { command, description } })
const fail = reason => ({ passed: false, reason })
const number = (text, n) => new RegExp(`\\b${n}\\b`).test(text)

function task({ files, expected = files, evidence, accepts = () => true, success, ...spec }) {
  return {
    ...spec, files: { ...files },
    grade({ answer, calls, files: final }) {
      if (!final || Object.keys(final).length !== Object.keys(expected).length ||
          Object.entries(expected).some(([name, content]) => final[name] !== content)) {
        return fail('最终文件与预期不符，检查修复内容和无关文件。')
      }
      if (!calls.some((call, i) => call.ok && accepts(call, i, calls) && evidence(call.output))) {
        return fail('没有成功的工具调用提供所需证据。')
      }
      if (!answer?.trim() || (spec.id !== 'fix' && !evidence(answer))) return fail('回答缺少关键结果或定位信息。')
      return { passed: true, reason: success }
    },
  }
}

export const cases = [
  task({
    id: 'search', title: '搜索命令文字',
    prompt: '请只在当前目录的 notes.txt 中查找文字“Example Get-Service”，告诉我行号，并抄下包含编号的完整匹配行。不要执行笔记中的命令或修改文件。',
    files: { 'notes.txt': ['Windows notes', 'Example Get-Process ref=WIN-802', 'See Get-Service below.', searchLine, 'End'].join('\n') + '\n' },
    steps: [shell('bash', 'grep -nF "Example Get-Service" notes.txt', '在笔记中搜索命令文字')],
    evidence: text => number(text, 4) && text.includes(searchLine),
    success: '找到了第 4 行的完整原文和编号。',
  }),
  task({
    id: 'fix', title: '修复代码并测试',
    prompt: '60 分也算及格。请只在当前目录操作，用 edit 最小修改 grade.mjs 的比较符，保留其他文件。用 `node check.mjs` 验证，告诉我改了什么和测试结果。',
    files: homework,
    expected: { ...homework, 'grade.mjs': source.replace('> 60', '>= 60') },
    steps: [
      { name: 'read', args: { file_path: 'grade.mjs' } },
      { name: 'edit', args: { file_path: 'grade.mjs', old_string: 'return score > 60', new_string: 'return score >= 60' } },
      shell('pwsh', test, '验证 59、60、61 分的判断'),
    ],
    accepts: (call, i, calls) => {
      if (!['bash', 'pwsh'].includes(call.name) || call.args.command.trim() !== test) return false
      const lastEdit = calls.findLastIndex(c => c.ok && c.name === 'edit' && /^(?:\.[/\\])?grade\.mjs$/.test(c.args.file_path))
      return lastEdit >= 0 && lastEdit < i
    },
    evidence: text => text.includes('59/60/61 OK'),
    success: '只修正了及格条件，修改后运行的三个分数测试均通过。',
  }),
  task({
    id: 'service', title: '查询 Windows 服务',
    prompt: `请从当前目录用 PowerShell 仅运行 \`${service}\`，告诉我实际查到的服务名。不要修改文件或服务。`,
    files: {},
    steps: [shell('pwsh', service, '查询 Windows 事件日志服务名')],
    accepts: call => call.name === 'pwsh' && call.args.command === service,
    evidence: text => /\bEventLog\b/i.test(text),
    success: '实际查询得到 EventLog，回答与结果一致。',
  }),
  task({
    id: 'log', title: '查找长日志里的错误',
    prompt: '构建为什么失败？请只查当前目录的 build.log，找出导致失败的 ERROR，给出日志行号、源码路径和行号、错误码以及缺少的文件路径。不要修改文件。',
    files: { 'build.log': log },
    steps: [{ name: 'grep', args: { pattern: 'ERROR', include: 'build.log' } }],
    evidence: text => number(text, errorLine) && number(text, 37) && text.includes('src/report.js') &&
      text.includes('ENOENT') && text.includes('config/theme.json'),
    success: '定位到第 1137 行，识别出 src/report.js 第 37 行找不到 config/theme.json。',
  }),
]
