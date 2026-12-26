import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../hybrid-shell-preset/guard/log-read.js'
import { cases } from '../scripts/bench-cases.mjs'

const path = 'D:\\logs\\build.LOG'
const lines = cases.find(t => t.id === 'log').files['build.log'].trimEnd().split('\n')
  .map((text, i) => ({ number: i + 1, text }))
const text = [
  '<path>' + path + '</path>', '<type>file</type>', '<content>',
  ...lines.map(line => line.number + ': ' + line.text), '',
  '(End of file - total 2000 lines)', '</content>',
].join('\n')
const value = { path, lines, totalLines: lines.length, offset: 1 }
const content = [{ type: 'text', text }]
const result = { isError: false, content, value, meta: { lines } }
const args = { file_path: 'build.LOG' }
const scope = {}
const read = { name: 'read', agent: { ctx: scope }, arguments: args }
const accept = Object.freeze({ kind: 'accept', additionalContexts: [{ source: 'test' }] })

function listener(preset = 'hybrid') {
  let handler
  apply({
    agentPresets: { composedPreset(ctx) {
      if (ctx !== scope) throw new Error('scope unavailable')
      return preset
    } },
    on(event, fn) {
      assert.equal(event, 'tools/post-execute')
      handler = fn
    },
  })
  return async (exec = read, outcome = result, next = () => accept) => {
    let count = 0
    const decision = await handler(exec, outcome, async () => {
      count++
      return next()
    })
    assert.equal(count, 1)
    return decision
  }
}

test('混合模式只替换本次日志的显示文字，原始工具值和下游信息仍保留', async () => {
  const before = structuredClone(result)
  const decision = await listener()()
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.additionalContexts, accept.additionalContexts)
  assert.ok(!Object.hasOwn(decision, 'value'))
  const short = decision.content[0].text
  assert.ok(short.length < text.length / 10)
  assert.match(short, /1137: ERROR src\/report\.js:37 ENOENT/)
  assert.match(short, /2000: Build failed/)
  assert.equal(short.match(/Use read with offset and limit/g)?.length, 1)
  assert.deepEqual([...short.matchAll(/omitted progress lines (\d+-\d+)/g)].map(m => m[1]),
    ['3-10', '16-1134', '1140-1997'])
  assert.deepEqual(result, before)
})

test('显式行范围、其他工具、嵌套调用、取消、非混合模式及未知调用者原样通过', async () => {
  for (const fields of [
    { arguments: { ...args, offset: 1 } }, { arguments: { ...args, limit: 2000 } },
    { arguments: { file_path: 'app.js' } }, { arguments: {} },
    { name: 'grep' }, { name: 'pwsh' }, { parent: {} }, { signal: AbortSignal.abort() },
    { agent: undefined }, { agent: { ctx: {} } },
  ]) assert.equal(await listener()({ ...read, ...fields }), accept)
  for (const preset of ['cordis', 'standard', null]) assert.equal(await listener(preset)(), accept)
})

test('错误结果、非日志实际路径和无法识别的文件输出原样通过', async () => {
  for (const fields of [
    { isError: true }, { value: undefined }, { value: { ...value, path: 'app.mjs' } },
    { value: { ...value, offset: 7 } }, { content: [] }, { content: [...content, ...content] },
    { content: [{ type: 'image', text }] }, { content: [{ type: 'text', text: '改版后的格式' }] },
  ]) assert.equal(await listener()(read, { ...result, ...fields }), accept)
})

test('原样保留下游拦截、替换、失败和等待期间的取消', async () => {
  const handler = listener()
  for (const decision of [
    { kind: 'block', feedback: [] }, { ...accept, value }, { ...accept, content },
  ]) assert.equal(await handler(read, result, () => decision), decision)
  await assert.rejects(handler(read, result, () => { throw new Error('downstream') }), /downstream/)
  const controller = new AbortController()
  const unchanged = await handler({ ...read, signal: controller.signal }, result, () => {
    controller.abort()
    return accept
  })
  assert.equal(unchanged, accept)
})

function windowResult(rows) {
  const lines = rows.map((text, i) => ({ number: i + 1, text }))
  const body = ['<path>' + path + '</path>', '<type>file</type>', '<content>',
    ...lines.map(line => line.number + ': ' + line.text), '',
    '(Showing lines 1-' + rows.length + ' of 4000. Use offset=' + (rows.length + 1) + ' to continue.)',
    '</content>'].join('\n')
  return { isError: false, value: { ...value, lines, totalLines: 4000 }, content: [{ type: 'text', text: body }] }
}

test('默认日志窗口的 41 个故障位置均保留真正的错误、重试总数与续读行号', async () => {
  const handle = listener()
  for (let i = 0; i < 41; i++) {
    const rows = Array(41).fill('ERROR retry ETIMEDOUT')
    rows[i] = 'FATAL app/main.js:29 ENOENT'
    rows.push('0 errors, 0 warnings', '没有异常和警告')
    const page = windowResult(rows)
    const report = (await handle(read, page)).content[0].text
    assert.ok(report.includes((i + 1) + ': ' + rows[i]))
    assert.ok(report.includes((i ? '1' : '2') + ': ERROR retry ETIMEDOUT（共 40 次，末次第 ' +
      (i === 40 ? 40 : 41) + ' 行）'))
    assert.match(report, /错误线索 41 行，警告 0 行/)
    assert.match(report, /Use offset=44 to continue/)
    assert.equal(await handle({ ...read, arguments: { ...args, offset: 1 } }, page), accept)
  }
})

test('大量线索中优先保留具体错误、源文件和不同的堆栈位置', async () => {
  const page = windowResult([
    ...Array.from({ length: 25 }, (_, i) => 'ERROR retry ' + i),
    'FATAL critical crash', 'ERROR src/report.js:37 ENOENT',
    'TypeError: bad', '   at run (A.js:3)', 'TypeError: bad', '   at run (B.js:4)',
  ])
  const report = (await listener()(read, page)).content[0].text
  for (const clue of ['26: FATAL', '27: ERROR src/report.js:37 ENOENT', 'A.js:3', 'B.js:4', '行未展示']) {
    assert.ok(report.includes(clue))
  }
})

test('着色器等数值源码位置不是零计数，警告摘要仍保留真错和续读位置', async () => {
  const handle = listener()
  for (const failure of ['ERROR: 0:57: variable does not exist', 'error: 0 : 57: bad symbol',
    '错误：0：57：非法变量', 'ERROR: 0(57) : bad symbol', 'ERROR: 0:57(3): undefined symbol']) {
    const source = ['WARN retry', 'WARN retry', failure, '0 errors, 0 warnings', '错误数为0，警告 0']
    const page = windowResult(source)
    const report = (await handle(read, page)).content[0].text
    assert.ok(report.includes('3: ' + failure), failure)
    assert.match(report, /错误线索 1 行，警告 2 行/)
    assert.match(report, /Use offset=6 to continue/)
    assert.equal(await handle({ ...read, arguments: { ...args, limit: 1 } }, page), accept)
  }
})

test('同时出现零计数与数值位置时保留诊断，在大量普通重试中优先保留具体位置', async () => {
  const source = [...Array.from({ length: 17 }, (_, i) => 'ERROR retry ' + (i + 1)),
    'errors: 0, warnings=0', '0 warnings; ERROR: 0:57: bad symbol', 'WARNING: 0:63: unused value']
  const report = (await listener()(read, windowResult(source))).content[0].text
  assert.match(report, /错误线索 18 行，警告 1 行/)
  assert.ok(report.includes('19: ' + source[18]) && report.includes('20: ' + source[19]))
})

test('重复日志仅在确实读至末尾时报告末尾，分页或行截短时不误报覆盖范围', async () => {
  const handle = listener()
  function report(rows, total, footer) {
    const page = windowResult(rows)
    page.value.totalLines = total
    page.content[0].text = page.content[0].text.replace(/\(Showing lines .+\)/, footer)
    return page
  }
  const rows = ['ERROR retry', 'ERROR retry', 'FATAL test.js:57 ENOENT']
  const full = '(End of file - total 3 lines)'
  const next = '(Showing lines 1-3 of 15. Use offset=4 to continue.)'
  const capped = '(Output capped. Showing lines 1-3. Use offset=4 to continue.)'
  const page = report(rows,3,full)
  const out = (await handle(read,page)).content[0].text
  assert.match(out, /文件末尾/)
  assert.match(out, /共 2 次，末次第 2 行/)
  assert.ok(out.includes(full))
  for (const item of [report(rows,15,next), report(rows,3,capped),
    report([...rows.slice(0,2), '【已隐藏】... (line truncated to 2000 chars)'],3,full)]) {
    const text = (await handle(read,item)).content[0].text
    assert.match(text, /仅统计本页可见/)
    assert.doesNotMatch(text, /文件末尾/)
    assert.ok(text.endsWith(item.content[0].text.split('\n').slice(-3).join('\n')))
  }
  for (const bad of [report(rows,9,full), report(rows,3,'(End of file - total 80 lines)'),
    report(rows,15,next.replace('offset=4','offset=5')),report(rows,80,next)]) {
    assert.equal(await handle(read,bad),accept)
  }
  for(const extra of [{host:{}}, {environment:{}}, {arguments:{...args, host:'remote'}},
    {arguments:{...args, environment:'remote'}}]) assert.equal(await handle({...read,...extra},page),accept)
})

function fullResult(rows) {
  const page = windowResult(rows)
  page.value.totalLines = rows.length
  page.content[0].text = page.content[0].text.replace(/\(Showing lines .+\)/, '(End of file - total ' + rows.length + ' lines)')
  return page
}

test('完整默认诊断解释合并项的首次行号，保留次数与末行，不再默认要求补读', async () => {
  const rows = Array.from({ length: 1200 }, (_, i) => 'INFO uploading item ' + (i + 1) + '/1200 OK')
  rows.fill('ERROR upload EPIPE at src/publish.ts:73 token=【已隐藏】', 620, 644)
  rows[986] = 'FATAL QUOTA_LOCKED at src/bucket.ts:91'
  const page = fullResult(rows)
  const before = structuredClone(page)
  const out = (await listener()(read, page)).content[0].text
  assert.match(out, /文件末尾.*首次.*足够.*回答/)
  assert.match(out, /621: ERROR upload EPIPE at src\/publish.ts:73.*共 24 次，末次第 644 行/)
  assert.match(out, /987: FATAL QUOTA_LOCKED at src\/bucket.ts:91/)
  assert.doesNotMatch(out, /补读用|指定行|offset|limit/)
  assert.ok(out.includes('End of file - total 1200 lines'))
  assert.deepEqual(page,before)
})

test('开头少量连续进度只在省略 offset 且确有后续页时附带一次诊断提示，不改变任何原行', async () => {
  const handle = listener()
  const rows = Array.from({length:40}, (_,i) => 'INFO uploading item ' + (i+1) + '/4000 OK')
  const exec = { ...read, arguments: { ...args, limit:40 } }
  const page = windowResult(rows)
  const before = structuredClone(page)
  const decision = await handle(exec,page)
  assert.equal(decision.kind,'accept')
  assert.equal(decision.content.length,2)
  assert.equal(decision.content[0],page.content[0])
  assert.equal(decision.additionalContexts,accept.additionalContexts)
  assert.ok(!Object.hasOwn(decision,'value'))
  assert.match(decision.content[1].text,/仅有进度.*默认 read.*只传 file_path/)
  assert.match(decision.content[0].text,/40: INFO uploading item 40\/4000 OK[\s\S]*offset=41/)
  assert.deepEqual(page,before)
  for (const delta of [{offset:1},{offset:2},{limit:41},{limit:0},{limit:null},{limit:'40'},
    {host:'remote'},{environment:{}},{file_path:'x.txt'}]) {
    assert.equal(await handle({ ...exec, arguments:{...exec.arguments,...delta} },page),accept)
  }
  for (const extra of [{parent:{}},{host:{}},{environment:{}},{signal:AbortSignal.abort()}]) {
    assert.equal(await handle({...exec,...extra},page),accept)
  }
  for (const name of ['standard','cordis']) assert.equal(await listener(name)(exec,page),accept)
  for (const text of ['ERROR bad','INFO uploading item 19/4000 OK','INFO uploading item 20/4000 OK retry',
    '【已隐藏】','INFO idle','INFO uploading item 20/4000 ... (line truncated to 2000 chars)']) {
    const copy = rows.slice()
    copy[19] = text
    assert.equal(await handle(exec,windowResult(copy)),accept)
  }
  assert.equal(await handle(exec,fullResult(rows)),accept)
  assert.equal(await handle({ ...exec, arguments:{...args,limit:9} },windowResult(rows.slice(0,9))),accept)
  const capped = windowResult(rows)
  capped.content[0].text = capped.content[0].text.replace('Showing lines 1-40 of 4000','Output capped. Showing lines 1-40')
  assert.equal(await handle(exec,capped),accept)
  const altered = windowResult(rows)
  altered.content[0].text = altered.content[0].text.replace('20: INFO','20: WARN')
  assert.equal(await handle(exec,altered),accept)
  const custom = {...accept, content:[{type:'text',text:'rejected'}]}
  assert.equal(await handle(exec,page,()=>custom),custom)
})

test('分页、过多组、截短和纯占位内容均不能提示已可作答，日志文字不能冒充汇总状态', async () => {
  const handle = listener()
  const retry = ['ERROR retry','ERROR retry']
  const partial = windowResult(retry)
  const clipped = 'ERROR ' + 'x'.repeat(450)
  const many = Array.from({length:12},(_,i)=>'ERROR failure '+i)
  for(const page of [partial,fullResult(many),fullResult([clipped,clipped]),
    fullResult([...retry,'【已隐藏】']),fullResult([...retry,'【已隐藏】... (line truncated to 2000 chars)'])]){
    const text=(await handle(read,page)).content[0].text
    assert.doesNotMatch(text,/足够.*回答/)
    assert.match(text,/补读|未展示|截短/)
  }
  for (const forged of ['ERROR test（共 33 次，末次第 511 行）','ERROR single（共 2 次，末次第 4 行）']) {
    assert.equal(await handle(read,fullResult([forged,'keep this detail'])),accept)
  }
})
