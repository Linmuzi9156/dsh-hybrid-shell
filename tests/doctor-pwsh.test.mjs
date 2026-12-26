import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { measurement } from '../scripts/check-pwsh.mjs'
import { describeProbe, trustedPwsh } from '../scripts/doctor-pwsh.mjs'
import { cleanScratch } from '../scripts/check-scratch.mjs'

function sample(mode = 'read-only') {
  const body = ['7.7.1', 'Core', 'ConstrainedLanguage', '936', '936', '65001',
    '中文回显-42', '中文文件-73', ''].join('\r\n')
  return {
    isError: false,
    value: { exitCode: 0, stdout: { text: body }, stderr: { text: '' }, sandbox: { mode, denied: false } },
    content: [{ type: 'text', text: body }],
  }
}
function aliasSample() {
  const r = sample()
  r.content[0].text = r.value.stdout.text = '一\r\n'
  return r
}
const report = (r, alias = aliasSample()) => describeProbe(measurement(r, 'read-only', alias), 'read-only')

test('体检区分版本、语言模式、控制台和管道编码，以实际回显判断是否正常', () => {
  const checked = report(sample())
  assert.equal(checked.version, '7.7.1')
  assert.equal(checked.language, 'ConstrainedLanguage')
  assert.equal(checked.status, 'ok')
  assert.equal(checked.single, true)
  assert.match(checked.detail, /别名和管道单字测试正常/)
  assert.equal(checked.consoleCP, 936)
  assert.equal(checked.inputCP, 936)
  assert.equal(checked.pipelineCP, 65001)
  assert.match(checked.detail, /GBK（936）.*UTF-8（65001）.*中文回显正常/)
  const full = sample('workspace-write')
  full.value.stdout.text = full.value.stdout.text.replace('ConstrainedLanguage', 'FullLanguage').replace('936', '65001')
  const second = describeProbe(measurement(full, 'workspace-write'), 'workspace-write')
  assert.equal(second.status, 'ok')
  assert.equal(second.consoleCP, 65001)
  assert.equal(second.language, 'FullLanguage')
  const legacy = sample()
  legacy.value.stdout.text = legacy.value.stdout.text.replace('65001', '20127')
  assert.match(report(legacy).detail, /ASCII.*中文传给外部程序时可能丢失/)
})

test('只读体检另查单字，合法 UTF-8 误解码、未执行和权限变化均不能通过', () => {
  for (const change of [
    r => { r.value.stdout.text = '\u04bb\r\n' },
    r => { r.content[0].text = '\u04bb\r\n' },
    r => { r.value.sandbox.mode = 'workspace-write' },
    r => { r.value.stderr.text = 'unexpected' },
  ]) {
    const alias = aliasSample()
    change(alias)
    assert.equal(report(sample(), alias).status, 'error')
  }
  const missing = measurement(sample(), 'read-only')
  assert.equal(missing.single, false)
  assert.equal(describeProbe(missing, 'read-only').status, 'error')
})

test('即使退出码为零也识别乱码、静默失败、脱离沙箱和只在模型文字中损坏的情况', () => {
  for (const breakIt of [
    r => { r.value.stdout.text = r.value.stdout.text.replace('中文文件', '??') },
    r => { r.content[0].text = '???' },
    r => { r.content[0].text += 'DSH-CP:936' },
    r => { r.value.stderr.text = 'InvalidOperation: sample-error-42' },
    r => { r.value.sandbox.mode = 'danger-full-access' },
    r => { r.value.sandbox.denied = true },
    r => { r.value.timedOut = true },
    r => { r.value.aborted = true },
    r => { r.value.exitCode = 1 },
    r => { r.isError = true },
    r => { r.value.stdout.text = r.value.stdout.text.replace('936', 'sample-error-42') },
  ]) {
    const r = sample()
    breakIt(r)
    const checked = report(r)
    assert.equal(checked.status, 'error')
    assert.ok(checked.fix)
    assert.doesNotMatch(JSON.stringify(checked), /sample-error-42/)
  }
  assert.equal(report({}).status, 'error')
  assert.equal(describeProbe(undefined, 'workspace-write').status, 'error')
})

test('体检拒绝陌生目录中的可执行文件和伪造的 WindowsApps 入口，不尝试运行', () => {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempDisposableSync(join(parent, 'pwsh-trust-'))
  try {
    const env = { ProgramFiles: join(dir.path, 'Programs'), SystemRoot: join(dir.path, 'Windows'), LOCALAPPDATA: dir.path }
    for (const name of ['pwsh.exe', 'Microsoft/WindowsApps/pwsh.exe', 'PowerShell/7/pwsh.exe']) {
      const file = join(dir.path, name)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, 'placeholder')
      assert.equal(trustedPwsh(file, env), false)
    }
    for (const input of [null, 'pwsh.exe', '../pwsh.exe', 'unknown', '\\\\server\\dir\\pwsh.exe']) {
      assert.equal(trustedPwsh(input, env), false)
    }
  } finally { cleanScratch(dir, parent) }
})
