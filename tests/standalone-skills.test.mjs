import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { cleanScratch } from '../scripts/check-scratch.mjs'
import { searchFailure } from '../hybrid-shell-preset/skills/project-navigator/scripts/catalog.mjs'
import { protectedLines as nativeMask } from '../hybrid-shell-preset/guard/native/privacy.mjs'
import { protectedLines as skillMask } from '../hybrid-shell-preset/skills/log-triage/scripts/privacy-core.mjs'
import { protectedLines as navMask } from '../hybrid-shell-preset/skills/project-navigator/scripts/privacy-core.mjs'
import { search as nativeSearch } from '../hybrid-shell-preset/guard/native/diagnostics.mjs'
import { search as skillSearch } from '../hybrid-shell-preset/skills/log-triage/scripts/diagnostics.mjs'

const plugin = fileURLToPath(new URL('../hybrid-shell-preset', import.meta.url))
const marker = 'SyntheticCourseKeyOnly29'
const nav = 'project-navigator/scripts/project.mjs'
const log = 'log-triage/scripts/log.mjs'
const shell = 'windows-shell-check/scripts/check.mjs'

function sample(t) {
  const parent = realpathSync.native(tmpdir())
  const box = mkdtempDisposableSync(join(parent, 'standalone-skills-'))
  t.after(() => cleanScratch(box, parent))
  const cwd = join(box.path, '课程 目录')
  const temp = join(box.path, 'cache')
  mkdirSync(cwd)
  mkdirSync(temp)
  const vars = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(SystemRoot|WINDIR|ComSpec|PATHEXT)$/i.test(k)))
  const env = { ...vars, PATH: '', DSH_SESSION_ID: 'lesson', DSH_SHELL: '1', DSH_HYBRID_CONTEXT: '1',
    DSH_HOME: box.path, DSH_PROFILE: 'test', TEMP: temp, TMP: temp, TMPDIR: temp }
  function run(skill, args, { status = 0, input, extra } = {}) {
    const r = spawnSync(process.execPath, [join(plugin, 'skills', skill), ...args], {
      windowsHide: true, cwd, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 12000,
    })
    assert.ifError(r.error)
    assert.ok(!(r.stdout + r.stderr).includes(marker))
    assert.equal(r.status, status, r.stderr)
    return (status ? r.stderr : r.stdout).trim()
  }
  return { cwd, run }
}

test('本地维护的重复模块保持一致，宿主和技能对同一批虚构凭据均脱敏', () => {
  for (const [a, b] of [
    ['guard/dialect.js', 'skills/windows-shell-check/scripts/dialect.mjs'],
    ['guard/log-preview.js', 'skills/log-triage/scripts/progress.mjs'],
    ['skills/project-navigator/scripts/privacy-core.mjs', 'skills/log-triage/scripts/privacy-core.mjs'],
  ]) {
    assert.ok(readFileSync(join(plugin, a)).equals(readFileSync(join(plugin, b))), a + ' 与 ' + b + ' 不一致')
  }
  const lines = ['Authorization: Bearer ' + marker, 'password="' + marker + '"',
    'token=', marker, 'FATAL src/task.ts:32 ENOENT']
  const safe = [...skillMask(lines)]
  assert.deepEqual([...nativeMask(lines)], safe)
  assert.ok(!safe.join('').includes(marker) && safe.at(-1) === lines.at(-1))
})

test('从任一独立入口读认证续行时，不把认证方案当成密钥本身', () => {
  const headers = ['Authorization:', 'authorization: ', 'Proxy-Authorization: ', 'X-Auth-Token: ',
    '"Authorization": ', 'token=', '令牌：']
  const schemes = ['Bearer', 'BASIC', 'Token', 'B\u200bearer', '\x1b[32mBearer\x1b[0m']
  const gaps = ['', ' ', '\t', '\u3000', '\u00a0']
  for (const filter of [nativeMask, skillMask, navMask]) {
    function verify(...parts) {
      const rows = [...parts, 'ERROR next.js:12']
      const safe = [...filter(rows)]
      assert.equal(safe.length, rows.length)
      assert.ok(!safe.join('').includes(marker))
      assert.ok(safe.at(-2).includes('【已隐藏】'))
      assert.equal(safe.at(-1), rows.at(-1))
    }
    verify('Bearer', marker)
    verify('token=', '\\', marker)
    verify(headers[0], schemes[0], '\\', marker)
    for (const auth of headers) for (const s of schemes) for (const gap of gaps) {
      verify(auth, s + gap, marker)
      verify(auth + gap + s, marker)
      verify(auth + gap + s + ' ' + marker)
      verify(auth, s + gap + '\\', marker)
      verify(auth, '', gap + s, '', marker)
      verify(auth + gap, '  ' + s + ' "' + marker, marker + '"')
    }
  }
})

test('原生与日志技能一致区分零计数、位置和同一行后续真错', () => {
  for (const search of [nativeSearch, skillSearch]) {
    for (const line of ['0 errors, 0 warnings', 'errors: 0 warnings: 0', 'ERROR: 0', 'WARNINGS=00',
      '错误数为0，警告：0', '没有错误和警告', '未发现错误', '未检测到任何错误或警告。',
      'no errors or warnings', 'failed: 0']) {
      assert.match(search([line]), /错误线索 0 行，警告 0 行/, line)
    }
    for (const line of ['ERROR: 0:57: bad name', '错误：0：57：符号未声明', 'ERROR: 0\u00a0:\u00a057: bad',
      'worker 0 ERROR: 0:57: bad name', '任务 0 错误：0：57：非法变量',
      '未发现错误原因', '未发现错误。随后发生异常',
      '0 errors, 0 warnings ERROR: 0(57) invalid', 'error: 0.5', 'error: 0x8024']) {
      const report = search([line])
      assert.match(report, /错误线索 1 行，警告 0 行/, line)
      assert.ok(report.includes('1: ' + line))
    }
  }
})

test('从文件中段截取、搜关键词、预览和诊断共用脱敏，导航扫描也不显示虚构值', t => {
  const { cwd, run } = sample(t)
  const rows = ['Authorization:', 'Bearer', 'ERROR ' + marker, 'WARN retry', 'WARN retry',
    'ERROR: 0:57: bad name', '0 errors, 0 warnings']
  const text = rows.join('\r\n')
  writeFileSync(join(cwd, 'split.log'), text)
  writeFileSync(join(cwd, 'example.txt'), text)
  const out = run(log, ['split.log'])
  assert.match(out, /错误线索 1 行，警告 2 行/)
  assert.match(out, /6: ERROR: 0:57: bad name/)
  // A literal lookup still includes the zero-count line. Only the automatic
  // diagnosis filters counters, and neither operation sees the hidden row.
  const hits = run(log, ['split.log', '--find', 'ERROR'])
  assert.match(hits, /命中 2 行/)
  assert.match(hits, /6: ERROR: 0:57: bad name\n7: 0 errors, 0 warnings/)
  assert.match(run(log, ['split.log', '--lines', '3', '4']), /3: 【已隐藏】\n4: WARN retry/)
  assert.match(run(log, ['split.log', '--preview']), /3: 【已隐藏】/)
  assert.match(run(nav, ['read', 'example.txt', '3', '4']), /3: 【已隐藏】/)
  assert.equal(readFileSync(join(cwd, 'split.log'), 'utf8'), text)
})

test('不依赖外部搜索程序也能按文件定位、用行号读取及核对未展示的尾部改动', t => {
  const { cwd, run } = sample(t)
  const file = '课堂 作业.js'
  const path = join(cwd, file)
  const lines = ['const token = "' + marker + '"', 'const pass = points > 60', '// preserve me', '// last']
  writeFileSync(path, lines.join('\r\n'))
  const find = run(nav, ['find', 'const pass', '--in', file, '--context', '0'])
  assert.ok(find.includes(file + ':2') && find.includes('points > 60'))
  assert.match(run(nav, ['check', file], { status: 1 }), /没有读取/)
  const part = run(nav, ['read', file, '--find', 'const pass', '--context', '1'])
  assert.ok(part.includes('【已隐藏】') && part.includes('2: const pass') && !part.includes('last'))
  assert.match(run(nav, ['check', file]), /核对通过/)
  writeFileSync(path, [...lines, '// external change'].join('\r\n'))
  assert.match(run(nav, ['check', file], { status: 1 }), /修改或替换/)
  const ref = run(nav, ['read', file + ':2:8', '--context', '0', '--refresh'])
  assert.ok(ref.includes('2: const pass') && !ref.includes('preserve me'))
  assert.match(run(nav, ['check', file]), /核对通过/)
})

test('关键词歧义、缺失或命中隐藏值时不建立技能读取记录', t => {
  const { cwd, run } = sample(t)
  writeFileSync(join(cwd, 'a.ts'), 'let token = "' + marker + '"\nconst x = true\nconst y = true\n')
  for (const term of ['const', 'missing', 'token']) {
    assert.match(run(nav, ['read', 'a.ts', '--find', term], { status: 1 }), /未更新编辑依据/)
    assert.match(run(nav, ['check', 'a.ts'], { status: 1 }), /没有读取/)
  }
})

test('独立日志技能保留错误、位置和可恢复省略范围，每页只提醒一次', t => {
  const { cwd, run } = sample(t)
  const lines = Array.from({ length: 300 }, (_, i) => 'INFO processing module-' + (i + 1))
  lines[99] = 'WARN token=' + marker
  lines[199] = 'FATAL src/task.ts:57 ENOENT'
  const input = lines.join('\n')
  writeFileSync(join(cwd, 'task.log'), input)
  const page = run(log, ['task.log', '--preview'])
  assert.equal(page.match(/--lines/g)?.length, 1)
  assert.ok(page.includes('【已隐藏】') && page.includes('200: FATAL src/task.ts:57 ENOENT'))
  assert.match(run(log, ['task.log', '--find', 'ENOENT']), /200: FATAL src\/task.ts:57 ENOENT/)
  assert.match(run(log, ['task.log', '--lines', '63', '65']), /64: INFO processing module-64/)
  assert.equal(readFileSync(join(cwd, 'task.log'), 'utf8'), input)
  writeFileSync(join(cwd, 'report.txt'), 'ERROR ENOENT token=' + marker + '\n')
  assert.match(run(log, ['report.txt', '--find', 'ENOENT']), /ENOENT token=【已隐藏】/)
})

test('命令检查区分指令和参数，命令文本始终只作为数据', t => {
  const { cwd, run } = sample(t)
  const input = 'echo fixture > never.txt | Select-Object -First 1'
  assert.match(run(shell, ['bash'], { input }), /发现 PowerShell 写法/)
  assert.match(run(shell, ['pwsh'], { input: 'export SAMPLE=yes' }), /发现 Bash 写法/)
  assert.match(run(shell, ['bash'], { input: 'echo Get-Service' }), /未发现/)
  assert.throws(() => readFileSync(join(cwd, 'never.txt')), { code: 'ENOENT' })
})

test('搜索按真实故障分类，不回显查询、路径或错误原文', () => {
  for (const status of [0, 1, 2]) assert.equal(searchFailure({ status }), undefined)
  for (const [code, reason] of [
    ['EPERM', /权限/], ['EACCES', /权限/], ['ENOENT', /找不到/],
    ['ETIMEDOUT', /超过 20 秒/], ['ENOBUFS', /容量/], ['EIO', /未正常完成/],
  ]) {
    const message = searchFailure({ error: { code, message: marker, path: marker } })
    assert.match(message, reason)
    assert.ok(!message.includes(marker))
  }
  assert.match(searchFailure({ status: 127 }), /未正常完成/)
  assert.match(searchFailure({ signal: 'SIGTERM' }), /未正常完成/)
})

test('受限导航在查找 rg 前指出内置工具，不把同名文件猜成已知路径', t => {
  const { cwd, run } = sample(t)
  const extra = { DSH_HYBRID_SEARCH: 'native' }
  mkdirSync(join(cwd, 'other'))
  writeFileSync(join(cwd, 'a.js'), 'const alpha = 70\n')
  writeFileSync(join(cwd, 'other/a.js'), 'const alpha = 90\n')
  for (const args of [['map'], ['files','a.js'], ['find','alpha'], ['find','alpha','--file','a.js'],
    ['find','alpha','--in','other'], ['trace','a.js','alpha']]) {
    const msg = run(nav, args, { status: 1, extra })
    assert.match(msg, /未扫描目录.*glob.*grep/)
    assert.doesNotMatch(msg, /超时|过大|未找到可用|70|90/)
  }
  assert.match(run(nav, ['find','alpha','--in','a.js'], { extra }), /alpha = 70/)
  assert.match(run(nav, ['find','alpha','--file','other\/a.js'], { extra }), /alpha = 90/)
  assert.match(run(nav, ['find','alpha','--in','.env'], { extra, status: 1 }), /凭据/)
  assert.match(run(nav, ['map'], { status: 1 }), /未找到可用的搜索程序/)
  run(nav, ['read','a.js','--find','alpha'], { extra })
  assert.match(run(nav, ['check','a.js'], { extra }), /仅核对导航记录.*内置 read/)
})
