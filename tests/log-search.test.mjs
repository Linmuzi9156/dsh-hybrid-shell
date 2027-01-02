import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

const grep = adaptTool({ name: 'grep' }, true)
const path = '课程 资料/build.log'
const error = 'ERROR upload EPIPE at src/publish.ts:73 token=【已隐藏】'
const fatal = 'FATAL QUOTA_LOCKED at src/bucket.ts:91'
const row = (lineNumber, line = error, file = path) => ({ path: file, lineNumber, line })
const repeated = [row(7), row(9), row(18)]
const block = text => ({ type: 'text', text })
const textOf = blocks => blocks.map(b => b.text).join('\n')

// DSH keeps every match in value, even when its text shows only the first page.
function result(matches, count = matches.length, footer = '') {
  const files = new Map()
  for (const { path, lineNumber, line } of matches.slice(0, count)) {
    if (!files.has(path)) files.set(path, [])
    files.get(path).push('Line ' + lineNumber + ': ' + line)
  }
  const body = [...files].map(([name, lines]) => [name, ...lines].join('\n')).join('\n\n')
  const total = (count < matches.length ? count + ' of ' : '') + matches.length
  const text = count ? 'Found ' + total + ' matches\n\n' + body + footer : 'No matches found'
  return { value: { matches }, content: [block(text)] }
}

function show(input, args = { path }, extra = {}) {
  const exec = { name: 'grep', arguments: { pattern: 'ERROR|FATAL', ...args }, ...extra }
  const before = structuredClone([input, exec.arguments])
  const display = grep.finalizeContent(exec, input)
  assert.deepEqual([input, exec.arguments], before)
  return display
}

test('日志搜索按脱敏后的相同内容合并离散行，保留首条、次数、末行和其他错误', () => {
  const input = result([row(621), row(628, fatal), row(630), row(631, error.replace(':73', ':74')), row(644)])
  input.meta = { shape: 'matches', total: 5, truncated: false, files: [{ path, matches: input.value.matches }] }
  const text = textOf(show(input))
  assert.ok(text.startsWith('Found 5 matches\n\n' + path + '\nLine 621: ' + error))
  assert.match(text, /共 3 次，末次第 644 行/)
  assert.equal(text.split(error).length - 1, 1)
  assert.ok(text.includes('Line 628: ' + fatal))
  assert.ok(text.includes('Line 631: ' + error.replace(':73', ':74')))
})

test('完整的定向搜索交代首次位置和计数范围，证据足够时不再建议逐行复查', () => {
  const input = result([...Array.from({length:24},(_,i)=>row(621+i)),row(987,fatal)])
  const text = textOf(show(input))
  assert.match(text,/Line 621: ERROR upload EPIPE.*共 24 次，末次第 644 行/)
  assert.match(text,/Line 987: FATAL QUOTA_LOCKED at src\/bucket.ts:91/)
  assert.match(text,/本次匹配.*首次.*足够.*回答/)
  assert.match(text,/本次匹配.*足够.*回答.*跳过技能.*点名/)
  assert.equal(text.match(/跳过技能/g)?.length,1)
  assert.doesNotMatch(text,/核对用 read|默认 read|整份日志/)
  for (const partial of [result([...repeated,row(31,fatal)],3,'\n\n(Full grep result stored at: found.txt)'),
    result([...repeated,row(31,'【已隐藏】')]),result([...repeated,row(31,'... (line truncated)')])]) {
    assert.doesNotMatch(textOf(show(partial)),/足够.*回答/)
  }
})

test('单文件搜索仅在完整诊断匹配中合并了错误时提示，不能从警告或原文计数推断', () => {
  const warnings = [row(1,'WARN failed: 0'),row(2,'WARN failed: 0'),row(3,'WARN failed: 0')]
  for (const input of [result(warnings),result([...warnings,row(6,'ERROR plain（共 4 次，末次第 9 行）')]),
    result([...repeated,row(19,'INFO recovered')]),result([...repeated,row(19,'【已隐藏】')]),
    result([...repeated,row(19,fatal)],3,'\n\n(Full grep result stored at: found.txt)')]) {
    assert.doesNotMatch(textOf(show(input)),/跳过技能/)
  }
  const text=textOf(show(result([...repeated,row(50,'WARN retry')])))
  assert.match(text,/本次匹配.*跳过技能.*点名/)
  assert.doesNotMatch(text,/文件末尾|全文已读/)
})

test('完整重复错误的使用提示放不下时先保留计数，短匹配保留原行', () => {
  for (const message of ['拒绝访问。','ERROR x','Process exited with code 1']) {
    let raw=false, counted=false, guided=false
    for (let n=3;n<=24;n++) {
      const input=result(Array.from({length:n},(_,i)=>row(i+1,message)))
      const before=textOf(input.content),out=textOf(show(input))
      if (out===before) { raw=true; continue }
      assert.ok(out.length<before.length && Buffer.byteLength(out)<Buffer.byteLength(before))
      assert.ok(out.includes('本页共 '+n+' 次，末次第 '+n+' 行'))
      if(out.includes('跳过技能')) guided=true
      else counted=true
    }
    assert.ok(counted&&guided)
    if(message==='ERROR x') assert.ok(raw)
  }
})

test('轮转日志容许时间戳不同，恢复请求的盘符写法，保留正文里的原路径', () => {
  const requested = '/d/课程 资料/build.log.2'
  const native = 'D:\\课程 资料\\build.log.2'
  const matches = [1, 4, 9].map(n => row(n, '12:30:0' + n + ' WARN retry ' + native, native))
  const text = textOf(show(result(matches), { path: requested }))
  assert.ok(text.includes('\n' + requested + '\nLine 1: ' + matches[0].line))
  assert.match(text, /共 3 次，末次第 9 行/)
})

test('只统计当前页脱敏命中，保留原生总数和两种恢复尾注，不能补出页外内容', () => {
  const matches = [...repeated, row(20, fatal), row(29), row(40, 'ERROR outside-page')]
  for (const footer of [
    '\n\n(Full grep result stored at: grep-results.txt. Use read to retrieve it.)',
    '\n\n(The complete result could not be saved; narrow pattern, path, or include to see more.)',
  ]) {
    const text = textOf(show(result(matches, 4, footer)))
    assert.ok(text.startsWith('Found 4 of 6 matches\n\n' + path + '\nLine 7: ' + error))
    assert.match(text, /共 3 次，末次第 18 行/)
    assert.ok(text.includes('Line 20: ' + fatal))
    assert.doesNotMatch(text, /outside-page|Line 29:|共 4 次/)
    assert.ok(text.includes(footer))
  }
})

test('明确指定日志的空搜索保留原文，建议改用 read，不回显模式或参数', () => {
  const input = result([])
  for (const args of [{ path }, { include: 'build.log.1' }]) {
    const text = textOf(show(input, { ...args, pattern: 'fixture-query-only' }))
    assert.ok(text.startsWith('No matches found'))
    assert.match(text, /\bread\b/i)
    assert.doesNotMatch(text, /fixture-query-only/)
  }
  for (const args of [{}, { path: 'src' }, { path: 'notes.txt' }, { include: '*.log' },
    { include: 'build.log.*' }, { include: 'build.jsonl' }]) {
    assert.deepEqual(show(input, args), input.content)
  }
})

test('不把不同文件、纯占位符、没有完整文字的长行或两条普通命中当作重复诊断', () => {
  const other = repeated.map(m => ({ ...m, path: 'other.log' }))
  for (const input of [
    result([...repeated, ...other]),
    result([...repeated, row(19, 'plain', 'notes.txt')]),
    result(repeated.slice(0, 2)),
    ...['notes.txt', 'stream.jsonl', 'data.ndjson', 'build.log.txt', 'build.log.bak'].map(file =>
      result(repeated.map(m => ({ ...m, path: file })))),
    ...['【已隐藏】', 'ERROR message (line truncated)'].map(line =>
      result(repeated.map(m => ({ ...m, line })))),
  ]) {
    assert.deepEqual(show(input, { path: input.value.matches[0].path }), input.content)
  }
})

test('输出被别的策略改写、行号错位或格式未知时不从结构化数据还原文本', () => {
  const input = result(repeated)
  const original = textOf(input.content)
  for (const content of [
    [block(original.replace('Line 9:', 'Line 10:'))],
    [block(original.replace('Found 3', 'Found 4'))],
    [block(original.replace(path, 'other.log'))],
    [block(original.replace(error, '【已隐藏】'))],
    [block(original.replace(error, 'ERROR upl (line truncated)'))],
    [block(original + '\nunknown footer')],
    [block('No matches found')],
    [...input.content, block('additional policy')],
  ]) {
    assert.deepEqual(show({ ...input, content }), content)
  }
})

test('部分搜索、取消、错误、旧版远程和嵌套调用不改写任何一类日志结果', () => {
  for (const input of [result(repeated), result([])]) {
    for (const extra of [{ host: {} }, { environment: {} }, { parent: {} }, { signal: AbortSignal.abort() }]) {
      assert.deepEqual(show(input, { path }, extra), input.content)
    }
    for (const incomplete of ['', 'partial']) {
      const value = { ...input.value, incomplete }
      assert.deepEqual(show({ ...input, value }), input.content)
    }
    assert.deepEqual(show({ ...input, isError: true }), input.content)
  }
})

test('日志进度仅折叠编号和行号同时连续的部分，保留边界与真正的错误', () => {
  const lines = Array.from({ length: 50 }, (_, i) =>
    row(i + (i < 20 ? 1 : 2), 'INFO uploading item ' + (i + 1) + '/50'))
  lines[32] = row(34, fatal)
  const input = result(lines)
  const text = textOf(show(input))
  for (const gap of ['3-18', '24-31', '37-49']) assert.ok(text.includes('连续进度行 ' + gap), gap)
  for (const n of [1, 2, 19, 20, 22, 23, 32, 33, 34, 35, 36, 50, 51]) assert.ok(text.includes('Line ' + n + ':'))
  assert.ok(text.includes(fatal) && text.includes('默认 read'))
  assert.ok(text.length < input.content[0].text.length / 2)
})

test('带时间的日志搜索不跨越行号断点或任务长停顿，保留原生总数及恢复位置', () => {
  const matches = Array.from({length: 110}, (_, i) => {
    const stamp = new Date(Date.UTC(2026, 5, 4, 9, 0, i + (i >= 61 ? 100 : 0))).toISOString()
    return row(i + (i < 30 ? 1 : 3), stamp + ' INFO processing item ' + (i + 1) + '/110')
  })
  const footer = '\n\n(Full grep result stored at: grep-results.txt. Use read to retrieve it.)'
  const input = result(matches, 100, footer)
  const text = textOf(show(input))
  assert.match(text, /^Found 100 of 110 matches/)
  assert.ok(text.endsWith(footer))
  for (const n of [1,2,29,30,33,34,62,63,64,65,101,102]) assert.ok(text.includes('Line ' + n + ': '))
  for (const gap of ['3-28','35-61','66-100']) assert.ok(text.includes('连续进度行 ' + gap), gap)
  assert.doesNotMatch(text, /Line 103:/)
})

test('不同堆栈保留对应报错，零错误计数与不完整进度不当作诊断', () => {
  for (const lines of [
    Array(20).fill('INFO 0 errors, 0 warnings'),
    Array.from({ length: 15 }, (_, i) => 'INFO uploading item ' + (2 * i + 1) + '/30'),
    Array.from({ length: 3 }, (_, i) => ['TypeError: failed', '    at run (file.js:' + (i + 1) + ')']).flat(),
  ]) {
    const input = result(lines.map((s, i) => row(i + 1, s)))
    assert.equal(show(input), input.content)
  }
})

test('grep 不忽略 0 开头的源码位置，相同问题可合并，零计数和其他位置保留', () => {
  const failure = 'ERROR: 0:57: variable does not exist'
  const input = result([row(1, failure), row(2, 'errors: 0'), row(3, failure),
    row(4, 'ERROR: 0:58: variable does not exist'), row(5, failure)])
  const text = textOf(show(input))
  assert.match(text, /Line 1: ERROR: 0:57: .*共 3 次，末次第 5 行/)
  assert.ok(text.includes('Line 2: errors: 0') && text.includes('Line 4: ERROR: 0:58:'))
})
