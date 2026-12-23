import assert from 'node:assert/strict'
import { test } from 'node:test'
import { displayPaths, translateArguments } from '../hybrid-shell-preset/guard/paths.js'

const input = '/d/课程 作业/$&/build.log'
const path = 'D:\\课程 作业\\$&\\build.log'
const executable = Object.freeze({ arguments: Object.freeze({ file_path: input }) })
const block = text => ({ type: 'text', text })
const native = (text, value = { path }) => ({ content: [block(text)], value, isError: false })

test('八类工具只转换自己的路径参数，不改写冻结的原始调用、源码或命令', () => {
  for (const [key, names] of [
    ['file_path', ['read', 'edit', 'write', 'read_image']],
    ['path', ['glob', 'grep']],
    ['workdir', ['bash', 'pwsh']],
  ]) {
    const args = Object.freeze({
      path: input, workdir: input, file_path: input, content: input, old_string: input, new_string: input,
      command: 'echo "/d/课程 作业/$&/build.log"', pattern: '^/d/.*$', include: '*.log',
      offset: 4, limit: 13, extra: { path: input },
    })
    for (const name of names) {
      const actual = translateArguments(name, args, Object.freeze({ arguments: args }))
      assert.deepEqual(actual, { ...args, [key]: 'D:/课程 作业/$&/build.log' })
      assert.equal(actual.extra, args.extra)
      assert.equal(args[key], input)
    }
  }
})

test('盘根、末尾斜线、大小写盘符及带中文和空格的文件名均正常', () => {
  for (const [original, expected] of [
    ['/c', 'C:/'], ['/Z/', 'Z:/'], ['/x/练习 a/', 'X:/练习 a/'],
    ['/D/.gitignore', 'D:/.gitignore'], ['/e/abc/test[0].ts', 'E:/abc/test[0].ts'],
  ]) assert.equal(translateArguments('glob', { path: original }, {}).path, expected)
})

test('保留网络、设备、含歧义的路径、正则、普通参数、URL 和非盘符挂载', () => {
  for (const path of [
    undefined, 1, null, {}, '', 'D:/foo', 'D:\\foo', 'foo/bar', './a.ts', '../a', '/', '/usr/bin/bash',
    '/tmp/x', '/dev/null', '/mnt/d/foo', '/cygdrive/d/foo', 'https://example.invalid/d/x', 'file:///d:/x',
    '//host/share', '\\\\host\\share', '//?/D:/file', '\\\\?\\D:\\file', '/D:\\test', '/d/a:b',
    '/d//test', '/d/a///', '/d/../a', '/d/x/./y', '/d/x/..', '/d/.', '/d/abc.', '/d/name /a',
    '/d/a\\b', '/d/nul', '/d/CON.txt', '/d/aux .txt', '/d/conout$/file', '/d/PRN', '/d/lpt¹.txt',
    '/d/COM1', '/d/x/cOm9/file', '/d/file\t', '/d/a\n', '/d/\0file', '/d/*.js', '/d/a?', '/d/<file>',
  ]) {
    const args = { path }
    assert.equal(translateArguments('grep', args, {}), args, String(path))
  }
  const args = { file_path: input }
  for (const name of ['apply_patch', 'present', 'mcp_read', 'constructor', 'toString', 'grep', 'bash']) {
    assert.equal(translateArguments(name, args, {}), args)
  }
  assert.equal(translateArguments('read', args, undefined), args)
})

test('远端、旧版 environment 和嵌套远端工具均不转换路径和显示内容', () => {
  const result = native('<path>' + path + '</path>\n<type>file</type>')
  for (const remote of [{ host: { id: 'remote' } }, { environment: { id: 'container' } }]) {
    for (const exec of [
      { ...executable, ...remote }, { ...executable, parent: remote },
      { arguments: { ...executable.arguments, ...remote } },
    ]) {
      assert.equal(translateArguments('read', exec.arguments, exec), exec.arguments)
      assert.equal(displayPaths('read', exec, result), result.content)
    }
  }
})

test('文件工具只恢复对应的路径头或编辑确认，保留日志预览、续读、图片和原始结构', () => {
  const body = '\n<type>file</type>\n<content>\n1: ' + path +
    '\n2: token=【已隐藏】\n(Preview omitted progress lines 3-50.)\n(Use offset=51 to continue.)\n</content>'
  for (const name of ['read', 'write', 'read_image']) {
    const text = name === 'read_image' ? '\n<type>image</type>\n<content>\nimage\n</content>' : body
    const result = native('<path>' + path + '</path>' + text)
    result.meta = { path }
    if (name === 'read_image') result.content.push({ type: 'image', attachment: {} })
    const copy = structuredClone(result)
    const content = displayPaths(name, executable, result)
    assert.equal(content[0].text, '<path>' + input + '</path>' + text)
    assert.equal(content[1], result.content[1])
    assert.deepEqual(result, copy)
  }
  const edit = native('The file ' + path + ' has been updated successfully.')
  assert.equal(displayPaths('edit', executable, edit)[0].text, 'The file ' + input + ' has been updated successfully.')
})

test('搜索只恢复本次目录下且在结构化结果中的绝对文件标题，保留命中正文、相似目录与截断提示', () => {
  const exec = { arguments: { path: '/d/课程 作业/' } }
  const other = path.replace('作业', '作业2')
  const paths = [path, other, 'D:\\课程 作业\\..\\X', 'src/file.ts']
  const unexpected = 'D:\\课程 作业\\copy.txt'
  const tail = '\n\n(Showing 3 of 5 paths. Full sorted result stored at: ' + path + '.)'
  const listed = [path, other, paths[2], paths[3], unexpected].join('\n')
  const glob = native(listed + tail, { paths })
  assert.equal(displayPaths('glob', exec, glob)[0].text, input + listed.slice(path.length) + tail)
  const matches = paths.map(path => ({ path, lineNumber: 7, line: path }))
  const found = 'Found 4 matches\n\n' + matches.map(m => m.path + '\nLine 7: ' + m.line).join('\n\n')
  const grep = native(found, { matches })
  assert.equal(displayPaths('grep', exec, grep)[0].text, found.replace(path, () => input))
  assert.equal(displayPaths('grep', { arguments: { path: '/d' } }, native('Found 1 match\n\n' + path +
    '\nLine 1: example', { matches }))[0].text, 'Found 1 match\n\n' + input + '\nLine 1: example')
})

test('错误只恢复当前路径的明确位置，保留错误码、参数、权限错误和其他诊断原文', () => {
  for (const [name, message] of [
    ['read', 'Error: cannot read "' + path + '": not found'],
    ['write', 'Error: cannot modify "' + path + '": file has not been read'],
    ['edit', 'Error: cannot edit "' + path + '": file changed since it was read'],
    ['read', 'Error: offset 333 is out of range for "' + path + '" (2 lines)'],
    ['grep', 'Error: grep search failed (exit 2): rg: ' + path + ': IO error for operation on ' + path + ': missing'],
  ]) {
    const exec = name === 'grep' ? { arguments: { path: input } } : executable
    const result = { isError: true, content: [block(message)], error: { message, info: { code: 'FS_NOT_FOUND' } } }
    const copy = structuredClone(result)
    assert.equal(displayPaths(name, exec, result)[0].text, message.replaceAll(path, () => input))
    assert.deepEqual(result, copy)
  }
  for (const text of [
    'Error: cannot read "' + path + '.bak": not found', 'Error: FS_SANDBOX_DENIED ' + path,
    'Error: grep pattern rejected by ripgrep: ' + path, 'unexpected ' + path,
  ]) {
    const result = { isError: true, content: [block(text)] }
    assert.equal(displayPaths('read', executable, result), result.content)
  }
})

test('保留命令标准输出、非 MSYS 调用及解析到不同实际位置的文件路径', () => {
  for (const name of ['bash', 'pwsh']) {
    const out = native('stdout\n' + path + '\n', { cwd: path })
    assert.equal(displayPaths(name, { arguments: { workdir: input } }, out), out.content)
  }
  const out = native('<path>' + path + '</path>\n<type>file</type>')
  assert.equal(displayPaths('read', { arguments: { file_path: path } }, out), out.content)
  assert.equal(displayPaths('read', { arguments: { file_path: '/d/other' } }, out), out.content)
  assert.equal(displayPaths('read', executable, { ...out, value: undefined }), out.content)
})
