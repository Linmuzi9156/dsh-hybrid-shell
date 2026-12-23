import assert from 'node:assert/strict'
import { apply } from '../hybrid-shell-preset/guard/index.js'

// 模拟一个会话。mode 可以是固定值、每次调用时求值的函数，或 null（服务缺失）。
// 只运行两层检查，绝不把命令交给真实的 Shell。
export function createGuard({
  preset = 'hybrid',
  mode = 'danger-full-access',
  session = { id: 'test-session' },
} = {}) {
  const agent = { ctx: {}, session }
  let listener
  let guard
  const services = {
    tools: {
      guard(handler) {
        guard = handler
      },
    },
    agentPresets: {
      composedPreset: ctx => ctx === agent.ctx ? preset : undefined,
    },
    sandboxPolicy: mode === null ? undefined : {
      resolve({ session }) {
        if (session !== agent.session) return { mode: undefined }
        return { mode: typeof mode === 'function' ? mode() : mode }
      },
    },
  }

  apply({
    ...services,
    get: name => services[name],
    on(event, handler) {
      assert.equal(event, 'tools/pre-execute')
      listener = handler
    },
  })
  assert.equal(typeof listener, 'function', 'Guard 应当注册执行前检查')
  assert.equal(typeof guard, 'function', 'Guard 应当注册最终权限检查')

  return async (name, args, { skipPre = false, next = () => ({ kind: 'allow' }) } = {}) => {
    const execution = { name, arguments: args, agent }
    // 其他监听器可以提前放行。正常到达本监听器时，必须保留下游的决定。
    if (!skipPre) {
      let calls = 0
      let downstream
      const result = await listener(execution, async () => {
        calls++
        downstream = await next()
        return downstream
      })
      if (calls === 0) {
        assert.equal(result?.kind, 'deny', '不调用 next 时必须明确拒绝')
        return result
      }
      assert.equal(calls, 1, '只能调用一次 next')
      assert.equal(result, downstream, '不能覆盖其他策略或审批的决定')
      if (result.kind !== 'allow') return result
    }

    // DSH 只在前面已放行时调用同步 guard，它返回拒绝理由或 undefined。
    const denial = guard(execution)
    if (denial === undefined) return undefined
    assert.equal(typeof denial?.reason, 'string', '最终检查必须同步返回拒绝理由')
    return { kind: 'deny', ...denial }
  }
}

function decisionOf(result) {
  if (result === undefined) return 'allow'
  assert.equal(result.kind, 'deny')
  assert.ok(result.reason?.trim(), '拒绝时应说明原因')
  if (result.info?.code === 'SHELL_ROUTING_MISMATCH') {
    assert.equal(result.info.name, 'ShellRoutingError')
    const target = result.reason.match(/\bcall (pwsh|bash)\b/i)
    assert.ok(target, `应当说明改用哪个工具，实际提示为 ${result.reason}`)
    return target[1].toLowerCase()
  }
  assert.equal(result.info?.code, 'SHELL_PERMISSION_DENIED')
  assert.equal(result.info.name, 'ShellPermissionError')
  return 'restricted'
}

export function checkDecision(t, result, expected) {
  assert.equal(decisionOf(result), expected, t.name)
}
