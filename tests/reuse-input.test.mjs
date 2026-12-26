import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adaptTool } from '../hybrid-shell-preset/guard/tool-adapter.js'
import { displayPaths } from '../hybrid-shell-preset/guard/paths.js'

test('搜索不改系统指引和工具参数，仅在本地单条命中后提示下一步', () => {
  const path = 'doc.txt'
  const line = 'example'
  const match = { path, lineNumber: 4, line }
  const lookup = {
    glob: [{ paths: [path] }, path],
    grep: [{ matches: [match] }, 'Found 1 match\n\ndoc.txt\nLine 4: example'],
  }
  for (const [name, [value, text]] of Object.entries(lookup)) {
    const guidance = Object.freeze({ order: 'TOOL_' + name.toUpperCase(), text: 'original' })
    const original = Object.freeze({ name, guidance, parameters: {}, description: 'original' })
    const tool = adaptTool(original, true)
    assert.equal(tool.guidance, guidance)
    assert.equal(tool.origin, original)
    assert.equal(tool.parameters, original.parameters)
    assert.equal(tool.description, original.description)
    const content = Object.freeze([Object.freeze({ type:'text', text })])
    const result = Object.freeze({ value, content })
    const shown = tool.finalizeContent({}, result)
    assert.equal(shown.length, 2)
    assert.equal(shown[0], content[0])
    assert.match(shown[1].text, name === 'glob' ? /path directly/ : /Read before editing/)
    for (const exec of [{host:{}}, {environment:{}}, {parent:{}}]) assert.equal(tool.finalizeContent(exec, result), content)
    for (const extra of [{isError:true}, {value:{}}, {value:{paths:[path,path],matches:[match,match]}},
      {value:{paths:['different'],matches:[{...match,line:'different'}]}}]) {
      assert.equal(tool.finalizeContent({}, {...result,...extra}), content)
    }
    for (const data of [[{type:'text',text:text+'\\npartial'}], [...content,...content]]) {
      assert.equal(tool.finalizeContent({}, {...result,content:data}), data)
    }
  }
})

test('不把脱敏片段、截断行及不完整的搜索结果提示为可直接引用', () => {
  const tool = adaptTool({ name:'grep' }, true)
  for (const line of ['token=【已隐藏】', 'Incomplete... (line truncated to 42 chars)', 'partial']) {
    const value = { matches:[{path:'file.log',line,lineNumber:4}] }
    if (line === 'partial') value.incomplete = ''
    const content = [{ type:'text', text:'Found 1 match\n\nfile.log\nLine 4: ' + line }]
    assert.equal(tool.finalizeContent({}, { value, content }), content)
  }
})

test('内置长行只增加补读方法，保留正文、元数据和被截掉的片段，不引导读取日志或远端', () => {
  const lead = 'a'.repeat(2000)
  const tail = 'SyntheticUnseenTarget'
  const shortened = lead + '... (line truncated to 2000 chars)'
  for (const name of ['read', 'grep']) {
    const tool = adaptTool({name, execute() { assert.fail() }}, true)
    function page(path) {
      const text = name === 'read'
        ? '<path>' + path + '</path>\n<type>file</type>\n<content>\n1: ' + shortened + '\n\n(End of file - total 1 lines)\n</content>'
        : 'Found 1 match\n\n' + path + '\nLine 1: ' + lead + ' (line truncated)'
      const value = name === 'read' ? {path, lines:[{number:1, text:shortened}]} :
        {matches:[{path, lineNumber:1, line:lead + tail}]}
      return Object.freeze({ value, content: Object.freeze([{type:'text', text}]) })
    }
    const result = page('course.tsv')
    const before = JSON.stringify(result)
    const shown = tool.finalizeContent({}, result)
    assert.equal(shown[0], result.content[0])
    assert.match(shown[1].text, /project-navigator.*find.*read 文件:行:列.*内置 read/)
    assert.ok(!JSON.stringify(shown).includes(tail))
    assert.equal(JSON.stringify(result), before)
    for (const extra of [{host:{}}, {parent:{}}, {environment:{}}, {arguments:{environment:{}}}]) {
      assert.equal(tool.finalizeContent(extra, result), result.content)
    }
    for (const path of ['task.log', 'task.log.2.txt', 'task.jsonl', '.env.js', 'credentials.csv', 'app.min.js']) {
      const skipped = page(path)
      assert.equal(tool.finalizeContent({}, skipped), skipped.content)
    }
    for (const change of [{value:{}}, {isError:true}, {content:[{type:'text', text:'other (line truncated)'}]}]) {
      const other = {...result, ...change}
      assert.equal(tool.finalizeContent({}, other), other.content)
    }
  }
})

test('只给本机 PowerShell 的工作区授权失败追加中文说明，不更改、重试或扩大权限', () => {
  const denied = 'Error: sandbox-local: windows-acl workspace grant failed: Win32Error'
  const content = Object.freeze([{ type:'text', text:denied }])
  const failure = { content, isError:true, error:{info:{code:'SANDBOX_UNAVAILABLE'}} }
  const tool = adaptTool({ name:'pwsh', execute(){ assert.fail() } }, true)
  const shown = tool.finalizeContent({}, failure)
  assert.equal(shown[0], content[0])
  assert.match(shown[1].text, /命令未执行.*保留权限.*内置文件工具/)
  for (const extra of [{host:{}}, {environment:{}}, {parent:{}}]) assert.equal(tool.finalizeContent(extra, failure), content)
  assert.equal(tool.finalizeContent({}, { ...failure, isError:false }), content)
  assert.equal(adaptTool({ name:'bash' }, true).finalizeContent({},failure), content)
  const other = [{ type:'text', text:'command output ' + denied }]
  assert.equal(tool.finalizeContent({}, { ...failure, content:other }), other)
})

test('只有本地 PowerShell 的失败状态、命令和报错相符时才追加路径提示，不回显参数或重试', () => {
  const tool = adaptTool({ name:'pwsh', execute() { assert.fail() } }, true)
  const content = Object.freeze([{ type:'text', text:'native failure' }])
  for (const [path, text, expected] of [
    ['src/{a,b}.ts', 'ParserError: \r\nLine |\r\n1 | ... src/{a,b}.ts', /大括号.*分别/],
    ["'src/*.ts'", 'rg: src/*.ts: IO error for operation on src/*.ts: invalid (os error 123)\n', /通配符.*-g/],
  ]) {
    const command = '$env:Path=$env:DSH_HYBRID_BIN; rg -n -F -- HiddenSearchWord ' + path
    const exec = { arguments:{ command } }
    const sandbox = Object.freeze({ mode:'workspace-write', denied:false })
    const value = Object.freeze({ exitCode:1, sandbox, stderr:{ text } })
    const result = Object.freeze({ isError:false, value, content })
    const shown = tool.finalizeContent(exec, result)
    assert.equal(shown[0], content[0])
    assert.match(shown[1].text, expected)
    assert.doesNotMatch(shown[1].text, /HiddenSearchWord|Bash|未执行/)
    for (const extra of [{host:{}}, {environment:{}}, {parent:{}}, {arguments:{command:'Write-Output sample'}},
      {arguments:{command:'rg x -g "*.ts" src'}}, {arguments:{command, host:'remote'}}]) {
      assert.equal(tool.finalizeContent({...exec, ...extra}, result), content)
    }
    for (const patch of [{exitCode:0}, {aborted:true}, {timedOut:true}, {sandbox:{denied:true}},
      {stderr:{text:''}}, {stderr:{text:'OtherError: access denied'}}, {stderr:{text:'rg: data (os error 5)'}},
      {stderr:{text:'ParserError: different problem'}}, {stderr:{text:'rg: other/*.ts: invalid (os error 123)'}}]) {
      assert.equal(tool.finalizeContent(exec, { ...result, value:{...value, ...patch} }), content)
    }
    assert.equal(tool.finalizeContent(exec, {...result, isError:true}), content)
    assert.equal(adaptTool({name:'bash'}, true).finalizeContent(exec, result), content)
  }
})

const file = '课程 资料/文件.log'
const root = 'D:/class'
const session = { header: { cwd: root } }
const dispatch = { agent: { session }, arguments: { file_path: file } }
const full = root + '/' + file
const body = '\n<type>file</type>\n<content>\n1: D:/class/文件 【已隐藏】\n</content>'
const wrap = (path, text = '<path>' + path + '</path>' + body) => ({
  value: Object.freeze({ path }), content: Object.freeze([Object.freeze({ type: 'text', text })]),
})
test('同内容的不同工作区仅压缩匹配的本地路径头，不碰正文、实际文件路径或工具确认语句', () => {
  for (const cwd of [root, 'D:/different', 'D:/', 'c:/student/dir']) {
    const path = (cwd.replace(/\/$/, '') + '/' + file).replaceAll('/', '\\')
    const exec = { ...dispatch, agent: { session: { header: { cwd } } } }
    const r = wrap(path)
    const visible = displayPaths('read', exec, r)
    assert.equal(visible[0].text, '<path>' + file + '</path>' + body)
    assert.equal(r.value.path, path)
    assert.ok(r.content[0].text.includes(path))
    const edit = wrap(path, 'The file ' + path + ' has been updated successfully.')
    assert.equal(displayPaths('edit', exec, edit)[0].text, 'The file ' + file + ' has been updated successfully.')
  }
})

test('远端、子调用、非标准路径、解析目标变化及失败结果原样保留', () => {
  const r = wrap(full)
  for (const extra of [{host:{}}, {environment:{}}, {parent:{}}, {agent:{}},
    {agent:{session:{header:{cwd:'D:/class2'}}}}, {arguments:{file_path:file,host:{}}}]) {
    assert.equal(displayPaths('read', { ...dispatch,...extra }, r), r.content)
  }
  for (const input of ['../x', '././x', 'a//x', 'x:n', 'a/./x', 'a/CON', 'x.', 'a/../x', 'x\ny', 'a\\\\b', '/root', 'C:/x']) {
    const item = wrap(root + '/' + input.replaceAll('\\', '/'))
    assert.equal(displayPaths('read', { ...dispatch, arguments:{file_path:input} }, item), item.content)
  }
  for (const item of [wrap('D:/other/' + file), wrap(full,'unexpected'), { ...r, isError:true }]) {
    assert.equal(displayPaths('read', dispatch, item), item.content)
  }
  for (const name of ['write','read_image','grep','glob']) assert.equal(displayPaths(name, dispatch, r), r.content)
})
