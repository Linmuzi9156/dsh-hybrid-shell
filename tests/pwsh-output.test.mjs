import { test } from 'node:test'
import assert from 'node:assert/strict'
import { alignedReader, routeBytes } from '../hybrid-shell-preset/guard/pwsh-output.js'

const gb = Buffer.from('d6d0cec4', 'hex')
const big5 = Buffer.from('a4a4a4e5', 'hex')
const utf = s => Buffer.from(s)
const header = utf('DSH-CP:936\r\n')

test('截断只舍弃边界上的半个汉字，保留实际替换字符、字节偏移和完整文件路径', () => {
  for (const missing of [0, 1, 2, 3]) {
    const bytes = utf('🚀\uFFFD中文').subarray(missing)
    const meta = { lossy: true, nextOffset: 999, spillPath: 'sample' }
    const reader = alignedReader({ snapshot: () => ({ bytes }), readFrom: () => ({ ...meta, text: bytes.toString() }) })
    assert.deepEqual(reader.readFrom(0), { ...meta, text: missing ? '\uFFFD中文' : '🚀\uFFFD中文' })
  }
})

function reader(pure = false) {
  const out = [], err = []
  const streams = routeBytes(x => out.push(x), x => err.push(x), pure)
  return {
    ...streams,
    collect() {
      streams.end()
      return [Buffer.concat(out), Buffer.concat(err)]
    },
  }
}

test('控制台输出和 UTF-8 子进程交替，不同切块位置均无乱码和额外标记', () => {
  const data = Buffer.concat([header, utf('中文脚本 🚀\n'), gb, utf(' 42\r\n'), utf('é UTF-8\n'), gb])
  const expected = [utf('中文脚本 🚀\n中文 42\r\né UTF-8\n中文'), utf('中文!')]
  for (let split = 0; split <= data.length; split++) {
    const r = reader()
    r.stderr(gb.subarray(0, 1))
    r.stdout(data.subarray(0, split))
    r.stderr(gb.subarray(1))
    r.stdout(data.subarray(split))
    r.stderr(utf('!'))
    assert.deepEqual(r.collect(), expected, 'split ' + split)
  }
  const r = reader()
  for (const byte of data) r.stdout(Buffer.of(byte))
  assert.deepEqual(r.collect()[0], expected[0])
})

test('已知 PowerShell 文本命令按其代码页还原可被误认成 UTF-8 的单字', () => {
  const r = reader(true)
  r.stdout(header)
  r.stdout(Buffer.of(0xd2))
  r.stdout(Buffer.of(0xbb))
  r.stderr(Buffer.from('d2bb', 'hex'))
  assert.deepEqual(r.collect(), [utf('一'), utf('一')])
})

test('大块中文、原文中的标记、换行、空流均完整，且只去掉开头的一次标记', () => {
  const r = reader()
  const raw = Buffer.concat(Array(18000).fill(gb))
  r.stdout(Buffer.concat([header, header, raw.subarray(0, 65535)]))
  r.stdout(raw.subarray(65535))
  assert.deepEqual(r.collect(), [utf('DSH-CP:936\r\n' + '中文'.repeat(18000)), utf('')])
  const blank = reader()
  blank.stdout(header)
  assert.deepEqual(blank.collect(), [utf(''), utf('')])
})

test('未取得代码页、不同代码页或异常输出时保留宿主和沙箱本来的字节', () => {
  for (const text of ['', 'DSH-', 'DSH-CP:abc\n', 'DSH-CP:9367invalid\n', 'not a header\n', '  DSH-CP:936\n']) {
    const r = reader()
    r.stderr(utf('windows-acl-run: failed\n'))
    r.stdout(utf(text))
    assert.deepEqual(r.collect(), [utf(text), utf('windows-acl-run: failed\n')])
  }
  for (const cp of [65001, 437, 1252]) {
    const r = reader(true)
    r.stdout(utf('DSH-CP:' + cp + '\n'))
    r.stdout(gb)
    r.stderr(gb)
    assert.deepEqual(r.collect(), [gb, gb])
  }
  const r = reader()
  r.stderr(utf('E'.repeat(20000)))
  assert.deepEqual(r.collect(), [utf(''), utf('E'.repeat(20000))])
})

test('并发输出各用自己的代码页，GBK、Big5 与 GB18030 不交叉', () => {
  const r = reader(true), s = reader(true), t = reader(true)
  r.stdout(utf('DSH-CP:950\n'))
  s.stdout(header)
  t.stdout(utf('DSH-CP:54936\r\n'))
  r.stderr(big5)
  s.stdout(gb)
  t.stdout(Buffer.from('90308130', 'hex'))
  assert.deepEqual(s.collect(), [utf('中文'), utf('')])
  assert.deepEqual(r.collect(), [utf(''), utf('中文')])
  assert.deepEqual(t.collect(), [utf('\u{10000}'), utf('')])
})
