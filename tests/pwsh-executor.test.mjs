import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { hybridPwsh, onlyConsoleText, supportsOutput, withPwshCaller } from '../hybrid-shell-preset/guard/pwsh-executor.js'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

const original = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
const local = { agent: { session: {} } }
const args = { command: "Write-Output '中文'" }
const signal = new AbortController().signal
const spec = (mode = 'read-only') => Object.freeze({
  ...args, sandboxPolicy: Object.freeze({ mode }), signal, workdir: 'sample', timeoutMs: 8000,
})
const gb = Buffer.from('d6d0cec4', 'hex')

class Collector {
  constructor(max, name, spill) {
    this.max = max
    this.name = name
    this.spill = spill
    this.data = []
  }
  push(bytes) { assert.ok(!this.sealed); this.data.push(bytes) }
  readFrom(offset) { return Buffer.concat(this.data).subarray(offset).toString() }
  seal() { this.sealed = true }
}
const output = { OutputCollector: Collector, prepareManagedProcessBinding: () => ({ spillDir: 'test', onSpillFailure() {} }) }

function fixture({ header = original, denied = false, changed = false } = {}) {
  const requests = [], confinements = []
  const subprocess = Object.freeze({ spawn: function (req) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const proc = { stderr: new PassThrough(), stdout: new PassThrough(), done: promise, terminate() {} }
    requests.push({ req, proc, resolve, reject })
    return proc
  } })
  // Simulate the sandbox runner boundary. No subprocess ever runs here.
  class Host {
    constructor() { this.ctx = { subprocess: { ...subprocess } } }
    argv(s) { return ['pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', header + s.command] }
    executeArgv() {}
    async execute(s) {
      const argv = this.argv(s)
      confinements.push({ policy: s.sandboxPolicy, argv, s })
      if (denied) throw new Error('sandbox refused')
      await Promise.resolve()
      return this.ctx.subprocess.spawn({
        argv: ['runner', '--', ...argv, ...(changed ? ['extra'] : [])], signal: s.signal, cwd: s.workdir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 200, spill: { maxBytes: 300 } }, stderr: { maxBytes: 400 } },
      })
    }
  }
  const instance = new (hybridPwsh(Host, output))()
  const tool = adaptTool({ name: 'pwsh', execute: s => instance.execute(s) }, true)
  return { Host, instance, requests, confinements, run: (s = spec(), caller = local) => tool.execute(s, caller) }
}

test('只读模式通过原有沙箱启动一次，继续使用宿主的控制信号、输出上限和退出码', async () => {
  const f = fixture()
  const scope = f.instance.ctx
  const s = spec()
  const result = await f.run(s)
  assert.equal(f.instance.ctx, scope)
  assert.equal(f.confinements.length, 1)
  const [{ policy, argv, s: forwarded }] = f.confinements
  assert.deepEqual(forwarded, s)
  assert.equal(policy, s.sandboxPolicy)
  assert.deepEqual(argv.slice(0, -1), f.instance.argv(s).slice(0, -1))
  assert.ok(argv.at(-1).endsWith(s.command))
  assert.equal(f.requests.length, 1)
  const [{ req, proc, resolve }] = f.requests
  assert.deepEqual(req.argv, ['runner', '--', ...argv])
  assert.equal(req.signal, signal)
  assert.equal(req.cwd, s.workdir)
  assert.deepEqual(req.stdio, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  assert.equal(result.terminate, proc.terminate)
  const { stdout, stderr } = result.collected
  assert.equal(stdout.max, 200)
  assert.equal(stdout.spill.maxBytes, 300)
  assert.equal(stdout.spill.dir, 'test')
  assert.equal(stderr.max, 400)
  proc.stdout.write('DSH-CP:936\r\n')
  proc.stdout.write(gb)
  proc.stderr.write(gb)
  assert.equal(stdout.readFrom(0), '中文')
  proc.stdout.write(gb)
  assert.equal(stdout.readFrom(6), '中文')
  resolve({ exitCode: 7 })
  assert.deepEqual(await result.done, { exitCode: 7 })
  assert.equal(stdout.readFrom(0), '中文中文')
  assert.equal(stderr.readFrom(0), '中文')
  assert.ok(stdout.sealed && stderr.sealed)
})

test('并发的远程、未知、完全访问及项目可写调用保持原生参数与原生输出', async () => {
  const f = fixture()
  await Promise.all([
    f.run(spec(), { ...local, host: {} }), f.run(spec(), { ...local, environment: {} }),
    f.run(spec(), { ...local, parent: { host: {} } }), f.run(spec(), {}),
    f.run(spec('danger-full-access')), f.run(spec('workspace-write')), f.run(spec('unknown')),
    f.instance.execute(spec()), f.run(),
  ])
  const filtered = f.requests.filter(({ req }) => req.stdio.stdout === 'pipe')
  assert.equal(filtered.length, 1)
  for (const { req, resolve } of f.requests) {
    if (req.stdio.stdout !== 'pipe') assert.equal(req.argv.at(-1), original + args.command)
    resolve({ exitCode: 0 })
  }
})

test('沙箱拒绝、启动失败和 DSH 接口变动不能导致直接执行或二次启动', async () => {
  const denied = fixture({ denied: true })
  await assert.rejects(denied.run(), /sandbox refused/)
  assert.equal(denied.requests.length, 0)
  const altered = fixture({ changed: true })
  await assert.rejects(altered.run(), /参数已变化/)
  assert.equal(altered.requests.length, 0)
  const changed = fixture({ header: 'new host header; ' })
  await changed.run()
  assert.equal(changed.requests[0].req.argv.at(-1), 'new host header; ' + args.command)
  assert.equal(changed.requests[0].req.stdio.stdout.maxBytes, 200)
  changed.requests[0].resolve({})
  const f = fixture()
  const result = await f.run()
  f.requests[0].reject(new Error('test failure'))
  await assert.rejects(result.done, /test failure/)
  assert.equal(f.requests.length, 1)
  assert.ok(result.collected.stderr.sealed)
  assert.equal(supportsOutput(f.Host, {}), false)
  assert.equal(hybridPwsh(f.Host, undefined), f.Host)
})

test('只有简单的文本命令使用控制台优先策略', () => {
  for (const command of ['Write-Output 一', "Get-Content '作业 1.txt' | Select-String 文", 'echo 一; echo 二',
    "'一'; '二'; '三'", "Get-Content -LiteralPath '课程 (一);练习.txt' | Select-Object -First 1", "Write-Error '错误'; exit 3"]) {
    assert.equal(onlyConsoleText(command), true)
  }
  for (const command of ['git status', 'node script', 'echo a; node b', 'Write-Host $(node b)', 'Get-Item . | python x']) {
    assert.equal(onlyConsoleText(command), false)
  }
  assert.equal(withPwshCaller(local, () => 42), 42)
})

test('常见内容别名和纯文本筛选适配只读控制台，有原生子进程或复杂脚本时保留 UTF-8 判断', () => {
  for (const command of ['gc -LiteralPath one.txt -Encoding UTF8', 'CAT one.txt', 'type one.txt',
    'Get-Content one.txt | Where-Object { $_ }', 'gc one.txt | where {$_} | Select-Object -First 1',
    "cat one.txt | ? { $_ -ne '' }", "Get-Content one.txt | Where-Object { $_ -match '一' }",
    'Get-Content one.txt | Where-Object Length -gt 0']) {
    assert.equal(onlyConsoleText(command), true, command)
  }
  for (const command of ['cat.exe one.txt', 'gc one.txt | node formatter.mjs',
    'cat one.txt | where.exe text', 'cat one.txt | ? { $_; git status }',
    'gc one.txt | Where-Object { node other.js }', 'gc one.txt | where { $_ -match $(node b) }',
    'gc one.txt | where { $_ } ; python a.py', 'type one.txt | & $program',
    'cat one.txt | Where-Object { $_ -eq "$(node b)" }']) {
    assert.equal(onlyConsoleText(command), false, command)
  }
})
