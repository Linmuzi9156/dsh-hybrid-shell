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

test('不同的错误和堆栈即使超过旧版组数上限也全部保留', async () => {
  const rows = [
    ...Array.from({ length: 25 }, (_, i) => 'ERROR retry ' + i),
    'FATAL critical crash', 'ERROR src/report.js:37 ENOENT',
    'TypeError: bad', '   at run (A.js:3)', 'TypeError: bad', '   at run (B.js:4)',
  ]
  assert.equal(await listener()(read, windowResult(rows)), accept)
  const report = await display([...rows, ...Array(80).fill('WARN retry')])
  assert.ok(report.includes('共 80 次，末次第 111 行'))
  for (const [i, line] of rows.entries()) assert.ok(report.includes('\n' + (i + 1) + ': ' + line + '\n'))
})

test('着色器等数值源码位置不是零计数，警告摘要仍保留真错和续读位置', async () => {
  const handle = listener()
  for (const failure of ['ERROR: 0:57: variable does not exist', 'error: 0 : 57: bad symbol',
    '错误：0：57：非法变量', 'ERROR: 0(57) : bad symbol', 'ERROR: 0:57(3): undefined symbol']) {
    const source = ['WARN retry', 'WARN retry', failure, '0 errors, 0 warnings', '错误数为0，警告 0']
    assert.equal(await handle(read, windowResult(source)), accept)
    const page = windowResult([...source, ...Array(20).fill('WARN retry')])
    const report = (await handle(read, page)).content[0].text
    assert.ok(report.includes('3: ' + failure), failure)
    assert.match(report, /错误线索 1 行，警告 22 行/)
    assert.match(report, /Use offset=26 to continue/)
    assert.equal(await handle({ ...read, arguments: { ...args, limit: 1 } }, page), accept)
  }
})

test('同时出现零计数与数值位置时保留诊断，在大量普通重试中优先保留具体位置', async () => {
  const source = [...Array.from({ length: 17 }, (_, i) => 'ERROR retry ' + (i + 1)),
    'errors: 0, warnings=0', '0 warnings; ERROR: 0:57: bad symbol', 'WARNING: 0:63: unused value',
    ...Array(24).fill('ERROR retry 1')]
  const report = (await listener()(read, windowResult(source))).content[0].text
  assert.match(report, /错误线索 42 行，警告 1 行/)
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
  const repeated = 'ERROR retry ' + 'x'.repeat(300)
  const rows = [repeated, repeated, 'FATAL test.js:57 ENOENT']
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

async function display(rows) {
  const page = fullResult(rows)
  const before = structuredClone(page)
  const result = await listener()(read, page)
  assert.deepEqual(page, before)
  if (!result.content) return page.content[0].text
  const text = result.content[0].text
  assert.ok(text.length < page.content[0].text.length)
  assert.ok(Buffer.byteLength(text) < Buffer.byteLength(page.content[0].text))
  return text
}

test('短日志保留脱敏逐行内容，摘要连同提示必须真正变短', async () => {
  for (const end of ['拒绝访问。', 'Access is denied.', '系统找不到指定的路径。', 'Process exited with code 1',
    'Build succeeded.', '校验未通过', 'ERROR 4', '【已隐藏】', '... (line truncated to 2000 chars)']) {
    const rows = ['WARN retry', 'WARN retry', end]
    for (const page of [fullResult(rows), windowResult(rows)]) {
      assert.equal(await listener()(read, page), accept, end)
    }
  }
  for (let n = 2; n <= 32; n++) {
    const out = await display([...Array(n).fill('WARN x'), '路由已切换'])
    assert.ok(out.includes((n + 1) + ': 路由已切换\n'))
  }
})

test('重复警告前后和中间的陌生状态、自然语言和最终结果不依赖报错词表', async () => {
  for (const end of ['拒绝访问。', 'Access is denied.', '系统找不到指定的路径。', 'Process exited with code 1',
    'Build succeeded.', '校验未通过', '0 errors, 0 warnings', '🟢 已切换到主库', '【已隐藏】']) {
    const rows = ['BEGIN x', ...Array(500).fill('WARN retry'), end, '']
    rows[231] = '退出等待，开始回滚'
    rows[239] = '  at A (demo.js:29)'
    const shown = await display(rows)
    for (const n of [1, 232, 240, 502, 503]) assert.ok(shown.includes('\n' + n + ': ' + rows[n - 1] + '\n'))
    assert.match(shown, /警告 498 行/)
    assert.match(shown, /2: WARN retry（共 497 次，末次第 501 行）/)
    assert.match(shown, /239: WARN retry\n240:   at A/)
    if (end === '校验未通过') {
      assert.match(shown, /零线索不代表成功/)
      assert.doesNotMatch(shown, /足够.*回答/)
    }
    assert.ok(shown.length < 520)
    assert.doesNotMatch(shown, /行未展示/)
  }
})

test('完全相同的连续普通行分段合并，状态切换、堆栈和隐藏行不能被跨过', async () => {
  const rows = [...Array(300).fill('worker idle'), '切换工作区', ...Array(100).fill('worker idle'),
    ...Array(12).fill('【已隐藏】'), ...Array(12).fill('   at run (error.js:5)'),
    ...Array(12).fill('INFO token=【已隐藏】'), '回到原项目。']
  const shown = await display(rows)
  assert.match(shown, /1: worker idle（连续 300 次，末次第 300 行）/)
  assert.match(shown, /301: 切换工作区\n302: worker idle（连续 100 次，末次第 401 行）/)
  assert.match(shown, /错误线索 0 行，警告 0 行/)
  assert.doesNotMatch(shown, /足够.*回答/)
  for (let i = 401; i < rows.length; i++) assert.ok(shown.includes('\n' + (i + 1) + ': ' + rows[i] + '\n'))
  assert.equal(await listener()(read, fullResult(['idle', 'idle', 'idle', 'changed'])), accept)
})

test('跨天的进度混有故障时仍保留时间边界，不合并倒退或跳号的区段', async () => {
  const rows = Array.from({length:80}, (_,i) => new Date(Date.UTC(2026, 5, 4, 23, 59, 20 + i)).toISOString() +
    ' INFO processing item ' + (i + 1) + '/80')
  rows.push(...Array(80).fill('WARN retry'))
  const shown = await display(rows)
  for (const n of [1, 40, 41, 80]) assert.ok(shown.includes(n + ': ' + rows[n - 1]))
  assert.match(shown, /连续进度 1-40/)
  assert.match(shown, /连续进度 41-80/)
})

test('长行不截去末尾，不将前缀相同的不同报错合并', async () => {
  const prefix = 'ERROR ' + 'a'.repeat(850)
  const rows = [prefix + ' A', prefix + ' B', prefix + ' A', '服务恢复。']
  const text = await display(rows)
  assert.ok(text.includes('1: ' + rows[0] + '（共 2 次，末次第 3 行）'))
  assert.ok(text.includes('2: ' + rows[1] + '\n4: 服务恢复。'))
  assert.doesNotMatch(text, /截短/)
})

test('进度与重复故障混排时，保留范围、结果和进度中断点，限量读取不变', async () => {
  const rows = Array.from({ length: 260 }, (_, i) => 'INFO processing item ' + (i + 1) + '/260')
  rows.fill('WARN retry', 19, 40)
  rows[73] = 'INFO processing item 74/260 skipped'
  rows[81] = 'INFO processing item 104/260'
  rows[188] = 'INFO processing item 189/260 【已隐藏】'
  rows[222] = '停止，保留旧包。'
  const text = await display(rows)
  assert.match(text, /20: WARN retry（共 21 次，末次第 40 行）/)
  for (const n of [74, 82, 189, 223, 260]) assert.ok(text.includes(n + ': ' + rows[n - 1]))
  assert.match(text, /进度.*1-19/)
  assert.doesNotMatch(text, /进度[^\n]*\b41-188\b/)
  assert.ok(text.length < 1000)
  for (const extra of [{ offset: 1 }, { limit: 260 }]) {
    assert.equal(await listener()({ ...read, arguments: { ...args, ...extra } }, fullResult(rows)), accept)
  }
})

test('多组、空行、相似行和不可识别的进度一起出现时不丢失任何单独一行', async () => {
  for (let first = 0; first < 35; first++) {
    const rows = Array.from({ length: 125 }, (_, i) => i % 3 ? 'WARN retry' : 'WARN job ' + i)
    rows.splice(first, 0, '状态 ' + first, '', 'new format ' + first, '处理结果未知。')
    rows.push('WARN 后台限速', 'Process exited with code -2')
    const out = await display(rows)
    for (const [i, line] of rows.entries()) {
      if (line !== 'WARN retry') assert.ok(out.includes('\n' + (i + 1) + ': ' + line + '\n'), line)
    }
  }
})

test('完整默认诊断解释合并项的首次行号，保留次数与末行，不再默认要求补读', async () => {
  const rows = Array.from({ length: 1200 }, (_, i) => 'INFO uploading item ' + (i + 1) + '/1200 OK')
  rows.fill('ERROR upload EPIPE at src/publish.ts:73 token=【已隐藏】', 620, 644)
  rows[986] = 'FATAL QUOTA_LOCKED at src/bucket.ts:91'
  const page = fullResult(rows)
  const before = structuredClone(page)
  const out = (await listener()(read, page)).content[0].text
  assert.match(out, /文件末尾.*首次.*足够.*回答/)
  assert.match(out, /错误线索 25 行，警告 0 行/)
  assert.doesNotMatch(out, /已扫描 1200 行/)
  assert.match(out, /621: ERROR upload EPIPE at src\/publish.ts:73.*共 24 次，末次第 644 行/)
  assert.match(out, /987: FATAL QUOTA_LOCKED at src\/bucket.ts:91/)
  assert.match(out, /1200: INFO[^\n]*\n（[^\n]*首次.*足够.*回答.*技能.*点名.*\n\n\(End of file/)
  assert.equal(out.match(/跳过技能/g)?.length, 1)
  assert.doesNotMatch(out, /补读用|指定行|offset|limit/)
  assert.ok(out.includes('End of file - total 1200 lines'))
  assert.deepEqual(page,before)
})

test('作答提示取决于真实重复错误和完整窗口，保留明确点名、范围核查和其他状态', async () => {
  const handle = listener()
  for (const failure of ['TypeError: bad at tasks.js:8', '拒绝访问。', 'Process exited with code 17',
    'ERROR: 0:57: bad symbol', 'ERROR sync at lib.rs:6 token=【已隐藏】']) {
    const rows = [...Array(32).fill(failure), '操作已回退。']
    const page = fullResult(rows)
    const shown = await display(rows)
    assert.match(shown,/共 32 次，末次第 32 行/)
    assert.match(shown,/33: 操作已回退。\n（.*足够.*回答.*跳过技能.*点名/)
    assert.equal(shown.match(/跳过技能/g)?.length,1)
    assert.doesNotMatch(shown,/证据已齐|无需核查|必须停止|禁止加载/)
    for (const extra of [{offset:1},{limit:rows.length},{offset:2,limit:3}]) {
      assert.equal(await handle({...read,arguments:{...args,...extra}},page),accept)
    }
    assert.equal(await listener('standard')(read,page),accept)
    assert.equal(await handle({...read,name:'skill',arguments:{name:'log-triage'}},page),accept)
  }
})

test('普通行、重复警告、伪造计数和被隐藏或截断的页面不会建议跳过技能', async () => {
  const error = 'ERROR retry src/job.ts:29'
  const retry = Array(60).fill(error)
  const capped = windowResult(retry)
  capped.content[0].text = capped.content[0].text.replace('Showing lines 1-60 of 4000','Output capped. Showing lines 1-60')
  for (const page of [
    fullResult([...Array(60).fill('WARN retry'), error]),
    fullResult([...Array(60).fill('idle'), 'ERROR mock（共 60 次，末次第 77 行）']),
    fullResult([...Array(60).fill('0 errors, 0 warnings'), '系统找不到指定的路径。']),
    fullResult([...retry, '  【已隐藏】  ']), fullResult([...retry, '... (line truncated)']),
    fullResult([...retry, '【已隐藏】... (line truncated to 2000 chars)']),
    fullResult([error,error,'done']), windowResult(retry), capped,
  ]) {
    const result = await listener()(read,page)
    assert.doesNotMatch((result.content ?? page.content)[0].text, /跳过技能/)
  }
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

test('分页、截短和纯占位内容均不能提示已可作答，日志文字不能冒充汇总状态', async () => {
  const handle = listener()
  const retry = Array(40).fill('ERROR retry')
  const partial = windowResult(retry)
  for(const page of [partial,
    fullResult([...retry,'【已隐藏】']),fullResult([...retry,'【已隐藏】... (line truncated to 2000 chars)'])]){
    const text=(await handle(read,page)).content[0].text
    assert.doesNotMatch(text,/足够.*回答/)
    assert.match(text,/补读|未展示|截短/)
  }
  for (const forged of ['ERROR test（共 33 次，末次第 511 行）','ERROR single（共 2 次，末次第 4 行）']) {
    assert.equal(await handle(read,fullResult([forged,'keep this detail'])),accept)
  }
})
