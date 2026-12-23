// Drive both presets through real DSH requests, with a local adapter and no
// credentials. Include a deliberately wasteful first read to test the fallback.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cases } from './bench-cases.mjs'
import { offlineStep } from './dsh-fixture.mjs'

const task = cases.find(item => item.id === 'log')
const file = 'build.log'
const absoluteHeader = '<path>' + resolve(file) + '</path>\n'
const localHeader = '<path>' + file + '</path>\n'
function relativeWindow(text) {
  assert.ok(text.startsWith(absoluteHeader))
  return localHeader + text.slice(absoluteHeader.length)
}
const read = (args = {}) => ({ name: 'read', args: { file_path: file, ...args } })

export async function checkLog({ ctx, load, mount, preset, control }) {
  const log = task.files[file]
  writeFileSync(file, log, { flag: 'wx' })
  const llm = await load('dsh-llm')
  await mount(llm)
  await mount(await load('dsh-token-meter'))
  const requests = []
  const results = []
  const estimates = []
  class Inspect extends llm.LlmAdapter {
    async *stream(request) {
      const tools = request.messages.filter(msg => msg.role === 'tool')
      // Only the first read's contribution. The local DSH density estimate
      // is not provider usage and excludes every other message and tool.
      if (tools.length) estimates.push(ctx.tokenMeter.estimateMessage(tools[0]))
      const outputs = tools.map(msg => msg.content.map(block => block.text).join('\n'))
      requests.push(outputs)
      let step
      switch (requests.length) {
        case 1: step = read(); break
        case 2: step = task.steps[0]; break
        case 3: {
          const hit = outputs[1].match(/Line (\d+): ERROR/)
          assert.ok(hit, '搜索未找到报错行')
          step = read({ offset: Number(hit[1]) - 5, limit: 11 })
          break
        }
        case 4: {
          const resume = outputs[0].match(/Use offset=(\d+) to continue/)
          assert.ok(resume, '缺少 DSH 续读提示')
          step = read({ offset: Number(resume[1]) })
          break
        }
      }
      yield* offlineStep(step, requests.length, 'done')
    }
  }
  ctx.llm.registerAdapter(['offline'], new Inspect())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  ctx.on('tools/result', (exec, result) => results.push(result))

  async function run(id, originalWindow) {
    requests.length = results.length = estimates.length = 0
    const handle = await ctx.agents.create({
      sessionId: 'log-' + id,
      meta: { cwd: process.cwd(), agentPreset: id },
      agentOptions: { provider: 'offline', model: 'fixed-steps' },
      setup: async scope => { await ctx.agentPresets.mount(scope, id) },
    })
    try {
      handle.agent.followup(llm.createUserMessage({
        content: [{ type: 'text', text: task.prompt }], source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
      assert.deepEqual(requests.map(r => r.length), [0, 1, 2, 3, 4], id)
      assert.ok(results.length === 4 && results.every(result => !result.isError))
      const [first, search, nearby, tail] = requests.at(-1)
      assert.ok(requests.slice(1).every(r => r[0] === first), '后续请求未沿用首次读取结果')
      assert.ok(first.includes('13: WARN cache unavailable'))
      for (const text of [first, search, nearby]) {
        assert.ok(text.includes('1137: ERROR src/report.js:37 ENOENT missing config/theme.json'))
      }
      assert.ok(tail.includes('2000: Build failed. See details above.'))
      if (id === preset.id) {
        // Force a full-size native window, not just a small read below the
        // threshold. This must restore even the rows omitted in the preview.
        const { results: [original] } = await ctx.tools.execute({
          agent: handle.agent, signal: AbortSignal.timeout(10_000),
          calls: [{ id: 'explicit', name: 'read',
            arguments: JSON.stringify({ file_path: file, offset: 1, limit: 2000 }) }],
        })
        assert.ok(!original.result.isError && original.result.content[0].text.includes('700: INFO processing module-0700'))
        assert.deepEqual(original.result.value, results[0].value)
        assert.equal(original.result.value.path, resolve(file))
        assert.ok(original.result.content[0].text === relativeWindow(originalWindow), '显式读取必须还原整个原始窗口')
      }
      assert.equal(readFileSync(file, 'utf8'), log)
      assert.equal(estimates.length, 4)
      assert.ok(estimates.every(value => value === estimates[0]))
      return { first, search, nearby, tail, estimate: estimates[0], raw: results[0].value, meta: results[0].meta }
    } finally {
      await handle.dispose()
    }
  }

  const before = await run(control.id)
  const after = await run(preset.id, before.first)
  assert.ok(before.first.includes('700: INFO processing module-0700'))
  assert.ok(after.first.includes('Preview omitted progress lines'))
  assert.ok(!after.first.includes('700: INFO processing module-0700'))
  assert.ok(after.first.length < before.first.length / 10)
  assert.ok(after.estimate > 0 && after.estimate < before.estimate)
  assert.ok(after.raw.lines.length > 1137)
  assert.equal(after.meta.lines[699].text, 'INFO processing module-0700')
  for (const key of ['raw', 'meta']) assert.deepEqual(after[key], before[key], key)
  assert.equal(after.search, before.search + '\nCite if sufficient. Read before editing.')
  for (const key of ['nearby', 'tail']) assert.equal(after[key], relativeWindow(before[key]), key)
  assert.ok(after.first.startsWith(localHeader))
  console.log('通过：同一份长日志默认读取 ' + before.first.length + ' → ' + after.first.length +
    ' 字符。4 次后续请求保留短预览，搜索 ' + after.search.length + ' 字符，另读前后各 5 行 ' +
    after.nearby.length + ' 字符。警告、报错、续读、工具原值和原文件均已核对。')
  console.log('DSH 离线估算：仅首次读取结果每轮约 ' + before.estimate + ' → ' + after.estimate +
    ' Token，不含其他内容，未调用在线模型。')
}
