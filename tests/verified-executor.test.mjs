import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bashCaller, verifiedExecutor } from '../hybrid-shell-preset/guard/bash-executor.js'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'

const root = 'D:\\开发 工具\\Portable Git'
const path = root + '\\bin\\bash.exe'
const full = 'danger-full-access'
const denied = /SHELL_PERMISSION_DENIED/
const session = () => ({ mode: full })

// A stand-in for the DSH executor. No process, registry or filesystem access.
function fixture({ legacy = false, policy, discover } = {}) {
  const calls = [], probes = []
  const state = { fingerprint: 'v1' }
  const result = Object.freeze({ exitCode: 0 })
  class Legacy {
    ctx = {
      get(name) {
        assert.equal(name, 'sandboxPolicy')
        return policy === undefined ? { resolve: ({ session }) => ({ mode: session.mode }) } : policy
      },
    }
    resolve(args) { return Object.freeze({ ...args }) }
    execute() { assert.fail('不可回退至按 PATH 执行') }
  }
  class Native extends Legacy {
    executeArgv(spec, argv) {
      calls.push({ spec, argv })
      return result
    }
  }
  const Executor = verifiedExecutor(legacy ? Legacy : Native, path, async options => {
    probes.push(options)
    const candidate = { ok: true, verified: true, path, root, fingerprint: state.fingerprint }
    return discover ? discover(candidate) : candidate
  }, dir => {
    assert.equal(dir, root)
    return state.fingerprint
  })
  const executor = new Executor()
  const spec = (agent, args = {}) => bashCaller.run(agent, () => executor.resolve({ command: 'pwd', ...args }))
  const run = (agent, args) => executor.execute(spec(agent, args))
  return { calls, probes, state, result, executor, spec, run }
}

test('验证成功后使用指定的绝对路径，命令原文、后台任务和取消信号均交给原生执行器', async () => {
  const f = fixture()
  assert.equal(f.executor.program, undefined)
  const signal = new AbortController().signal
  const command = "printf '%s\\n' '/d/保留 原文' \"$HOME\"\n# | ; &&"
  const input = Object.freeze({ command, signal, workdir: 'D:/work tree', run_in_background: true })
  const caller = session()
  const spec = f.spec(caller, input)
  assert.equal(bashCaller.getStore(), undefined)
  assert.equal(await f.executor.execute(spec), f.result)
  assert.deepEqual(f.probes, [{ configured: path, signal }])
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].spec, spec)
  assert.deepEqual(f.calls[0].argv, [path, '-c', command])
  assert.equal(f.executor.program.executable, path)
  for (const key of Object.keys(input)) assert.equal(spec[key], input[key])
})

test('探测器未提供完整有效身份时，禁止按名称或其他相对路径运行', async () => {
  for (const field of [{ fingerprint: undefined }, { path: 'bash' }, { path: 'C:\\other\\bash.exe' }, { root: '' }]) {
    const f = fixture({ discover: candidate => ({ ...candidate, ...field }) })
    await assert.rejects(f.run(session()), /GIT_BASH_UNAVAILABLE/)
    assert.equal(f.calls.length, 0)
  }
})

test('受限、未知、策略服务不可用和调用者缺失时，伪造请求权限也不会开始探测', async () => {
  for (const policy of [undefined, null, { resolve() { throw new Error('disposed') } }]) {
    const f = fixture({ policy })
    for (const agent of [undefined, {}, { mode: 'read-only' }, { mode: 'workspace-write' }, { mode: 'unknown' }]) {
      await assert.rejects(f.run(agent, { session: session(), mode: full }), denied)
    }
    if (policy !== undefined) await assert.rejects(f.run(session()), denied)
    assert.equal(f.probes.length, 0)
    assert.equal(f.calls.length, 0)
  }
})

test('并发工具调用分别捕获自己的会话，排队后在另一会话调度也不会借用对方权限', async () => {
  const f = fixture()
  const gate = Promise.withResolvers()
  const tool = adaptTool({
    name: 'bash',
    async execute(args, exec) {
      await gate.promise
      assert.equal(bashCaller.getStore(), exec.agent.session)
      return f.executor.resolve(args)
    },
  })
  const first = session(), second = { mode: 'read-only' }
  const allowed = tool.execute({ command: 'one' }, { agent: { session: first } })
  const restricted = tool.execute({ command: 'two' }, { agent: { session: second } })
  assert.equal(bashCaller.getStore(), undefined)
  gate.resolve()
  const [one, two] = await Promise.all([allowed, restricted])
  await assert.rejects(bashCaller.run(first, () => f.executor.execute(two)), denied)
  assert.equal(f.probes.length, 0)
  await bashCaller.run(second, () => f.executor.execute(one))
  assert.deepEqual(f.calls.map(c => c.argv), [[path, '-c', 'one']])
  assert.equal(bashCaller.getStore(), undefined)
})

test('异步发现期间撤回权限后停止当前命令，后续调用也不能复用旧权限', async () => {
  const gate = Promise.withResolvers()
  const f = fixture({ discover: async candidate => { await gate.promise; return candidate } })
  const agent = session()
  const operation = f.run(agent)
  assert.equal(f.probes.length, 1)
  agent.mode = 'workspace-write'
  gate.resolve()
  await assert.rejects(operation, denied)
  await assert.rejects(f.run(agent), denied)
  assert.equal(f.calls.length, 0)
  assert.equal(f.probes.length, 1)
})

test('旧版没有 executeArgv 时明确拒绝，不启动探测或原生默认命令', async () => {
  const f = fixture({ legacy: true })
  await assert.rejects(f.run(session()), /GIT_BASH_UNSUPPORTED/)
  assert.equal(f.probes.length, 0)
  assert.equal(f.calls.length, 0)
})

test('仅缓存已验证的安装指纹，变更后重新验证，故障期间不复用旧路径', async () => {
  const f = fixture({ discover: candidate => {
    if (candidate.fingerprint === 'broken') return { ok: false, reason: 'test' }
    if (candidate.fingerprint === 'unverified') return { ...candidate, verified: false }
    return candidate
  } })
  const agent = session()
  for (const command of ['first', 'second']) await f.run(agent, { command })
  assert.equal(f.probes.length, 1)
  for (const stamp of ['broken', 'unverified']) {
    f.state.fingerprint = stamp
    await assert.rejects(f.run(agent), /GIT_BASH_UNAVAILABLE/)
  }
  assert.equal(f.calls.length, 2)
  f.state.fingerprint = 'v2'
  await f.run(agent, { command: 'third' })
  assert.equal(f.probes.length, 4)
  assert.deepEqual(f.calls.map(call => call.argv[2]), ['first', 'second', 'third'])
})

test('在启动前最后核对时发现安装被替换，撤销缓存并要求下次重新验证', async () => {
  const f = fixture({ discover(candidate) {
    f.state.fingerprint = 'replacement'
    return candidate
  } })
  const agent = session()
  await assert.rejects(f.run(agent), /GIT_BASH_CHANGED/)
  assert.equal(f.calls.length, 0)
  await f.run(agent)
  assert.equal(f.probes.length, 2)
  assert.equal(f.calls.length, 1)
})

test('调用前取消、探测中取消均不执行用户命令', async () => {
  const controller = new AbortController()
  const f = fixture({ discover(candidate) {
    controller.abort()
    return candidate
  } })
  const agent = session()
  await assert.rejects(f.run(agent, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(f.probes.length, 0)
  await assert.rejects(f.run(agent, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(f.probes.length, 1)
  assert.equal(f.calls.length, 0)
})
