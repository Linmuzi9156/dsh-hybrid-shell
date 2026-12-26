import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../hybrid-shell-preset/guard/log-privacy.js'

const hidden = '【已隐藏】'
const path = 'build.LOG.2'
const agent = { ctx: {} }
const read = (lines, offset = 1, name = path) => ({
  path: name, offset, totalLines: offset + lines.length - 1,
  lines: lines.map((text, i) => ({ number: offset + i, text })),
})
const match = (lineNumber, line, name = path) => ({ path: name, lineNumber, line })

// Only emulate dispatch. DSH re-renders content and metadata from the new
// value after this hook. scripts/check-privacy.mjs tests that real boundary.
function fixture(files = {}, { preset = 'hybrid', stat, onChunk } = {}) {
  const hooks = {}
  const opened = []
  const controller = new AbortController()
  const root = 'workspace'
  apply({
    on(event, fn) { hooks[event] = fn },
    agentPresets: { composedPreset: scope => scope === agent.ctx ? preset : undefined },
    workingDirectory: { ensure: () => root },
    fs: {
      resolve: name => name,
      contains: (cwd, name) => cwd === root && Object.hasOwn(files, name),
      processPath: name => name,
      stat: stat ?? (() => ({ type: 'file', version: 'v1' })),
      async *streamText(name) {
        opened.push(name)
        for (const chunk of files[name]) {
          onChunk?.(controller)
          yield chunk
        }
      },
    },
  })
  async function call(value, { observed = true, result, downstream, ...fields } = {}) {
    const exec = {
      name: value.matches ? 'grep' : 'read', agent, signal: controller.signal,
      arguments: value.matches ? {} : { file_path: value.path, offset: value.offset },
      ...fields,
    }
    let count = 0
    const output = await hooks['tools/execute'](exec, async () => {
      count++
      if (downstream) return downstream()
      if (observed && exec.name === 'read') {
        hooks['fs/observed'](value.path, { kind: 'present', version: 'v1' }, exec)
      }
      return result ?? { value, isError: false }
    })
    assert.equal(count, 1)
    return output
  }
  return { call, opened }
}

test('从首行读取时只处理返回值，保留行号、诊断和未改写的原数据', async () => {
  const { call, opened } = fixture()
  const raw = read(['ERROR src/test.js:17 token=MockPrivate code=401', 'password="a', 'MockPrivate"', 'WARN cache'])
  const copy = structuredClone(raw)
  const result = { value: raw, isError: false, additionalContexts: [{ source: 'fixture' }] }
  const out = await call(raw, { result, arguments: { file_path: path } })
  assert.deepEqual(out.value, read(['ERROR src/test.js:17 token=' + hidden + ' code=401',
    'password="' + hidden, hidden + '"', 'WARN cache']))
  assert.deepEqual(result.value, copy)
  assert.equal(out.additionalContexts, result.additionalContexts)
  assert.deepEqual(opened, [])
})

test('局部读取从文件开头恢复跨行状态，CRLF 分块、空行与无结尾换行均不移位', async () => {
  const rows = ['-----BEGIN PRIVATE KEY-----', 'MockPrivate', '-----END PRIVATE KEY-----',
    'token:', '', 'MockPrivate', 'password="first', 'MockPrivate" code=401', 'ERROR EACCES']
  const { call } = fixture({ [path]: [...rows.join('\r\n')] })
  const out = await call(read(rows.slice(1), 2), { parent: { token: {} } })
  assert.deepEqual(out.value, read([hidden, hidden, 'token:', '', hidden, 'password="' + hidden,
    hidden + '" code=401', 'ERROR EACCES'], 2))
})

test('截断行仅保留提示，截断之外的引号仍保护下一行，未请求的原文不会补入', async () => {
  const prefix = 'https://MockPrivate:' + 'x'.repeat(1980)
  const suffix = '... (line truncated to 2000 chars)'
  const { call } = fixture({ [path]: [prefix, '@example.invalid secret="NeverRequested\nMockPrivate"\nOK'] })
  const out = await call(read([prefix + suffix, 'MockPrivate"', 'OK']))
  assert.deepEqual(out.value, read([hidden + suffix, hidden + '"', 'OK']))
  const changed = await call(read(['different prefix' + suffix, 'MockPrivate"', 'OK']))
  assert.deepEqual(changed.value, read([hidden, hidden, hidden]))
})

test('混合搜索按文件检查片段，保留命中顺序和非日志内容，单个文件失败时不泄漏', async () => {
  const url = 'https://user:' + 'x'.repeat(2200) + 'MockPrivate@site.invalid/file'
  const { call, opened } = fixture({
    [path]: ['token=\nMockPrivate\nERROR src/test.js:17\n', url],
    'broken.log': ['invalid\0data'],
  })
  const matches = [
    match(2, 'MockPrivate'), match(1, 'untouched', 'notes.txt'), match(3, 'ERROR src/test.js:17'),
    match(1, 'invalid\0data', 'broken.log'), match(4, url), match(1, 'MockPrivate', '../outside.log'),
  ]
  const { value } = await call({ matches, incomplete: 'Partial MockPrivate' }, { parent: {} })
  assert.deepEqual(value.matches, [
    match(2, hidden), matches[1], matches[2], match(1, hidden, 'broken.log'),
    match(4, 'https://' + hidden + '@site.invalid/file'), match(1, hidden, '../outside.log'),
  ])
  assert.ok(!JSON.stringify(value).includes('MockPrivate'))
  assert.deepEqual(opened, [path, 'broken.log'])

  // A search across more than the file budget must not fall back to raw
  // unverified matches, even if the unverified line looks harmless.
  const bulk = Array.from({ length: 65 }, (_, i) => match(1, 'text', i + '.log'))
  const budget = fixture(Object.fromEntries(bulk.map(row => [row.path, ['text']])))
  const checked = await budget.call({ matches: bulk })
  assert.equal(budget.opened.length, 64)
  assert.equal(checked.value.matches.at(-1).line, hidden)
})

test('文件换版、缺失、读取失败、片段不符或超长行均保守隐藏', async () => {
  let version = 0
  for (const stat of [
    () => ({ type: 'file', version: 'v2' }),
    () => ({ type: 'file', version: 'v' + ++version }),
    () => ({ type: 'file' }), () => undefined,
    () => { throw new Error('not readable') },
  ]) {
    const { call } = fixture({ [path]: ['safe\nMockPrivate'] }, { stat })
    assert.deepEqual((await call(read(['MockPrivate'], 2))).value, read([hidden], 2))
  }
  for (const chunks of [['safe\nother'], ['safe\n'], ['x'.repeat(1024 * 1024 + 1), '\nMockPrivate']]) {
    const { call } = fixture({ [path]: chunks })
    assert.deepEqual((await call({ matches: [match(2, 'MockPrivate')] })).value.matches, [match(2, hidden)])
  }
})

test('没有读取观察或目标为远端时，不用本机路径猜测局部原文', async () => {
  const { call, opened } = fixture({ [path]: ['safe\nMockPrivate'] })
  for (const fields of [{ observed: false }, { host: { id: 'remote' } }, { environment: {} },
    { parent: { host: {} } }, { parent: { environment: {} } }]) {
    assert.deepEqual((await call(read(['MockPrivate'], 2), fields)).value, read([hidden], 2))
  }
  assert.deepEqual(opened, [])
})

test('非混合模式、未知调用者、其他工具与非日志不改写，保留下游失败', async () => {
  const value = read(['token=MockPrivate'])
  const result = { value, isError: false }
  for (const preset of ['standard', 'cordis', null]) {
    assert.equal(await fixture({}, { preset }).call(value, { result }), result)
  }
  const { call, opened } = fixture()
  for (const fields of [{ agent: undefined }, { agent: { ctx: {} } }, { name: 'glob' }]) {
    assert.equal(await call(value, { ...fields, result }), result)
  }
  const code = read(['token=identifier'], 1, 'app.log.js')
  assert.equal((await call(code)).value, code)
  const error = { isError: true, error: { code: 'DENIED' } }
  assert.equal(await call(value, { result: error }), error)
  await assert.rejects(call(value, { downstream() { throw new Error('blocked') } }), /blocked/)
  assert.deepEqual(opened, [])
})

test('JSON Lines 与日志文本支持首读、局部和搜索脱敏，不改普通笔记和源码', async () => {
  const line = '{"token":"MockPrivate","error":"ENOENT","at":"src/a.js:35"}'
  const safe = line.replace('MockPrivate', hidden)
  for (const file of ['tasks.jsonl', 'TASKS.JSONL.3', 'server.ndjson', 'server.NDJSON.1', 'grade.log.txt', 'grade.LOG.2.TXT']) {
    const copy = read([line], 1, file)
    const { call } = fixture({ [file]: ['{}\n' + line] })
    assert.deepEqual((await call(copy)).value, read([safe], 1, file))
    assert.deepEqual((await call(read([line], 2, file))).value, read([safe], 2, file))
    assert.deepEqual((await call({ matches: [match(2, line, file)] })).value.matches, [match(2, safe, file)])
    assert.equal(copy.lines[0].text, line)
    assert.equal((await fixture({}, { preset: 'standard' }).call(copy)).value, copy)
  }
  for (const file of ['lesson.txt', 'code.log.js', 'data.jsonl.ts', 'logs.json', 'x.ndjson.zip', 'a.log.txt.bak']) {
    const plain = read([line], 1, file)
    assert.equal((await fixture().call(plain)).value, plain)
  }
})

test('新增类型从中途读取跨行值时不暴露不可核实的片段', async () => {
  const file = 'course.log.txt'
  const { call } = fixture({ [file]: ['Authorization: Bearer\r', '\nMockPrivate\r\nERROR end'] })
  assert.deepEqual((await call(read(['MockPrivate'], 2, file))).value, read([hidden], 2, file))
  const item = { matches:[match(2, 'MockPrivate', file)] }
  assert.deepEqual((await call(item)).value.matches, [match(2, hidden, file)])
  assert.deepEqual((await fixture().call(item)).value.matches, [match(2, hidden, file)])
})

test('读取中途取消会终止校验，不恢复原始片段', async () => {
  const { call } = fixture({ [path]: ['token=\nMockPrivate'] }, { onChunk: c => c.abort() })
  await assert.rejects(call(read(['MockPrivate'], 2)), { name: 'AbortError' })
})

test('认证方案后换行和赋值续行时，原生读取与搜索都保护下一行', async () => {
  for (const label of ['Authorization: Bearer', 'token=Bearer', 'token=\\', 'Bearer', 'Authorization: Basic',
    'Authorization: Bearer\x1b[0m', 'token=\\\u200b', 'Authorization: B\u200bearer']) {
    const lines = [label, 'MockPrivate', 'ERROR file.js:7']
    const { call } = fixture({ [path]: [lines.join('\n')] })
    const def = await call(read(lines))
    assert.equal(def.value.lines[1].text, hidden, label)
    assert.equal(def.value.lines[2].text, lines[2])
    assert.deepEqual((await call(read(['MockPrivate'], 2))).value, read([hidden], 2))
    assert.deepEqual((await call({ matches: [match(2, 'MockPrivate')] })).value.matches, [match(2, hidden)])
  }
})

test('认证字段、方案和值分行时，默认读、指定行和搜索逐行保护且保留下一条诊断', async () => {
  const header = 'Authorization'
  for (const [file, label, scheme] of [
    [path, 'Authorization:', 'Bearer'],
    ['api.log', 'Proxy-Authorization:', '\tBasic  '],
    ['api.log.4.txt', 'X-Auth-Token:', 'Token'],
    ['api.log.1', header + ':\u3000', 'Bearer\u00a0'],
    ['headers.log', header + '\u00a0:\u00a0', '\u3000Bearer\u3000\\'],
    ['stream.jsonl', '  "authorization":', '   \x1b[32mBe\u200bArEr\x1b[0m'],
    ['events.ndjson.2', 'token=', 'Bearer \\'],
  ]) {
    const rows = [label, '', scheme, '\t', '  MockPrivate', 'ERROR file.js:7']
    const { call } = fixture({ [file]: [...rows.join('\r\n')] })
    const first = (await call(read(rows, 1, file))).value
    assert.equal(first.lines.length, rows.length)
    assert.equal(first.lines[4].text, hidden, file)
    assert.equal(first.lines[5].text, rows[5])
    assert.deepEqual((await call(read([rows[4]], 5, file))).value, read([hidden], 5, file))
    const hits = { matches: [match(5, rows[4], file), match(6, rows[5], file)] }
    assert.deepEqual((await call(hits)).value.matches, [match(5, hidden, file), hits.matches[1]])
  }
})

test('换行后的认证方案后有跨行引号，末尾引号后的错误信息仍可见', async () => {
  const rows = ['Authorization:', '  Bearer "MockPrivate', 'MockPrivate', 'MockPrivate" code=401', 'WARN timeout']
  const { call } = fixture({ [path]: [rows.join('\n')] })
  for (const start of [1, 2, 3, 4]) {
    const data = (await call(read(rows.slice(start - 1), start))).value
    assert.ok(!JSON.stringify(data).includes('MockPrivate'))
    assert.ok(data.lines.at(-2).text.endsWith('code=401'))
    assert.equal(data.lines.at(-1).text, 'WARN timeout')
  }
})

test('普通路径、已结束的认证头、非日志和其他预设不吞掉下一行', async () => {
  const rows = ['cache C:\\', 'ERROR a.js:3', 'Authorization: Bearer MockPrivate', 'WARN b.js:4',
    'Authorization:', 'Bearer MockPrivate', 'FATAL c.js:5']
  const { call } = fixture()
  const data = (await call(read(rows))).value
  assert.ok(!JSON.stringify(data).includes('MockPrivate'))
  for (const i of [0, 1, 3, 6]) assert.equal(data.lines[i].text, rows[i])
  for (const mode of ['standard', 'cordis']) {
    const raw = read(['Authorization:', 'Bearer', 'MockPrivate'])
    assert.equal((await fixture({}, { preset: mode }).call(raw)).value, raw)
  }
  const code = read(rows, 1, 'example.ts')
  assert.equal((await call(code)).value, code)
})

test('其他已支持字段沿用方案识别，续行值恰好与认证方案同名也只遮一行', async () => {
  const { call } = fixture()
  for (const label of ['secret=', 'access_token=', 'api_key=', '密钥：']) {
    const rows = [label + 'Bearer MockPrivate code=418', label, 'Basic', 'Token', 'ERROR line.js:8']
    const data = (await call(read(rows))).value
    assert.ok(!JSON.stringify(data).includes('MockPrivate'))
    assert.ok(data.lines[0].text.endsWith('code=418'))
    assert.equal(data.lines[3].text, hidden)
    assert.equal(data.lines[4].text, rows[4])
  }
})

test('认证字段在截断位置后，搜索和补读只返回获准的行且重建跨页状态', async () => {
  const rows = ['INFO ' + 'x'.repeat(2300) + ' Authorization:', 'Bearer', 'MockPrivate', 'FATAL next.js:17']
  const [first] = rows
  const suffix = '... (line truncated to 2000 chars)'
  const { call } = fixture({ [path]: [first, '\r', '\nBe', 'arer\r\nMock', 'Private\r\n', rows[3]] })
  const page = await call(read([first.slice(0, 2000) + suffix, rows[1], rows[2]]))
  assert.deepEqual(page.value, read([hidden + suffix, hidden, hidden]))
  const partial = await call(read(rows.slice(2), 3))
  assert.deepEqual(partial.value, read([hidden, rows[3]], 3))
  const hits = await call({ matches: [match(3, rows[2]), match(4, rows[3])] })
  assert.deepEqual(hits.value.matches, [match(3, hidden), match(4, rows[3])])
})
