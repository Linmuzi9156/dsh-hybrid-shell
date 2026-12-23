import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { compactLogPreview } from './progress.mjs'
import { contextView, history, protectedLines, sessionID } from './privacy.mjs'
import { changes, search } from './diagnostics.mjs'

const help = '用法  node log.mjs 文件 [--find 关键词 | --lines 起始行 结束行 | --preview] [--refresh]'
const windowSize = 64 * 1024

// Read incrementally, preserving empty lines and a final line without a newline.
// Windows logs may start with a UTF-16 BOM. Reject undecodable and binary input.
function* lines(fd) {
  const buffer = Buffer.allocUnsafe(windowSize)
  let decoder, rest = '', endedInCR = false
  while (true) {
    const n = readSync(fd, buffer, 0, buffer.length)
    if (!decoder) {
      const bom = n >= 2 ? buffer.readUInt16BE(0) : 0
      decoder = new TextDecoder(bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8',
        { fatal: true })
    }
    let chunk = decoder.decode(buffer.subarray(0, n), { stream: n !== 0 })
    if (chunk.includes('\0')) throw new Error('检测到二进制或无编码标记的文本，请先确认文件编码。')
    if (endedInCR && chunk.startsWith('\n')) chunk = chunk.slice(1)
    endedInCR = chunk.endsWith('\r')
    const text = rest + chunk
    let start = 0
    for (let i = rest.length; i < text.length; i++) {
      if (text[i] === '\n' || text[i] === '\r') {
        yield text.slice(start, i)
        if (text[i] === '\r' && text[i + 1] === '\n') i++
        start = i + 1
      }
    }
    rest = text.slice(start)
    if (rest.length > 1024 * 1024) throw new Error('单行过长，请按字节分段检查。')
    if (n === 0) break
  }
  if (rest) yield rest
}

function range(source, first, last) {
  const output = []
  let i = 0, size = 0
  for (const line of source) {
    if (++i < first) continue
    const row = i + ': ' + line
    size += row.length + 1
    if (size > windowSize) throw new Error('所选原文超过 65,536 字符，请缩小行号范围。')
    output.push(row)
    if (i === last) break
  }
  if (i < first) throw new Error('起始行超出文件，文件共 ' + i + ' 行。')
  if (i < last) output.push('（文件在第 ' + i + ' 行结束。）')
  return output.join('\n')
}

// Adapt this page to the existing phase-7 formatter. Only numbered lines can
// come from the file. A synthetic path keeps the user's path out of the payload.
function preview(source, clipped) {
  const rows = []
  let size = 0, more = false
  for (const line of source) {
    const row = (rows.length + 1) + ': ' + line
    size += row.length + 1
    if (size > 2 * windowSize || rows.length === 2000) {
      more = true
      break
    }
    rows.push(row)
  }
  if (!rows.length) {
    if (more) throw new Error('首行超出预览长度，请用 --find 检索。')
    return '空文件。'
  }
  const footer = more ? '(Output capped. Showing lines 1-' + rows.length +
    '. Use offset=' + (rows.length + 1) + ' to continue.)' : '(End of file - total ' + rows.length + ' lines)'
  const page = ['<path>preview.log</path>', '<type>file</type>', '<content>', ...rows, '', footer, '</content>']
  const visible = compactLogPreview(page.join('\n')).split('\n').slice(3, -3)
  const body = []
  let shown = 0, folded = false
  size = 0
  for (const row of visible) {
    const gap = row.match(/^\(Preview omitted progress lines (\d+)-(\d+)\./)
    const line = gap ? '（合并进度 ' + gap[1] + '–' + gap[2] + '）' : row
    size += line.length + 1
    if (size > 8192) break
    body.push(line)
    if (gap) folded = true
    shown = Number(gap?.[2] ?? row.split(':', 1)[0])
  }
  if (!shown) throw new Error('首行超出预览长度，请用 --find 检索。')
  if (folded) body.push('补读用 --lines 起始行 结束行。')
  if (more || shown < rows.length) {
    clipped()
    body.push('（只预览到第 ' + shown + ' 行。请从第 ' + (shown + 1) + ' 行续读或搜索全文。）')
  }
  return body.join('\n')
}

function run([file, ...options]) {
  if (file === '--help') return help
  const refresh = options.at(-1) === '--refresh' && !(options[0] === '--find' && options.length === 2)
  if (refresh) options.pop()
  const [mode, ...args] = options
  const [first, last] = args.map(Number)
  if (!file || !(
    (mode === undefined || mode === '--preview') && args.length === 0 ||
    mode === '--find' && args.length === 1 && args[0].trim() ||
    mode === '--lines' && args.length === 2 &&
      args.every(s => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s))) && first <= last
  )) throw new Error(help)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) throw new Error('请指定普通文本文件。')
    // All modes, including explicit ranges, apply the same masking before
    // searching, shortening long matches or formatting the preview.
    const source = protectedLines(lines(fd))
    let complete = true, groups
    const clipped = () => { complete = false }
    const result = mode === '--preview' ? preview(source, clipped)
      : mode === '--lines' ? range(source, first, last) : search(source, args[0], clipped, list => { groups = list })
    const after = fstatSync(fd)
    // Refresh the result locally on each lookup. Suppress only the display
    // of identical responses, never skip scanning a potentially growing log.
    if (complete && result.length >= 160 && before.size === after.size &&
        before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs) {
      try {
        const store = history(sessionID())
        const request = ['log', file, ...options]
        const version = [after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs, result]
        const shorten = !mode ? known => changes(result, groups, [file, after.dev, after.ino], known) : undefined
        return contextView(store, request, version, result, refresh, shorten)
      } catch { /* keep the display when metadata cannot be saved */ }
    }
    return result
  } finally {
    closeSync(fd)
  }
}

try {
  console.log(run(process.argv.slice(2)))
} catch (e) {
  // Native filesystem messages may contain the full path and user input.
  if (e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
    console.error('无法解码日志。请使用 UTF-8 或带 BOM 的 UTF-16 文本。')
  } else if (e.code) {
    console.error('读取日志失败（' + e.code + '）。请检查文件和访问权限。')
  } else {
    console.error(e.message)
  }
  process.exitCode = 1
}
