import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkDecision, createGuard } from './guard-fixture.mjs'

// 这里只检查 Guard 是否让调用继续，不模拟操作系统实际读写文件。
const git = { command: 'git status' }

for (const mode of ['read-only', 'workspace-write']) {
  for (const background of [false, true]) {
    test(`${mode} 应拦住${background ? '后台' : '前台'}无沙箱 Bash`, async (t) => {
      const call = createGuard({ mode })
      const result = await call('bash', { ...git, run_in_background: background })
      checkDecision(t, result, 'restricted')
    })
  }

  test(`${mode} 允许受控 PowerShell 查看 Git 状态`, async (t) => {
    const call = createGuard({ mode })
    checkDecision(t, await call('pwsh', git), 'allow')
  })

  test(`${mode} 保留 PowerShell 的 Windows 查询`, async (t) => {
    const call = createGuard({ mode })
    checkDecision(t, await call('pwsh', { command: 'Get-Service' }), 'allow')
  })

  test(`${mode} 不干预其他预设的 Bash`, async (t) => {
    const call = createGuard({ mode, preset: 'standard' })
    checkDecision(t, await call('bash', git), 'allow')
  })

  test(`${mode} 不干预文件阅读工具`, async (t) => {
    const call = createGuard({ mode })
    checkDecision(t, await call('read', { path: 'example.txt' }), 'allow')
  })
}

test('完全访问时允许后台 Bash 执行开发命令', async (t) => {
  const call = createGuard({ mode: 'danger-full-access' })
  checkDecision(t, await call('bash', { ...git, run_in_background: true }), 'allow')
})

test('完全访问时允许 PowerShell 查询 Windows 服务', async (t) => {
  const call = createGuard({ mode: 'danger-full-access' })
  checkDecision(t, await call('pwsh', { command: 'Get-Service' }), 'allow')
})

test('同一条命令在完全访问时提示改用 PowerShell，在只读时明确提示权限受限', async (t) => {
  let mode = 'danger-full-access'
  const call = createGuard({ mode: () => mode })
  const args = { command: 'Get-Service' }
  checkDecision(t, await call('bash', args), 'pwsh')
  mode = 'read-only'
  const result = await call('bash', args)
  checkDecision(t, result, 'restricted')
  assert.match(result.reason, /read-only/)
})

test('无法确认调用者是混合预设时不介入，也不读取其会话权限', async (t) => {
  const mode = t.mock.fn(() => 'read-only')
  const call = createGuard({ preset: null, mode })
  checkDecision(t, await call('bash', { command: 'Get-Service' }), 'allow')
  assert.equal(mode.mock.callCount(), 0)
})

test('同一会话切换权限后，下一次 Bash 调用立即遵守新权限', async (t) => {
  let mode = 'danger-full-access'
  const call = createGuard({ mode: () => mode })
  checkDecision(t, await call('bash', git), 'allow')
  mode = 'read-only'
  checkDecision(t, await call('bash', git), 'restricted')
  mode = 'danger-full-access'
  checkDecision(t, await call('bash', git), 'allow')
})

for (const [scenario, options] of [
  ['找不到权限服务', { mode: null }],
  ['权限服务没有返回模式', { mode: () => undefined }],
  ['读取权限出错', { mode: () => { throw new Error('模拟权限服务异常') } }],
  ['权限模式未知', { mode: 'unknown' }],
  ['缺少会话', { session: null }],
]) {
  test(`${scenario}时，混合模式应暂停使用无沙箱 Bash`, async (t) => {
    const call = createGuard(options)
    checkDecision(t, await call('bash', git), 'restricted')
  })

  test(`${scenario}时，仍允许受控 PowerShell 查看 Git 状态`, async (t) => {
    const call = createGuard(options)
    checkDecision(t, await call('pwsh', git), 'allow')
  })
}

test('受限时先拒绝 Bash，不能等到下游审批或只提示命令方言错误', async (t) => {
  const call = createGuard({ mode: 'read-only' })
  const result = await call('bash', { command: 'Get-Service' }, {
    next: () => assert.fail('权限检查应在调用 next 之前拒绝'),
  })
  checkDecision(t, result, 'restricted')
})

test('Bash 参数不能将只读会话改成完全访问', async (t) => {
  const call = createGuard({ mode: 'read-only' })
  const args = { ...git, sandbox_permissions: 'danger-full-access', justification: '模拟请求' }
  checkDecision(t, await call('bash', args), 'restricted')
})

test('前面的监听器提前放行时，最终检查仍拦住受限 Bash', async (t) => {
  const call = createGuard({ mode: 'workspace-write' })
  checkDecision(t, await call('bash', git, { skipPre: true }), 'restricted')
})

test('两次检查之间收紧权限时，最终检查采用新权限', async (t) => {
  let mode = 'danger-full-access'
  const call = createGuard({ mode: () => mode })
  const result = await call('bash', git, {
    next() {
      mode = 'read-only'
      return { kind: 'allow' }
    },
  })
  assert.equal(mode, 'read-only')
  checkDecision(t, result, 'restricted')
})

test('受控 PowerShell 保留下游的审批请求和拒绝决定', async () => {
  const call = createGuard({ mode: 'read-only' })
  for (const decision of [{ kind: 'ask' }, { kind: 'deny', reason: '模拟拒绝' }]) {
    assert.equal(await call('pwsh', git, { next: () => decision }), decision)
  }
})
