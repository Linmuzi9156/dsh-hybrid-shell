import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bashCaller } from '../hybrid-shell-preset/guard/bash-executor.js'
import { bashBase, hostCapabilities, toolPlugin } from '../hybrid-shell-preset/guard/host-compat.js'
import { adaptTool, apply } from '../hybrid-shell-preset/guard/tool-adapter.js'

class Legacy { resolve() {} }
class Modern extends Legacy { executeArgv() {} }
const modernTools = { HostUnavailableError: Error, defineTool: options => options }
const request = Object.freeze({ file_path: '/d/课程 1/a.txt', limit: 3 })
const dispatch = Object.freeze({ arguments: request, token: {}, signal: new AbortController().signal })

test('仅为本地未读取或旧版本修改提供重读指引，不重试、不改变错误、不覆盖拒绝', () => {
  const native = { name: 'edit', execute() { assert.fail('提示不得重新调用工具') } }
  const tool = adaptTool(native, true)
  const content = Object.freeze([Object.freeze({ type: 'text', text: 'unchanged' })])
  for (const code of ['FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'FS_SANDBOX_DENIED']) {
    const failure = Object.freeze({ isError: true, error: { info: { code } }, content })
    const shown = tool.finalizeContent(dispatch, failure)
    assert.equal(shown[0], content[0])
    if (code === 'FS_SANDBOX_DENIED') assert.equal(shown, content)
    else assert.match(shown.at(-1).text, /DSH 内置 read/)
    assert.equal(failure.error.info.code, code)
    assert.equal(tool.finalizeContent({ ...dispatch, host: {} }, failure), content)
    assert.equal(tool.finalizeContent({ ...dispatch, environment: {} }, failure), content)
    assert.equal(tool.finalizeContent({ ...dispatch, parent: {} }, failure), content)
  }
})

test('分别检测新旧宿主的执行器、远端绑定和输出接口，不按版本号猜测', () => {
  const old = { default: Legacy }
  const current = { LocalBashExecutor: Modern, default: Legacy }
  assert.equal(bashBase(old), Legacy)
  assert.equal(bashBase(current), Modern)
  const oldTools = { EnvironmentUnavailableError: Error, defineTool: ({ execute }) => ({ execute }) }
  assert.deepEqual(hostCapabilities(old, oldTools), { argv: false, binding: 'environment', finalize: false })
  assert.deepEqual(hostCapabilities(current, modernTools), { argv: true, binding: 'host', finalize: true })
  assert.deepEqual(hostCapabilities(old, { ...oldTools, ...modernTools }),
    { argv: false, binding: 'host', finalize: true })
  assert.deepEqual(hostCapabilities(current, { defineTool() { throw new Error('unsupported') } }),
    { argv: true, binding: 'local', finalize: false })
})

test('识别命名和默认对象导出，缺失或未知的 API 不误报为可用', () => {
  const native = { apply() {} }
  assert.equal(toolPlugin(native), native)
  assert.equal(toolPlugin({ default: native }), native)
  for (const mod of [undefined, null, {}, { apply: 1 }, { default: () => {} }, { default: class {} }]) {
    assert.equal(toolPlugin(mod), undefined)
    assert.equal(bashBase(mod), undefined)
    assert.deepEqual(hostCapabilities(mod, mod), { argv: false, binding: 'local', finalize: false })
  }
})

test('保留原生工具定义和来源链，只有原生执行函数接收转换后的路径', async () => {
  const value = Object.freeze({ path: 'D:/课程 1/a.txt' })
  const original = Object.freeze({
    name: 'read', origin: { name: 'underlying' }, host: 'bound', output: {}, parameters: {},
    async execute(args, exec) {
      assert.equal(this, original)
      assert.equal(exec, dispatch)
      assert.equal(exec.arguments, request)
      assert.notEqual(args, request)
      assert.deepEqual(args, { ...request, file_path: value.path })
      return value
    },
  })
  const tool = adaptTool(original, true)
  assert.equal(tool.origin, original)
  assert.equal(tool.origin.origin, original.origin)
  assert.equal(tool.output, original.output)
  assert.equal(tool.parameters, original.parameters)
  assert.equal(tool.host, 'bound')
  assert.equal(await tool.execute(request, dispatch), value)
  assert.equal(request.file_path, '/d/课程 1/a.txt')
})

test('旧 environment 和新 host 远端调用均原样转交，保留原生失败', async () => {
  for (const field of ['environment', 'host']) {
    const exec = Object.freeze({ ...dispatch, [field]: { id: 'remote' } })
    const failure = new Error('native error')
    const tool = adaptTool({
      name: 'read', [field]: 'bound',
      async execute(args, execution) {
        assert.equal(args, request)
        assert.equal(execution, exec)
        throw failure
      },
    }, true)
    assert.equal(tool[field], 'bound')
    await assert.rejects(tool.execute(request, exec), error => error === failure)
    const result = { isError: true, content: [{ type: 'text', text: 'Error: cannot read "D:/课程 1/a.txt"' }] }
    assert.equal(tool.finalizeContent(exec, result), result.content)
  }
})

test('保留前置输出处理，恢复路径时不撤销脱敏，旧宿主不注入额外处理', () => {
  const original = { name: 'read' }
  const result = Object.freeze({
    isError: false, value: { path: 'D:/课程 1/a.txt' }, content: [{ type: 'text', text: 'before' }],
  })
  const masked = Object.freeze([{ type: 'text', text: '<path>D:/课程 1/a.txt</path>\n【已隐藏】' }])
  let calls = 0
  assert.equal(adaptTool(original, false).finalizeContent, undefined)
  original.finalizeContent = function (exec, incoming) {
    assert.equal(this, original)
    assert.equal(exec, dispatch)
    assert.equal(incoming, result)
    calls++
    return masked
  }
  assert.equal(adaptTool(original, false).finalizeContent, original.finalizeContent)
  const content = adaptTool(original, true).finalizeContent(dispatch, result)
  assert.equal(calls, 1)
  assert.equal(content[0].text, '<path>/d/课程 1/a.txt</path>\n【已隐藏】')
  assert.equal(result.content[0].text, 'before')
  assert.equal(masked[0].text, '<path>D:/课程 1/a.txt</path>\n【已隐藏】')
})

test('并发调用的 Bash 仅在自身执行期间持有对应会话', async () => {
  const tool = adaptTool({ name: 'bash', async execute(args, exec) {
    await Promise.resolve()
    assert.equal(args.workdir, 'D:/作业')
    assert.equal(args.command, 'echo /d/作业')
    assert.equal(bashCaller.getStore(), exec.agent.session)
  } }, true)
  await Promise.all([1, 2].map(id => tool.execute(
    { workdir: '/d/作业', command: 'echo /d/作业' }, { agent: { session: { id } } })))
  assert.equal(bashCaller.getStore(), undefined)
})

test('不在支持列表的组件不能请求导入任意模块', async () => {
  await assert.rejects(apply({}, { component: 'unknown' }), /未知/)
})

test('无法识别的原生插件类型交给宿主加载，不改配置也不假定支持路径转换', async () => {
  class NativeComponent {}
  const tree = { async import(name) {
    assert.equal(name, '@deepseek-ai/dsh-tool-fs-search')
    return { default: NativeComponent }
  } }
  let activated = false
  await apply({
    fiber: { entry: { parent: { tree } } },
    plugin(component, config) {
      assert.equal(component, NativeComponent)
      assert.deepEqual(config, { sampleOverCapGlobResults: false })
      return { await: async () => { activated = true } }
    },
  }, { component: 'tool-fs-search', sampleOverCapGlobResults: false })
  assert.ok(activated)
})

test('Windows 旧接口仍然接收本地路径，不依赖新版输出钩子',
  { skip: process.platform !== 'win32' }, async () => {
    let registered
    const scope = { tools: { register(tool) { registered = tool } } }
    const native = { name: 'read', environment: 'bound', execute: async args => args.file_path }
    const tree = { async import(name) {
      if (name === '@deepseek-ai/dsh-tool-fs') return { apply(ctx) { ctx.tools.register(native) } }
      assert.equal(name, '@deepseek-ai/dsh-tools')
      return { EnvironmentUnavailableError: Error, defineTool: () => ({}) }
    } }
    await apply({
      fiber: { entry: { parent: { tree } } },
      plugin(plugin, options) { return { await: () => plugin.apply(scope, options) } },
    }, { component: 'tool-fs' })
    assert.equal(registered.origin, native)
    assert.equal(registered.finalizeContent, undefined)
    assert.equal(await registered.execute(request, dispatch), 'D:/课程 1/a.txt')
    assert.equal(await registered.execute(request, { ...dispatch, environment: {} }), request.file_path)
  })

test('Windows 只包装本预设的工具，附件服务晚注册时也保留路径适配和卸载函数',
  { skip: process.platform !== 'win32' }, async () => {
    const primary = [], late = []
    const dispose = () => {}
    const registry = list => ({ register(tool) { list.push(tool); return dispose } })
    const tools = registry(primary)
    const originalRegister = tools.register
    const read = { name: 'read', execute: async args => args }
    const image = { ...read, name: 'read_image' }
    let injectLater
    const scope = {
      tools,
      inject(names, callback) {
        assert.deepEqual(names, ['attachments'])
        injectLater = callback
        return dispose
      },
    }
    const native = {
      inject: ['tools'], Config: {},
      apply(local, options) {
        assert.deepEqual(options, { applyPatch: false })
        assert.equal(local.tools.register(read), dispose)
        assert.equal(local.inject(['attachments'], extra => extra.tools.register(image)), dispose)
      },
    }
    const tree = { async import(name) {
      if (name === '@deepseek-ai/dsh-tool-fs') return { default: native }
      assert.equal(name, '@deepseek-ai/dsh-tools')
      return modernTools
    } }
    const ctx = {
      fiber: { entry: { parent: { tree } } },
      plugin(plugin, options) {
        assert.equal(plugin.inject, native.inject)
        assert.equal(plugin.Config, native.Config)
        return { await: async () => plugin.apply(scope, options) }
      },
    }
    await apply(ctx, { component: 'tool-fs', applyPatch: false })
    assert.equal(late.length, 0)
    assert.equal(injectLater({ tools: registry(late) }), dispose)
    assert.equal(primary[0].origin, read)
    assert.equal(late[0].origin, image)
    assert.equal((await late[0].execute(request, dispatch)).file_path, 'D:/课程 1/a.txt')
    assert.equal(scope.tools.register, originalRegister)
    scope.tools.register(image)
    assert.equal(primary[1], image)
  })
