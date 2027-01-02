// From the disposable project, discover the real user-level skill via DSH.
// The desktop profile, account and chat storage remain outside the fixture.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyLogSkill } from './link-log.mjs'
import { offlineStep } from './dsh-fixture.mjs'

const quote = path => "'" + path.replaceAll("'", "''") + "'"

export async function checkInstalledLog({ ctx, load, mount, preset }, home) {
  const dir = join(home, 'skills', 'log-triage')
  const source = fileURLToPath(new URL('../hybrid-shell-preset/skills/log-triage/', import.meta.url))
  assert.equal(relative(realpathSync.native(dir), realpathSync.native(source)), '')
  verifyLogSkill(dir)
  const bundled = join(home, 'dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe')
  const node = existsSync(bundled) ? bundled : process.env.DSH_CHECK_NODE
  const file = 'external.log'
  const body = Array(40).fill('ERROR retry ETIMEDOUT token=SampleOnly123456')
  body.splice(20, 0, 'FATAL src/report.js:37 ENOENT password="SampleOnly123456"')
  body.push('0 errors, 0 warnings', 'Authorization:', 'Bearer', 'SampleOnly123456',
    'ERROR: 0:57: variable does not exist')
  const text = body.join('\n')
  writeFileSync(file, text, { flag: 'wx' })
  const ready = 'completed.log'
  const repeated = body.slice(0, 15).join('\n') + '\nFATAL src/finish.ts:8 ENOSPC'
  writeFileSync(ready, repeated, { flag: 'wx' })
  const clockFile = 'course.log.1'
  const rows = Array.from({length: 600}, (_, i) =>
    new Date(Date.UTC(2026, 5, 4, 9, 0, i)).toISOString() + ' INFO processing item ' + (i + 1) + '/600')
  rows[310] = 'ERROR task.js:94 ENOENT'
  writeFileSync(clockFile, rows.join('\n'), { flag: 'wx' })
  const options = ['', '--find ENOENT', '--lines 20 46', '--preview']
  const steps = [{ name: 'skill', args: { name: 'log-triage' } }, ...options.map(option => ({
    name: 'pwsh', args: {
      command: ('& ' + quote(node) + ' ' + quote(join(dir, 'scripts/log.mjs')) + ' external.log ' + option).trim(),
      description: 'Check a synthetic log with the installed local skill',
    },
  }))]
  // A complete report for one file must not mute the named skill for another.
  steps.unshift({ name: 'read', args: { file_path: ready } })
  steps.push(
    { name: 'read', args: { file_path: clockFile } },
    { name: 'grep', args: { pattern: 'processing', path: clockFile } },
    { name: 'read', args: { file_path: clockFile, offset: 310, limit: 3 } },
    { name: 'read', args: { file_path: file } },
  )
  const llm = await load('dsh-llm')
  await mount(llm)
  const outputs = []
  let leaked = false
  let instructions
  class Inspector extends llm.LlmAdapter {
    async *stream(request) {
      leaked ||= JSON.stringify(request).includes('SampleOnly123456')
      // DSH sends the skill catalog in a separate user-role reminder.
      instructions ??= request.messages.filter(m => m.role === 'system' || m.role === 'user')
        .flatMap(m => m.content.map(b => b.text)).join('\n')
      const tools = request.messages.filter(m => m.role === 'tool')
      if (tools.length) outputs.push(tools.at(-1).content.map(b => b.text).join('\n'))
      yield* offlineStep(steps[outputs.length], outputs.length + 1, 'done')
    }
  }
  ctx.llm.registerAdapter(['offline'], new Inspector())
  await mount(await load('dsh-agent-loop'), { maxParallelToolCalls: 1 })
  const handle = await ctx.agents.create({
    sessionId: 'user-skill-check', meta: { cwd: process.cwd(), agentPreset: preset.id },
    agentOptions: { provider: 'offline', model: 'fixed-steps' },
    setup: async scope => { await ctx.agentPresets.mount(scope, preset.id) },
  })
  try {
    assert.equal(ctx.sandboxPolicy.resolve({ session: handle.agent.session }).mode, 'workspace-write')
    handle.agent.followup(llm.createUserMessage({
        content: [{ type: 'text', text: 'Read completed.log, then use log-triage to inspect external.log.' }], source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()
    assert.equal(leaked, false, '外部项目技能调用出现虚构敏感值')
    assert.equal(outputs.length, steps.length)
    const summary = outputs.shift()
    assert.match(summary,/共 15 次，末次第 15 行/)
    assert.match(summary,/16: FATAL src\/finish.ts:8 ENOSPC[\s\S]*足够.*回答.*跳过技能.*点名/)
    assert.equal(readFileSync(ready,'utf8'),repeated)
    assert.match(instructions,/仅在内置读取不足.*日志.*方法.*足够.*无需加载/)
    for (const clue of ['Skip bundled skills for routine commands and log checks unless requested',
      '仅排查混合模式', '仅静态检查命令', '仅在内置读取不足', '仅用于跨文件追踪', 'file_path only, omit offset/limit']) {
      assert.ok(instructions.includes(clue), '首次请求缺少技能选择提示 ' + clue)
    }
    assert.ok(!instructions.includes('$env:Path="$env:DSH_HYBRID_BIN;'))
    assert.ok(outputs[0].includes('$env:Path="$env:DSH_HYBRID_BIN;') && outputs[0].includes('--refresh'))
    assert.ok(outputs[0].includes('只传 `file_path`') && outputs[0].includes('首末行已满足要求就回答'))
    console.log('通过：首次请求包含四项技能的适用范围，普通日志先读预览。脚本启动方法在指定技能时可见。')
    const base = outputs[0].match(/Base directory for this skill: (.+)/)?.[1]
    assert.ok(base && relative(base, dir) === '', '需从 DSH 用户技能目录发现 log-triage')
    for (const [i, output] of outputs.slice(1, 1 + options.length).entries()) {
      assert.ok(output.includes('21: FATAL src/report.js:37 ENOENT') && output.includes('【已隐藏】'),
        '请核对技能读取模式 ' + (options[i] || '默认') + '、Node 路径或沙箱权限')
    }
    assert.ok(outputs[1].includes('共 40 次，末次第 41 行') && outputs[1].includes('警告 0 行'))
    assert.match(outputs[1], /46: ERROR: 0:57: variable does not exist/)
    for (const text of outputs.slice(3, 5)) assert.match(text, /45: 【已隐藏】\r?\n46: ERROR: 0:57:/)
    assert.ok(outputs[2].includes('命中 1 行') && outputs[3].includes('22: ERROR retry'))
    assert.equal(readFileSync(file, 'utf8'), text)
    const [preview, search, range, full] = outputs.slice(-4)
    assert.ok(preview.includes('311: ERROR task.js:94 ENOENT') && preview.length < 1400)
    assert.ok(search.includes('250 of 599 matches') && search.includes('连续进度行 3-248'))
    assert.ok(range.includes('310: ' + rows[309]) && range.includes('312: ' + rows[311]))
    assert.ok(full.includes('文件末尾') && full.includes('共 40 次'))
    assert.doesNotMatch(full,/跳过技能/)
    console.log('通过：完整日志汇总后，点名的日志技能仍可加载并处理另一份日志。')
    assert.equal(readFileSync(clockFile, 'utf8'), rows.join('\n'))
    console.log('通过：带时间戳的进度在读取与搜索中折叠，故障原文、范围复核和文件末尾标记正确。')
    console.log('通过：项目外的 DSH 从用户技能目录加载 log-triage。受限 PowerShell 使用' +
      (node === bundled ? ' DSH 自带 Node.js' : '检查脚本使用的 Node.js') +
      ' 完成默认分析、关键词、按行和预览，均未发现虚构敏感值泄漏。')
  } finally {
    await handle.dispose()
  }
}
