// Run inside check-coding's disposable workspace, using real DSH tools.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

const msys = path => '/' + path[0].toLowerCase() + path.slice(2).replaceAll('\\', '/')

export async function checkPaths({ ctx, agent, project }) {
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), 'hybrid')
  assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, 'workspace-write')
  assert.match(project, /^[a-z]:\\/i)
  const dir = mkdtempSync(join(project, '路径 练习-'))
  let id = 0
  async function call(name, args, error) {
    const { results: [{ result }] } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(25_000),
      calls: [{ id: 'path-' + ++id, name, arguments: JSON.stringify(args) }],
    })
    assert.equal(result.isError, !!error, name + ' ' + (result.error?.info?.code ?? ''))
    if (error) assert.equal(result.error.info.code, error)
    return { text: result.content.map(block => block.text).join('\n'), value: result.value, meta: result.meta }
  }

  const file = join(dir, 'sample.txt')
  const file_path = msys(file)
  const literal = '/q/path-keep'
  const content = literal + '\n' + file + '\n'
  const created = await call('write', { file_path, content })
  assert.ok(created.text.startsWith('<path>' + file_path + '</path>'))
  assert.equal(readFileSync(file, 'utf8'), content)
  const read = await call('read', { file_path })
  assert.ok(read.text.startsWith('<path>' + file_path + '</path>'))
  assert.ok(read.text.includes('2: ' + file), '原文中的 Windows 路径不应转换')
  assert.equal(relative(file, read.value.path), '')
  assert.equal(read.value.lines[0].text, literal)

  const path = msys(dir)
  const listed = await call('glob', { path, pattern: '*.txt' })
  assert.deepEqual(listed.value.paths.map(name => basename(name)), ['sample.txt'])
  const found = await call('grep', { path, pattern: literal, include: 'sample.txt' })
  assert.equal(found.value.matches.length, 1)
  assert.ok(found.text.includes('Line 1: ' + literal))
  const edit = await call('edit', { file_path, old_string: literal, new_string: '/e/new-value' })
  assert.ok(edit.text.startsWith('The file ' + file_path + ' has been updated'))
  assert.equal(readFileSync(file, 'utf8'), content.replace(literal, '/e/new-value'))

  // Only workdir is a path. The PowerShell string must remain literal.
  const shell = await call('pwsh', {
    workdir: path, command: "if (Test-Path -LiteralPath 'sample.txt') { '/q/path-keep' }",
    description: 'Check a disposable working directory and literal text',
  })
  assert.equal(shell.value.sandbox.mode, 'workspace-write')
  assert.equal(shell.value.exitCode, 0)
  assert.equal(relative(dir, shell.value.cwd), '')
  assert.equal(shell.value.stdout.text.trim(), literal)

  const missing = msys(join(dir, 'missing.txt'))
  const failed = await call('read', { file_path: missing }, 'FS_NOT_FOUND')
  assert.ok(failed.text.includes('"' + missing + '"'), '读取失败应保留用户提供的路径')

  // DSH also allows writes to the OS temp directory. Use a sibling of both
  // the disposable project and the child's private TEMP for this check.
  assert.equal(dirname(project), process.env.DSH_HOME)
  const outside = join(dirname(project), 'outside.txt')
  writeFileSync(outside, 'unchanged', { flag: 'wx' })
  await call('read', { file_path: msys(outside) })
  await call('edit', { file_path: msys(outside), old_string: 'unchanged', new_string: 'denied' }, 'FS_SANDBOX_DENIED')
  assert.equal(readFileSync(outside, 'utf8'), 'unchanged')

  // Both spellings must identify the same observed file, even across a
  // concurrent student save. Preserve the save when a fresh edit succeeds.
  const shared = join(dir, 'shared.txt')
  writeFileSync(shared, 'Before\n', { flag: 'wx' })
  const change = { file_path: msys(shared), old_string: 'Before', new_string: 'After' }
  const unread = await call('edit', change, 'FS_NOT_OBSERVED')
  assert.ok(unread.text.includes('DSH 内置 read'))
  await call('read', { file_path: change.file_path })
  writeFileSync(shared, '课堂批注\nBefore\n')
  const stale = await call('edit', { ...change, file_path: shared }, 'FS_STALE_VERSION')
  assert.ok(stale.text.includes('保留对方的修改') && stale.text.includes('不要原样重试'))
  assert.equal(readFileSync(shared, 'utf8'), '课堂批注\nBefore\n')
  await call('read', { file_path: shared })
  await call('edit', change)
  assert.equal(readFileSync(shared, 'utf8'), '课堂批注\nAfter\n')

  const log = join(dir, 'attempt.log')
  const marker = 'SyntheticPathOnlyToken'
  const body = ('ERROR retry ETIMEDOUT token=' + marker + '\n').repeat(40) + 'FATAL src/task.ts:27 ENOENT\n'
  writeFileSync(log, body, { flag: 'wx' })
  const summary = await call('read', { file_path: msys(log) })
  const range = await call('read', { file_path: msys(log), offset: 3, limit: 1 })
  const grep = await call('grep', { path, pattern: 'ETIMEDOUT', include: 'attempt.log' })
  for (const result of [summary, range, grep]) {
    assert.ok(!JSON.stringify(result).includes(marker))
    assert.ok(result.text.includes('【已隐藏】'))
  }
  assert.ok(summary.text.startsWith('<path>' + msys(log) + '</path>'))
  assert.ok(summary.text.includes('共 40 次，末次第 40 行') && summary.text.includes('41: FATAL'))
  assert.ok(range.text.includes('3: ERROR') && range.text.includes('Use offset=4 to continue'))
  assert.equal(grep.value.matches.length, 40)
  assert.equal(readFileSync(log, 'utf8'), body)
  console.log('通过：中文和空格目录的读、写、编辑、查找及受限 PowerShell 工作目录均通过。外部修改被拒绝，路径回显、错误、版本保护和日志脱敏已核对。')
}
