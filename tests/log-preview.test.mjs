import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactLogPreview } from '../hybrid-shell-preset/guard/log-preview.js'
import { cases } from '../scripts/bench-cases.mjs'

const build = cases.find(task => task.id === 'log').files['build.log'].trimEnd().split('\n')
const progress = (count, start = 1) =>
  Array.from({ length: count }, (_, i) => `[INFO] Indexing item ${start + i}`)

// Matches dsh-tool-fs read-render's formatReadOutput.
function read(lines, footer = `(End of file - total ${lines.length} lines)`) {
  return [
    '<path>D:/test/build.log</path>', '<type>file</type>', '<content>',
    ...lines.map((line, i) => `${i + 1}: ${line}`),
    '', footer, '</content>',
  ].join('\n')
}

test('长日志预览保留警告、错误、失败总结和每段首尾两行，标明原始范围和恢复方式', () => {
  const input = read(build)
  const short = compactLogPreview(input)
  assert.ok(short.length < input.length / 10)
  const lines = short.split('\n')
  for (const i of [1, 2, 11, 12, 13, 14, 15, 1135, 1136, 1137, 1138, 1139, 1998, 1999, 2000]) {
    assert.ok(lines.includes(`${i}: ${build[i - 1]}`))
  }
  const gaps = [...short.matchAll(/omitted progress lines (\d+-\d+)\. Use read with offset and limit/g)]
  assert.deepEqual(gaps.map(match => match[1]), ['3-10', '16-1134', '1140-1997'])
  assert.deepEqual(lines.slice(0, 3), input.split('\n').slice(0, 3))
  assert.deepEqual(lines.slice(-3), input.split('\n').slice(-3))
  assert.equal(compactLogPreview(short), short)
})

test('按字节或按行数截断的返回仍保留原始续读位置，不补入超出窗口的内容', () => {
  for (const [count, footer] of [
    [1826, '(Output capped. Showing lines 1-1826. Use offset=1827 to continue.)'],
    [1500, '(Showing lines 1-1500 of 2000. Use offset=1501 to continue.)'],
  ]) {
    const input = read(build.slice(0, count), footer).replace('build.log', 'build.LOG')
    const short = compactLogPreview(input)
    assert.ok(short.length < input.length / 10)
    assert.ok(short.includes('1137: ' + build[1136]))
    assert.ok(short.endsWith(`${count}: ${build[count - 1]}\n\n${footer}\n</content>`))
    assert.ok(!short.includes(build.at(-1)))
  }
})

test('其他严格递增的进度也可合并，警告、堆栈、可疑后缀、空行及未知文本原样保留', () => {
  const details = [
    'WARN timeout', 'ERROR EIO', 'Exception: bad input', '    at run (src/index.ts:48:20)',
    'FATAL', '警告', '', 'INFO processing module-0111 failed', 'INFO processing module-0112 ',
    '[INFO] Indexing item 111\u001b[0m', 'INFO processing module-0114 ... (line truncated to 2000 chars)',
  ]
  const input = read([...progress(110), ...details, ...progress(110, 122)])
  const short = compactLogPreview(input)
  assert.ok(short.length < input.length / 2)
  assert.ok(short.includes(details.map((line, i) => `${i + 111}: ${line}`).join('\n')))
})

test('异常编号、前缀、位宽或进度类型变化均保留交界处两侧的原文', () => {
  const input = read([
    ...progress(100), ...progress(20, 100), ...progress(20, 500),
    ...progress(20, 520).map(line => line.replace('item', 'file')),
    ...progress(20, 540).map(line => line.replace('item ', 'file 0')),
    ...progress(40, 560).map(line => line.replace('Indexing item ', 'loading file 0')),
  ])
  const short = compactLogPreview(input)
  assert.ok(short.length < input.length / 2)
  const lines = input.split('\n')
  for (const boundary of [100, 120, 140, 160, 180]) {
    assert.ok(short.includes(lines.slice(boundary + 1, boundary + 5).join('\n')))
  }
})

test('分数型进度只在分母固定、分子有效且逐次加一时合并', () => {
  const run = (start, total, count) =>
    Array.from({ length: count }, (_, i) => `INFO processing ${start + i}/${total}`)
  const input = read([...run(0, 200, 101), ...run(101, 210, 110), ...run(211, 210, 12)])
  const short = compactLogPreview(input)
  assert.deepEqual([...short.matchAll(/omitted progress lines (\d+-\d+)/g)].map(m => m[1]),
    ['4-99', '104-209'])
  const lines = short.split('\n')
  for (const i of [0, 100, 101, 210, 211, 218, 222]) {
    assert.ok(lines.includes(`${i + 1}: INFO processing ${i}/${i <= 100 ? 200 : 210}`))
  }
  for (const atypical of [
    run(1, 0, 200), run(1, '0200', 200),
    run(1, 200, 200).map(line => line + ' retry'),
    run(1, 200, 200).map((line, i) => line.replace('/200', '/' + (i + 1))),
    run(1, 500, 400).filter((_, i) => i % 2 === 0),
  ]) {
    assert.equal(compactLogPreview(read(atypical)), read(atypical))
  }
})

test('保留小文件、短进度段、重复重试、错误和非严格进度格式', () => {
  for (const lines of [
    progress(50),
    Array.from({ length: 30 }, () => progress(9)).flat(),
    Array(200).fill('INFO processing module-0001'),
    progress(200).map(line => line.replace('INFO', 'WARN')),
    progress(200).map(line => line + ' failed'),
    progress(200).map(line => line + ' // code'),
  ]) {
    assert.equal(compactLogPreview(read(lines)), read(lines))
  }
})

test('源码路径、裸文本、未知或损坏的 DSH 格式均不处理', () => {
  const valid = read(build)
  for (const input of [
    build.join('\n'),
    valid.replace('build.log', 'build.log.js'),
    valid.replace('<type>file', '<type>directory'),
    valid.replace('<content>', '<content attr="value">'),
    valid.replace('2: INFO', '4: INFO'),
    valid.replace('1: INFO', '2: INFO'),
    valid.replace('total 2000', 'total 1000'),
    valid.replace('(End of file - total 2000 lines)', '(Output capped. Showing lines 1-2000. Use offset=20 to continue.)'),
    valid.replace('</content>', ''),
    valid + '\nother output',
  ]) {
    assert.equal(compactLogPreview(input), input)
  }
})

test('上传下载进度支持固定总量，保留失败、编号断点和文字后缀', () => {
  const lines = Array.from({length: 300}, (_, i) => 'INFO uploading item ' + (i + 1) + '/300 OK')
  lines[49] += ' failed'
  lines[90] = 'INFO uploading item 90/300 OK'
  lines[150] = 'INFO uploading item 151/300'
  lines[190] += ' extra'
  const text = compactLogPreview(read(lines))
  for (const i of [49,50,51,90,91,92,150,151,152,190,191,192]) assert.ok(text.includes(i + ': ' + lines[i-1]))
  assert.ok(text.length < read(lines).length / 4)
})

test('数字轮转日志与普通日志折叠同一段进度，保持续读行和路径边界', () => {
  const base = read(progress(250), '(Showing lines 1-250 of 1200. Use offset=251 to continue.)')
  const compact = compactLogPreview(base)
  assert.ok(compact.length < base.length / 5)
  for (const name of ['build.log.1', 'build.LOG.002', 'build.log.104']) {
    assert.equal(compactLogPreview(base.replace('build.log', name)), compact.replace('build.log', name))
  }
  for (const name of ['build.log.txt', 'build.log.1.txt', 'build.log.gz', 'build.log.1.2', 'build.log.1.js']) {
    const text = base.replace('build.log', name)
    assert.equal(compactLogPreview(text), text)
  }
})

const timed = (i, seconds = i) =>
  new Date(Date.UTC(2026, 5, 4, 9, 0, seconds)).toISOString() + ' INFO processing item ' + i + '/600'

test('带时间戳的严格递增进度保留原始时间、错误上下文、补读位置及文件尾注', () => {
  for (const format of [s => s, s => s.replace('T', ' ').replace('.000Z', ',123'),
    s => '[' + s.slice(11, 19) + '] ' + s.slice(25), s => s.replace('Z', '+08:00')]) {
    const rows = Array.from({length: 600}, (_, i) => format(timed(i + 1)))
    rows[310] = '2026-06-04T09:05:11.000Z ERROR task.js:94 ENOENT'
    const input = read(rows, '(Output capped. Showing lines 1-600. Use offset=601 to continue.)')
    const out = compactLogPreview(input)
    assert.ok(out.length < input.length / 10)
    for (const n of [1,2,309,310,311,312,313,599,600]) assert.ok(out.includes(n + ': ' + rows[n - 1]))
    assert.match(out, /omitted progress lines 3-308/)
    assert.match(out, /omitted progress lines 314-598/)
    assert.match(out, /Use offset=601 to continue/)
    assert.equal(compactLogPreview(out), out)
  }
})

test('时区、日期、精度、时钟倒退、长停顿、跳号、脱敏及额外字段都中断进度段', () => {
  const rows = Array.from({length: 210}, (_, i) => timed(i + 1))
  const edits = [
    line => line.replace('Z', '-07:00'), line => line.replace('06-04', '06-05'),
    line => line.replace('.000Z','Z'), () => timed(101, 45), () => timed(101, 161),
    () => timed(333), line => line + ' 【已隐藏】', line => line + ' retry',
    line => line.replace('09:', '25:'), line => '[' + line, line => line.replace('INFO', 'WARN'),
    line => line.replace('06-04', '02-30'), line => line.replace('Z', '+26:00'),
    line => line.replace('.000Z', '.800Z').replace('processing', 'loading'),
  ]
  for (const change of edits) {
    const input = rows.slice()
    input[100] = change(input[100])
    const out = compactLogPreview(read(input))
    assert.ok(out.includes('101: ' + input[100]), input[100])
    assert.ok(out.includes('100: ' + input[99]) && out.includes('102: ' + input[101]))
  }
  for (const repeated of [s => s.replace('06-04','02-30'), s => s.replace('09:', '25:'),
    s => s.replace('Z', '+26:00'), s => '[' + s, s => s + ' extra']) {
    const input = read(rows.map(repeated))
    assert.equal(compactLogPreview(input), input)
  }
})
