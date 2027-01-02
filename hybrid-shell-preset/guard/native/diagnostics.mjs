import { stripVTControlCharacters } from 'node:util'

// Ignore only the zero-count fragment. A real failure or a warning can appear
// later on the same line. Blank it in place to keep offsets into the original.
const zeroBefore = /\b(?:(?<![.\d])0+|no|zero)\s+(?:(?:tests?|fatal|critical)\s+)?(?:errors?|warnings?|warns?|failed|failures?|failing|exceptions?)(?:\(s\)|\b)(?:\s+(?:or|and)\s+(?:errors?|warnings?|failures?))?/gi
// In compiler output, 0:57 and 0(57) identify a source and a line.
// Do not consume the severity as a zero count, even with spaces or a wide colon.
const zeroAfter = /\b(?:errors?|warnings?|warns?|failed|failures?|exceptions?)(?:\s+count)?\s*[:：=]\s*0+\b(?!\.\d|\s*[:：(（]\s*\d)/gi
const cnBefore = /(?:(?<![\d.])0+(?:\s*[个条项次])?|没有|无)\s*(?:错误|报错|警告|失败|异常)(?:[和或及、](?:错误|报错|警告|失败|异常))?/gu
const cnAfter = /(?:错误|报错|警告|失败|异常)(?:数|次数|数量)?(?:\s*[:：=为]\s*|\s+)0+(?!\w|\.\d|\s*[:：(（]\s*\d)/gu
const cnClear = /未(?:发现|检测到)(?:任何)?\s*(?:错误|报错|警告|失败|异常)(?:[和或及、](?:错误|报错|警告|失败|异常))?(?=$|[\s，。；！,;.!])/gu
const blank = value => ' '.repeat(value.length)
// A worker number can immediately precede "ERROR: 0:57". Both the
// preceding and following zero must leave this diagnostic intact.
function blankBefore(value, offset, line) {
  return /^\s*[:：]\s*\d+\s*[:：(（]\s*\d/.test(line.slice(offset + value.length)) ? value : blank(value)
}
const fatal = /\b(?:fatal|critical|panic)\b|致命/i
const cause = /\b(?:caused by|root cause|enoent|eacces|eperm|eaddrinuse|econnrefused|etimedout|enospc|eexist|[a-z]\w*(?:error|exception))\b|根本原因/i
const error = /\b(?:errors?|err|exception|fail(?:ed|ure|ures|ing)?|traceback)\b|错误|报错|异常|失败/i
const warning = /\bwarn(?:ing)?s?\b|警告/i
const location = /(?:\.[a-z0-9]{1,8}:\d+|\.[a-z0-9]{1,8}\(\d+,\d+\)|\b(?:TS|CS|MSB|LNK|C)\d{3,6}\b|(?:\b(?:error|warn(?:ing)?)\b|错误|警告)\s*[:：]\s*\d+\s*[:：(（]\s*\d+)/i
const retry = /\bretr(?:y(?:ing)?|ies)\b|重试/i
const timestamp = /^\s*\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?\s+/
const pythonFrame = /^\s*File ".*", line \d+/
const stackFrame = /^\s*at\s+\S.*:\d+(?::\d+)?\)?\s*$/

// Match stand-alone system messages after a timestamp and optional severity.
// A sentence mentioning a message or a command example is not an exit status.
const level = /^\s*(?:\[?(?:INFO|WARN(?:ING)?|ERROR|ERR)\]?(?:\s*[:：]\s*|\s+))?/i
const systemFailure = /^(?:拒绝访问|访问被拒绝|系统找不到指定的(?:路径|文件)|access (?:is )?denied|permission denied|the system cannot find the (?:path|file) specified)[。.!！]?$/i
const deniedPath = /^access to the path (?:'[^']+'|"[^"]+") is denied\.?$/i
const exitStatus = /^(?:process (?:exited|finished) with (?:exit )?code|exit\s*code|(?:进程)?已退出[，,]\s*代码|退出(?:代)?码)(?:\s*[:：=为]\s*|\s+)([+-]?\d+|0x[\da-f]+)(?:\s*[（(]0x[\da-f]+[)）])?[。.]?$/i
function windowsFailure(line) {
  const start = level.exec(line)[0].length
  const body = line.slice(start).trimEnd()
  if (systemFailure.test(body) || deniedPath.test(body)) return start
  const code = exitStatus.exec(body)?.[1]
  if (code && !/^(?:[+-]?0+|0x0+)$/i.test(code)) return start
  return -1
}

function classify(line) {
  // Midnight / on-the-minute timestamps often end in "00 ERROR".
  // Handle label-first totals before "0 warnings" can consume the middle
  // of adjacent counters such as "errors: 0 warnings: 0".
  const text = line.replace(timestamp, blank).replace(zeroAfter, blank).replace(cnAfter, blank)
    .replace(zeroBefore, blankBefore).replace(cnBefore, blankBefore).replace(cnClear, blank)
  const severe = text.search(fatal)
  const causePos = text.search(cause)
  const specific = causePos >= 0 ? causePos : windowsFailure(text)
  const problem = text.search(error)
  if (severe >= 0 || specific >= 0 || problem >= 0) {
    const pos = severe >= 0 ? severe : specific >= 0 ? specific : problem
    const rank = (severe >= 0 ? 16 : 0) + (specific >= 0 ? 8 : 0) +
      (location.test(text) ? 4 : 0) + (retry.test(text) ? 0 : 1)
    return { pos, rank }
  }
  const pos = text.search(warning)
  if (pos >= 0) return { pos, rank: 0, warn: true }
}

// An exact visible message, ignoring only its leading timestamp. Reuse
// the read classifier so a zero-error counter never becomes a fault.
export function diagnosticMatch(line) {
  const clue = classify(line)
  if (clue) return { message: line.replace(timestamp, ''), error: !clue.warn }
}

export function diagnosticKey(line) {
  return diagnosticMatch(line)?.message
}

// A verified native page is already bounded by DSH. Never apply the
// full-file skill's group or excerpt limits to rows DSH actually displayed.
export function diagnosticReport(source, keyword) {
  const needle = keyword?.toLowerCase()
  const lines = Array.from(source, line => stripVTControlCharacters(line))
  const groups = new Map()
  const rows = []
  let errors = 0, warnings = 0, matches = 0, python = -1
  let countedError = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const number = i + 1
    if (needle && !line.toLowerCase().includes(needle)) continue
    matches++
    const isPythonFrame = pythonFrame.test(line)
    if (isPythonFrame) python = i + 4
    const stack = isPythonFrame || stackFrame.test(line)
    const clue = stack ? undefined : diagnosticMatch(line)
    if (clue?.error) errors++
    else if (clue) warnings++

    // Do not detach stack frames or combine truncated prefixes. Outside
    // diagnostics, fold only an uninterrupted run of identical visible
    // rows. Keep each transition even when a previous state returns.
    const row = { number, text: line, count: 1, last: number }
    const eligible = i > python && !stack && !/\(line truncated(?: to \d+ chars)?\)$/.test(line)
    if (eligible && !clue && !needle && line !== lines[i - 1] && line.trim() && !line.includes('【已隐藏】')) {
      let end = i + 1
      while (end < lines.length && lines[end] === line) end++
      if (end - i >= 10 && !stackFrame.test(lines[end] ?? '')) {
        row.count = end - i
        row.last = end
        row.consecutive = true
        matches += row.count - 1
        i = end - 1
      }
    } else if (eligible && (clue || needle) && !stackFrame.test(lines[i + 1] ?? '')) {
      const message = clue?.message ?? line.replace(timestamp, '')
      const first = groups.get(message)
      if (first) {
        // Only a count we computed can justify guidance about rechecking.
        // Neither a warning nor a counter written in the log is sufficient.
        if (!needle && clue?.error) countedError = true
        first.last = number
        first.count++
        continue
      }
      groups.set(message, row)
    }
    rows.push(row)
  }
  const summary = needle ? '命中 ' + matches + ' 行' : '错误线索 ' + errors + ' 行，警告 ' + warnings + ' 行'
  const header = '已扫描 ' + lines.length + ' 行。' + summary + '。'
  const numbered = rows.map(({ number, text, count, last, consecutive }) => number + ': ' + text +
    (count > 1 ? (consecutive ? '（连续 ' : '（共 ') + count + ' 次，末次第 ' + last + ' 行）' : ''))
  return { header, summary, rows: numbered, errors, countedError, repeated: rows.length < matches, omitted: 0, clipped: false,
    get text() { return [header, ...numbered].join('\n') } }
}

export function search(source, keyword) {
  return diagnosticReport(source, keyword).text
}
