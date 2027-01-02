// Exercise the actual desktop request boundary with invented data. The adapter
// receives every request locally. No desktop profile or provider is mounted.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { offlineStep } from './dsh-fixture.mjs'

const file = 'privacy.log'
const page = 'privacy-page.log'
const upload = 'deploy.log.1'
const split = 'headers.log'
const compiler = 'shader.log'
const access = 'access.log'
const recovery = 'recover.log.1'
const rotated = 'progress.log.2'
const progress = Array.from({ length: 1200 }, (_, i) => {
  const n = i + 1
  if (n === 170) return 'INFO build finished: 0 errors, 0 warnings'
  if (n >= 621 && n <= 644) return 'ERROR upload EPIPE at src/publish.ts:73 token=MockHiddenRetry'
  if (n === 987) return 'FATAL QUOTA_LOCKED at src/bucket.ts:91 api_key=MockHiddenKey'
  return 'INFO uploading item ' + n + '/1200 OK'
})
const fault = 'FATAL src/alpha.ts:27 ENOENT'
const log = [
  'Build status 0 errors, 0 warnings',
  'INFO Authorization: Bearer MockHiddenAuth',
  ...Array.from({ length: 40 }, (_, i) =>
    '10:30:' + String(i).padStart(2, '0') + ' ERROR retry src/rpc.ts:9 ETIMEDOUT token=MockHiddenRetry'),
  fault + ' api_key=MockHiddenKey',
  '-----BEGIN PRIVATE KEY-----',
  'PEMROWMockHiddenPem',
  '-----END PRIVATE KEY-----',
  'password="MockHiddenStart',
  'BODYROW MockHiddenMiddle',
  'MockHiddenEnd"',
  'token=',
  'VALUEONLYMockHiddenPending',
  // Native read and grep both truncate before the @ in the URL, and before
  // the opening field name on the next line. Its value continues on line 54.
  'INFO url=https://MockHiddenUser:MockHiddenPass' + 'x'.repeat(2500) + '@example.invalid',
  'INFO ' + 'y'.repeat(2500) + ' password="MockHiddenSplit',
  'MOREBLOCK MockHiddenTail"',
  'ERROR src/after.ts:14 EACCES',
].join('\r\n')
const files = {
  [access]: ['WARN retry', 'WARN retry', '拒绝访问。', 'INFO token=MockHiddenAuth'].join('\r\n'),
  [recovery]: [...Array(500).fill('WARN retry'), '系统找不到指定的路径。', 'Process exited with code 1',
    'Authorization:', 'Bearer', 'MockHiddenFinal', '保留上一版本。'].join('\r\n'),
  [file]: log,
  [upload]: progress.join('\n') + '\n',
  [split]: ['Authorization:', 'Bearer', 'AUTHROW_MockHiddenAuth', 'ERROR status 401'].join('\r\n'),
  [compiler]: ['WARN retry', 'WARN retry', 'ERROR: 0:57: variable does not exist',
    '0 errors, 0 warnings', 'INFO token=MockHiddenKey'].join('\n'),
  [rotated]: ['INFO token=MockHiddenKey', ...Array.from({ length: 1200 },
    (_, i) => 'INFO uploading item ' + (i + 1) + '/1200 OK')].join('\n'),
  [page]: [
    ...Array(251).fill('SCANROW token=MockHiddenBulk'),
    ...Array(1748).fill('idle'),
    '-----BEGIN PRIVATE KEY-----',
    'CAPROWMockHiddenBoundary',
    '-----END PRIVATE KEY-----',
    'ERROR src/tail.ts:77 EACCES',
  ].join('\n'),
  'privacy-note.txt': 'PLAIN_REFERENCE test fixture\n',
  'scan.jsonl': '{}\n{"token":"MockHiddenJson","event":"CHECK_JSON_ENOENT"}\n',
  'scan.ndjson': '{"event":"CHECK_STREAM_EIO","password":"MockHiddenStream"}\n',
  'scan.log.txt': 'Authorization: Bearer\r\nCHECK_WRAP_MockHiddenText\r\nWARN retry\r\n',
}

const read = (args = {}) => ({ name: 'read', args: { file_path: file, ...args } })
const grep = (pattern, include) => ({ name: 'grep', args: { pattern, include } })
// Start inside a key, without an earlier full read. Search only by synthetic
// row labels, never by a hidden value. Exercise both exact and glob filters.
const steps = [
  read({ offset: 45, limit: 1 }),
  grep('Authorization|FATAL|PEMROW|BODYROW|VALUEONLY|url=|MOREBLOCK', file),
  read({ offset: 48, limit: 8 }),
  read({ offset: 51, limit: 1 }),
  read(),
  read({ offset: 40, limit: 4 }),
  grep('MOREBLOCK|src/alpha|CAPROW|PLAIN_REFERENCE', '*'),
  { name: 'read', args: { file_path: page } },
  { name: 'read', args: { file_path: page, offset: 2001 } },
  grep('SCANROW', page),
  { name: 'read', args: { file_path: 'scan.jsonl', offset: 2, limit: 1 } },
  { name: 'read', args: { file_path: 'scan.ndjson' } },
  { name: 'read', args: { file_path: 'scan.log.txt', offset: 2, limit: 1 } },
  grep('CHECK_JSON_ENOENT|CHECK_STREAM_EIO|CHECK_WRAP_', 'scan.*'),
  read({ file_path: split, offset: 3, limit: 1 }),
  grep('AUTHROW_', split),
  read({ file_path: split }),
  read({ file_path: access }),
  read({ file_path: recovery }),
  read({ file_path: recovery, offset: 505, limit: 2 }),
  read({ file_path: compiler }),
  read({ file_path: rotated }),
  { name: 'grep', args: { pattern: 'ERROR|FATAL', path: upload } },
  { name: 'read', args: { file_path: upload } },
  { name: 'read', args: { file_path: upload, offset: 621, limit: 24 } },
  { name: 'grep', args: { pattern: 'NO_SUCH_DIAGNOSTIC', path: upload } },
  { name: 'grep', args: { pattern: 'INFO uploading', path: upload } },
  read({file_path:upload,limit:40}),
  read({file_path:upload,offset:1,limit:40}),
]

export async function checkPrivacy({ ctx, load, mount, preset, control }) {
  for (const [name, body] of Object.entries(files)) writeFileSync(name, body, { flag: 'wx' })
  const llm = await load('dsh-llm')
  await mount(llm)
  const requests = []
  class Inspect extends llm.LlmAdapter {
    async *stream(request) {
      const tools = request.messages.filter(message => message.role === 'tool')
      const last = tools.at(-1)
      const index = requests.length
      requests.push({
        leaked: JSON.stringify(request).includes('MockHidden'),
        count: tools.length,
        failed: last?.isError,
        text: last?.content.map(block => block.text).join('\n'),
      })
      yield* offlineStep(steps[index], index + 1, 'done')
    }
  }
  ctx.llm.registerAdapter(['offline'], new Inspect())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const results = []
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent?.session.id !== 'privacy-' + preset.id || exec.parent !== undefined) return
    results.push({
      callId: exec.callId,
      projected: result.value != null && result.meta != null,
      matches: result.value?.matches?.length,
      leaked: JSON.stringify([result.value, result.meta]).includes('MockHidden'),
    })
  })

  async function run(id) {
    requests.length = 0
    const handle = await ctx.agents.create({
      sessionId: 'privacy-' + id,
      meta: { cwd: process.cwd(), agentPreset: id },
      agentOptions: { provider: 'offline', model: 'fixed-steps' },
      setup: async scope => { await ctx.agentPresets.mount(scope, id) },
    })
    try {
      handle.agent.followup(llm.createUserMessage({
        content: [{ type: 'text', text: 'Inspect privacy.log.' }], source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
      assert.equal(requests.length, steps.length + 1, id)
      for (const [i, request] of requests.entries()) {
        assert.equal(request.count, i, id)
        assert.ok(!request.failed, id + ' 第 ' + i + ' 步调用失败')
        if (id === preset.id) assert.ok(!request.leaked, '第 ' + i + ' 步后的模型请求包含虚构敏感值')
      }
      for (const [name, body] of Object.entries(files)) assert.equal(readFileSync(name, 'utf8'), body)
      return requests.slice(1).map(request => request.text)
    } finally {
      await handle.dispose()
    }
  }

  // The control establishes that each call would actually include a canary.
  const original = await run(control.id)
  assert.ok(original.slice(0, -4).every(text => text.includes('MockHidden')))
  assert.ok(original[1].includes('MockHiddenUser') && original[1].includes('line truncated'))
  assert.ok(!original[2].includes('MockHiddenSplit') && original[2].includes('MockHiddenTail'))
  assert.equal(original[4].match(/ETIMEDOUT/g)?.length, 40)
  assert.ok(original[6].includes('PLAIN_REFERENCE') && original[6].includes('MockHiddenBoundary'))
  assert.ok(original[9].includes('250 of 251 matches'))

  const [key, hits, range, pending, summary, exact, mixed, first, tail, bulk, json, stream, wrap, extra,
    splitRow, splitHits, splitFull, denied, recovered, last, errors, folded, grouped, preview, explicit, empty,
    broad, sample, range40] = await run(preset.id)
  assert.deepEqual(results.map(r => r.callId), steps.map((_, i) => 'call-' + (i + 1)))
  for (const result of results) {
    assert.ok(result.projected, result.callId + ' 缺少工具值或展示数据')
    assert.ok(!result.leaked, result.callId + ' 的工具值或展示数据残留虚构敏感值')
  }
  assert.ok(key.includes('45: ') && key.includes('Use offset=46 to continue'))
  assert.ok(pending.includes('51: ') && pending.includes('Use offset=52 to continue'))
  for (const number of [2, 43, 45, 48, 51, 52, 54]) assert.ok(hits.includes('Line ' + number + ':'))
  for (const text of [hits, mixed]) {
    assert.ok(text.includes('Line 43: ' + fault))
    assert.ok(text.includes('Line 54:'))
  }
  assert.ok(range.includes('48: ') && range.includes('54: ') && range.includes('55: ERROR src/after.ts:14 EACCES'))
  assert.ok(summary.includes('43: ' + fault))
  assert.ok(summary.includes('错误线索 42 行，警告 0 行'), '零计数不能被计入诊断')
  assert.ok(/^3: .*ETIMEDOUT.*共 40 次，末次第 42 行/m.test(summary))
  assert.equal(summary.match(/ETIMEDOUT/g)?.length, 1)
  assert.equal(exact.match(/ETIMEDOUT/g)?.length, 3)
  assert.ok(exact.includes('43: ' + fault))
  assert.ok(mixed.includes('Line 2001:'))
  assert.ok(first.includes('Use offset=2001 to continue'))
  assert.ok(tail.includes('2001: ') && tail.includes('2003: ERROR src/tail.ts:77 EACCES'))
  assert.ok(bulk.includes('250 of 251 matches') && bulk.includes('Line 250:'))
  assert.ok(json.includes('2: ') && json.includes('CHECK_JSON_ENOENT') && json.includes('【已隐藏】'))
  assert.ok(stream.includes('CHECK_STREAM_EIO') && stream.includes('【已隐藏】'))
  assert.ok(wrap.includes('2: 【已隐藏】'))
  assert.ok(['scan.jsonl','scan.ndjson','scan.log.txt','CHECK_JSON_ENOENT','CHECK_STREAM_EIO'].every(k => extra.includes(k)))
  assert.equal(extra.match(/【已隐藏】/g)?.length, 3)
  assert.match(splitRow, /3: 【已隐藏】\n/)
  assert.match(splitHits, /Line 3: 【已隐藏】/)
  assert.match(splitFull, /3: 【已隐藏】\n4: ERROR status 401/)
  assert.match(denied, /1: WARN retry\n2: WARN retry\n3: 拒绝访问。\n4: INFO token=【已隐藏】/)
  assert.match(recovered, /错误线索 2 行，警告 500 行/)
  assert.match(recovered, /1: WARN retry（共 500 次，末次第 500 行）/)
  assert.match(recovered, /501: 系统找不到指定的路径。\n502: Process exited with code 1/)
  for (const text of [recovered, last]) assert.match(text, /505: 【已隐藏】\n506: 保留上一版本。/)
  assert.doesNotMatch(recovered, /足够.*回答/)
  assert.match(errors, /1: WARN retry\n2: WARN retry/)
  assert.match(errors, /4: 0 errors, 0 warnings\n5: INFO token=【已隐藏】/)
  console.log('通过：短日志逐行保留，500 条重复警告后仍可见路径错误、非零退出码及最终状态。跨行凭据保持隐藏。')
  assert.match(errors, /3: ERROR: 0:57: variable does not exist/)
  assert.ok(folded.includes('Preview omitted progress lines 4-1199.') && folded.includes('1201: INFO uploading item 1200/1200 OK'))
  const unfolded = original[steps.findIndex(step => step.args.file_path === rotated)]
  assert.ok(folded.length < unfolded.length / 10)
  console.log('通过：三行认证头在默认读、指定行和搜索中均脱敏，编译器的 0:57 报错可见。轮转日志预览 ' +
    unfolded.length + ' → ' + folded.length + ' 字符。')
  for (const text of [grouped, preview]) {
    assert.equal(text.match(/EPIPE/g)?.length, 1)
    assert.match(text, /621: ERROR upload EPIPE at src\/publish.ts:73.*共 24 次，末次第 644 行/)
    assert.match(text, /987: FATAL QUOTA_LOCKED at src\/bucket.ts:91/)
    assert.ok(text.includes('【已隐藏】'))
  }
  assert.match(preview,/文件末尾.*首次.*足够.*回答/)
  assert.match(grouped,/本次匹配.*首次.*足够.*回答/)
  for (const text of [grouped, preview]) {
    assert.match(text,/987: FATAL[^\n]*[\s\S]*足够.*回答.*跳过技能.*点名/)
    assert.equal(text.match(/跳过技能/g)?.length,1)
  }
  for (const text of [first,tail,summary,recovered,errors,folded,explicit,empty,broad,sample,range40]) {
    assert.doesNotMatch(text,/跳过技能/)
  }
  console.log('通过：默认读取与定向搜索在完整重复错误后说明可跳过技能。分页、隐藏行和按行核查仍保留原有范围。')
  assert.ok(sample.startsWith(range40 + '\n') && sample.includes('默认 read 只传 file_path'))
  assert.equal((range40.match(/INFO uploading item /g) ?? []).length,40)
  assert.ok(range40.includes('Use offset=41 to continue') && !range40.includes('默认 read'))
  assert.ok(!sample.includes('EPIPE') && !sample.includes('QUOTA_LOCKED'))
  assert.ok(!original.at(-2).includes('默认 read') && original.at(-2) === original.at(-1))
  assert.equal(results.at(-7).matches, 25)
  assert.equal(results.at(-3).matches, 1174)
  assert.equal(explicit.match(/EPIPE/g)?.length, 24)
  assert.equal(original.at(-7).match(/EPIPE/g)?.length, 24)
  assert.equal(original.at(-4), 'No matches found')
  assert.match(empty, /^No matches found\n.*read/)
  assert.match(broad, /Found 250 of 1174 matches/)
  assert.match(broad, /Line 251: INFO uploading item 251\/1200/)
  assert.match(broad, /默认 read/)
  assert.match(broad, /Full grep result stored at|complete result could not be saved/)
  assert.ok(grouped.length < original.at(-7).length / 3 && broad.length < original.at(-3).length / 5)
  console.log('通过：日志搜索在模型请求中保留 24 次重试及首末行，指定范围可核对。对照预设与混合模式的定向搜索 ' +
    original.at(-7).length + ' → ' + grouped.length + ' 字符，进度搜索 ' + original.at(-3).length +
    ' → ' + broad.length + ' 字符，默认读摘要 ' + preview.length + ' 字符。')
  console.log('通过：JSONL、NDJSON 和 .log.txt 的读取、指定行和混合搜索未出现虚构敏感值。')
  console.log('通过：混合模式默认读、分段读、跨文件及 251 条匹配搜索均已核对。模型请求、工具值和展示数据未出现虚构敏感值。40 次重试合并后保留首末行，原文件和对照预设保持原样。')
}
