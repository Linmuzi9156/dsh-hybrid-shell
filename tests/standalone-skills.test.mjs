import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { cleanScratch } from '../scripts/check-scratch.mjs'
import { searchFailure } from '../hybrid-shell-preset/skills/project-navigator/scripts/catalog.mjs'
import { focusedRead } from '../hybrid-shell-preset/skills/project-navigator/scripts/source.mjs'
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
  const scripts = new Set()
  function run(skill, args, { status = 0, input, extra } = {}) {
    if (!scripts.has(skill)) {
      const dir = skill.split('/')[0] + '/scripts'
      const source = join(plugin, 'skills', dir)
      const target = join(box.path, dir)
      mkdirSync(target, { recursive: true })
      for (const item of readdirSync(source, { withFileTypes: true })) {
        assert.ok(item.isFile())
        copyFileSync(join(source, item.name), join(target, item.name))
      }
      scripts.add(skill)
    }
    const r = spawnSync(process.execPath, [join(box.path, skill), ...args], {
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

test('常见 Windows 故障与非零退出码在两种诊断中一致，成功、示例和零退出码不报错', () => {
  const problems = ['拒绝访问。', '系统找不到指定的文件。', '系统找不到指定的路径。', 'Access is denied.',
    'Permission denied', 'The system cannot find the path specified.', 'The system cannot find the file specified.',
    '12:30:00 Process exited with code 1', 'Process finished with exit code -1073741819 (0xC0000005)',
    'Exit code: 2', 'ExitCode=0xC0000005', 'exit code -1', '进程已退出，代码为 1', '退出代码：-1',
    '退出码为 0003', 'INFO Process exited with code 01', 'WARN Access is denied.',
    "Access to the path 'data/file.txt' is denied."]
  const normal = ['0 errors, 0 warnings', 'Process exited with code 0', 'Process exited with code 00',
    'Process finished with exit code 0 (0x0)', 'ExitCode=0x00000000', '退出代码：0', '退出码为 0000',
    '进程已退出，代码为 0', 'Build succeeded.', 'exit code 0.5', 'exit code 1.5', 'exit code 123abc',
    '示例：拒绝访问。', '文档提到了系统找不到指定的路径。', 'Example: Process exited with code 1',
    'The message "Access is denied." is documented.', 'PowerShell exit 1', 'access is denied in this example',
    'Exit code 1 means the command was unsuccessful.', '退出码为 1 时应当重试。']
  for (const search of [nativeSearch, skillSearch]) {
    for (const line of problems) {
      const report = search([line])
      assert.match(report, /错误线索 1 行，警告 0 行/, line)
      assert.ok(report.includes('1: ' + line))
    }
    for (const line of normal) assert.match(search([line]), /错误线索 0 行，警告 0 行/, line)
  }
})

test('日志技能给出未分类的最终结果，提示省略和截短，精确查找不混入无关内容', t => {
  const { cwd, run } = sample(t)
  const end = '已退回上一版。'
  const rows = [...Array(45).fill('WARN retry'), '正在收尾', 'Authorization:', 'Bearer', marker, end, '']
  const data = rows.join('\r\n') + '\r\n'
  writeFileSync(join(cwd, 'result.log'), data)
  const summary = run(log, ['result.log'])
  assert.match(summary, /警告 45 行/)
  assert.match(summary, /1: WARN retry（共 45 次，末次第 45 行）/)
  assert.ok(summary.includes('50: ' + end))
  const filtered = run(log, ['result.log', '--find', 'WARN'])
  assert.match(filtered, /命中 45 行/)
  assert.ok(!filtered.includes(end))
  assert.equal(run(log, ['result.log', '--lines', '49', '50']), '49: 【已隐藏】\n50: ' + end)
  assert.equal(readFileSync(join(cwd, 'result.log'), 'utf8'), data)
  const many = Array.from({ length: 80 }, (_, i) => 'ERROR retry ' + i)
  const result = skillSearch([...many, '拒绝访问。', ...Array(40).fill(''), end])
  assert.match(result, /未展示/)
  assert.match(result, /81: 拒绝访问。/)
  assert.match(result, /122: 已退回上一版。/)
  let clipped = false
  const long = skillSearch(['ERROR ' + 'x'.repeat(800), end], undefined, () => { clipped = true })
  assert.ok(clipped && long.includes('截短') && long.includes('2: ' + end))
})

test('全文摘要的省略范围可定位，末次弱警告不消失，长行边界不拆开字符', () => {
  const sample = ['第一项', '第二项', 'ERROR src/test.ts:3', '第三项', '第四项', '第五项']
  const text = skillSearch(sample)
  assert.match(text, /第 2-4 行间.*--lines/)
  assert.match(text, /1: 第一项\n3: ERROR src\/test.ts:3\n5: 第四项\n6: 第五项/)
  const warnings = Array.from({ length: 12 }, (_, i) => 'WARN item ' + i)
  const full = skillSearch(warnings)
  assert.match(full, /警告 12 行/)
  assert.match(full, /7 行未展示/)
  assert.match(full, /12: WARN item 11/)
  const long = 'ERROR ' + 'x'.repeat(393) + '🧪'
  assert.ok(skillSearch([long, '🧪' + 'y'.repeat(399)]).isWellFormed())
  const frame = 'a'.repeat(410) + ':3)'
  const stacks = skillSearch(['TypeError: bad', '    at A (' + frame, 'TypeError: bad', '    at B (' + frame])
  assert.match(stacks, /截短/)
  assert.match(stacks, /3: TypeError: bad/)
  assert.doesNotMatch(stacks, /共 2 次/)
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

test('导航优先保留指定行，左右长行、最小预算和唯一关键词都不会挤走它', t => {
  const { cwd, run } = sample(t)
  const file = 'near.tsv'
  writeFileSync(join(cwd, file), ['a'.repeat(12000), '前文', '评分目标', '后文', 'b'.repeat(12000)].join('\r\n'))
  for (const args of [[file + ':3'], [file, '3'], [file + '#L3'], [file, '--find', '评分目标']]) {
    const out = run(nav, ['read', ...args, '--budget', '800'])
    assert.match(out, /2: 前文\n3: 评分目标\n4: 后文/)
    assert.ok(out.length < 300 && !out.includes('aaaa') && !out.includes('bbbb'))
    assert.match(out, /省略|预览/)
  }
  assert.match(run(nav, ['read', file + ':6'], { status: 1 }), /超出.*5/)
  assert.match(run(nav, ['read', file + '#L2-L4']), /3: 评分目标/)
  assert.match(run(nav, ['check', file]), /核对通过/)
})

test('长行窗口保留目标和完整字符，行列编号、改动通知及续读指引都计入上限', () => {
  const file = { name: '资料/'.repeat(100) + 'row.tsv' }
  const focus = 12345678
  const rows = [{ number: focus, text: '😀'.repeat(250000) + 'TARGET' + '😀'.repeat(250000) }]
  for (const budget of [800, 6000, 24000]) {
    for (const column of [undefined, 1, 500001, 1000006]) {
      let preview = false
      const body = focusedRead(file, rows, focus, column,
        { budget, explicitBudget: true, clipped: () => { preview = true } })
      assert.ok(preview)
      if (!column) body.push('其余行请从第 ' + (focus + 1) + ' 行继续。')
      body.unshift('仅供预览，未更新读取记录。', '文件或读取记录有变化，请保留其他改动。')
      const text = body.join('\n') + '\n'
      assert.ok(text.length <= budget && text.isWellFormed())
      if (column === 500001) assert.ok(text.includes('TARGET'))
    }
  }
})

test('长行先定位再按列补读，关键词与复制的绝对路径都能在小预算内看到目标', t => {
  const { cwd, run } = sample(t)
  const file = '课堂 数据.tsv'
  const path = join(cwd, file)
  const head = '😀İ中文'.repeat(1800)
  const col = head.length + 1
  const target = 'GradeCalculation'
  const line = head + target + '😀'.repeat(1500)
  writeFileSync(path, '\ufeff第一行\r\n' + line + '\r\n尾行', 'utf16le')
  const where = file + ':2:' + col
  const hit = run(nav, ['find', target.toLowerCase(), '--in', file, '--budget', '800'])
  assert.ok(hit.includes(where) && hit.includes(target) && hit.includes('列'))
  for (const args of [[where], [path + ':2:' + col], [file, '2', '--column', String(col)], [file, '--find', target]]) {
    const text = run(nav, ['read', ...args, '--budget', '800'])
    assert.ok(text.includes(where) && text.includes(target) && text.includes('列'))
    assert.ok(!text.includes('\ufffd') && text.length < 800)
    assert.match(text, /未更新.*记录/)
  }
  assert.match(run(nav, ['check', file], { status: 1 }), /没有读取/)
  assert.match(run(nav, ['read', file + ':2:1']), /😀İ中文/)
  assert.ok(run(nav, ['read', file + ':2:' + line.length]).includes('😀😀'))
  assert.match(run(nav, ['read', file + ':2:' + (line.length + 2)], { status: 1 }), /列.*超出/)
  assert.match(run(nav, ['read', file, '2', '2', '--budget', '16000']), /GradeCalculation/)
  assert.match(run(nav, ['check', file]), /核对通过/)
})

test('提纲、截断行、部分范围和变化后的预览都不能更新核对依据，也不会被去重吞掉', t => {
  const { cwd, run } = sample(t)
  const file = 'a.txt'
  const path = join(cwd, file)
  const long = 'FIRST_VALUE' + 'x'.repeat(12000) + 'LAST_VALUE'
  writeFileSync(path, 'head\n' + long + '\ntail\n')
  for (const args of [[file], [file, '2', '2'], [file, '1', '3'], [file + ':2:12012']]) {
    const text = run(nav, ['read', ...args])
    assert.match(text, /未更新.*记录/)
    assert.equal(run(nav, ['read', ...args]), text)
    assert.match(run(nav, ['check', file], { status: 1 }), /没有读取/)
  }
  assert.match(run(nav, ['read', file, '3', '3']), /3: tail/)
  assert.match(run(nav, ['check', file]), /核对通过/)
  writeFileSync(path, 'head\n' + long + '\nedit\n')
  assert.match(run(nav, ['read', file + ':2:12012']), /有变化[\s\S]*LAST_VALUE/)
  assert.match(run(nav, ['check', file], { status: 1 }), /修改或替换/)
  assert.match(run(nav, ['read', file, '3', '3']), /3: edit/)
  assert.match(run(nav, ['check', file]), /核对通过/)
})

test('列号来自脱敏后的完整行，不能按原文位置绕过跨行过滤、凭据排除或歧义检查', t => {
  const { cwd, run } = sample(t)
  const file = 'sample.tsv'
  const prefix = 'token="' + marker + '" ' + 'a'.repeat(5000)
  const text = ['Authorization:', 'Bearer', marker, prefix + 'TARGET_CODE', 'b'.repeat(5000) + 'DUP DUP'].join('\n')
  writeFileSync(join(cwd, file), text)
  const col = 'token="【已隐藏】" '.length + 5001
  const where = file + ':4:' + col
  assert.ok(run(nav, ['find', 'TARGET_CODE', '--in', file]).includes(where))
  assert.match(run(nav, ['read', where, '--budget', '800']), /TARGET_CODE/)
  assert.match(run(nav, ['read', file + ':3:2', '--context', '0']), /【已隐藏】/)
  assert.match(run(nav, ['read', file, '--find', 'TARGET_CODE'], { status: 1 }), /脱敏/)
  assert.match(run(nav, ['read', file, '--find', 'DUP'], { status: 1 }), /多处.*5:5001、5:5005/)
  assert.match(run(nav, ['find', 'DUP', '--in', file]), /第 5005 列/)
  for (const args of [[file, '--column', '2'], [file + ':2:2', '--column', '2'], [file, '1', '2', '--column', '1'],
    [file, '2', '--column', '0'], ['.env:1:1'], ['../escape:1:1']]) run(nav, ['read', ...args], { status: 1 })
  assert.match(run(nav, ['check', file], { status: 1 }), /没有读取/)
  assert.equal(readFileSync(join(cwd, file), 'utf8'), text)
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

test('PowerShell 静态检查只提醒 rg 的路径展开，区分搜索词、选项、引号和已经正确的写法', t => {
  const { cwd, run } = sample(t)
  const inspect = input => run(shell, ['pwsh'], { input })
  for (const input of ['rg -n -F neat scripts/{a,b}.mjs', 'rg --files src/{core,ui}/index.ts',
    'rg -n -- neat .\x5cscripts\x5c{a,b}.mjs | Select-Object -First 1']) {
    assert.match(inspect(input), /大括号.*分别.*未执行/)
  }
  for (const path of ['scripts/check*.mjs', "'scripts/check*.mjs'", '"代码 路径/测?.js"', '*.json']) {
    assert.match(inspect('rg -nF -- ' + marker + ' ' + path), /通配符.*-g.*未执行/)
    assert.match(inspect('rg.exe -e word ' + path), /通配符.*-g/)
  }
  assert.match(inspect("rg -g'*.ts' --files src/*.ts; echo bad > never.txt"), /通配符.*-g/)
  assert.throws(() => readFileSync(join(cwd, 'never.txt')), { code: 'ENOENT' })
  for (const input of ["rg -n -F -g 'check*.mjs' -- '1.12' scripts", 'rg --files -g *.ts src',
    "rg --glob='*.ts' 'scripts/*.mjs' src", "rg -n 'a{1,3}' scripts/a.mjs scripts/b.mjs",
    "rg -e 'scripts/*.mjs' --iglob '*.mjs' .", 'rg -F -- scripts/*.mjs', "rg -g '{a,b}.mjs' neat scripts",
    'git ls-files "*.mjs"', 'Get-ChildItem scripts/*.mjs', 'node --test tests/*.mjs',
    "Write-Output 'rg neat scripts/*.mjs'", 'rg x . # rg x scripts/*.mjs', 'rg --no-config -n -F neat scripts']) {
    assert.match(inspect(input), /未发现/, input)
  }
  assert.match(run(shell, ['bash'], { input: 'rg x scripts/{a,b}.mjs' }), /未发现/)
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
