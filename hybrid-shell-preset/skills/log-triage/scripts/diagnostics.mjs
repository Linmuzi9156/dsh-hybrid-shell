import { createHash } from 'node:crypto'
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

function classify(line) {
  // Midnight / on-the-minute timestamps often end in "00 ERROR".
  // Handle label-first totals before "0 warnings" can consume the middle
  // of adjacent counters such as "errors: 0 warnings: 0".
  const text = line.replace(timestamp, blank).replace(zeroAfter, blank).replace(cnAfter, blank)
    .replace(zeroBefore, blankBefore).replace(cnBefore, blankBefore).replace(cnClear, blank)
  const severe = text.search(fatal)
  const specific = text.search(cause)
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

const excerptLimit = 400
function excerpt(line, pos) {
  const start = Math.max(0, Math.min(pos - 140, line.length - excerptLimit))
  const end = Math.min(line.length, start + excerptLimit)
  return (start ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '')
}

// Keep bounded state independent of file size. Only a strictly stronger clue
// can evict a group. Thus an evicted group cannot re-enter with a partial count.
class Groups {
  rows = new Map()
  count = 0
  constructor(limit) { this.limit = limit }

  put({ number, line, pos, rank, frame }) {
    this.count++
    if (frame) rank += 2
    const message = line.replace(timestamp, '') + '\0' + (frame?.text ?? '')
    const key = message.length > 512 ? createHash('sha256').update(message).digest('hex') : message
    const previous = this.rows.get(key)
    if (previous) {
      previous.last = number
      previous.count++
      return
    }
    if (this.rows.size === this.limit) {
      let victim
      for (const pair of this.rows) {
        if (!victim || pair[1].rank <= victim[1].rank) victim = pair
      }
      if (rank <= victim[1].rank) return
      this.rows.delete(victim[0])
    }
    const row = { number, text: excerpt(line, pos), rank, frame, count: 1, last: number }
    this.rows.set(key, row)
  }
}

export function search(source, keyword, clipped = () => {}, capture) {
  const matches = new Groups(10)
  const warnings = new Groups(4)
  const needle = keyword?.toLowerCase()
  let total = 0, frame, pending, clippedMatch = false
  function record(row) {
    const group = row.warn ? warnings : matches
    group.put(row)
  }
  for (const original of source) {
    total++
    const line = stripVTControlCharacters(original)
    if (needle) {
      const pos = line.toLowerCase().indexOf(needle)
      if (pos >= 0) {
        if (line.length > excerptLimit) clippedMatch = true
        matches.put({ number: total, line, pos, rank: classify(line)?.rank ?? 0 })
      }
      continue
    }
    // Wait for one following stack line before grouping. Two identical error
    // messages in different files must stay separate.
    if (pending) {
      if (!pending.frame && stackFrame.test(line)) {
        pending.frame = { number: total, text: excerpt(line, line.length) }
      }
      record(pending)
      pending = undefined
    }
    if (pythonFrame.test(line)) {
      frame = { number: total, text: excerpt(line, line.length) }
      continue
    }
    if (frame && total - frame.number > 4) frame = undefined
    const clue = classify(line)
    if (!clue) continue
    pending = { ...clue, number: total, line, frame }
    frame = undefined
  }
  if (pending) record(pending)

  const groups = [...matches.rows.values(), ...warnings.rows.values()]
  if (capture) capture(groups)
  const summary = needle ? '命中 ' + matches.count + ' 行'
    : '错误线索 ' + matches.count + ' 行，警告 ' + warnings.count + ' 行'
  const single = needle && matches.count === 1 && !clippedMatch
  const result = [single ? summary : '已扫描 ' + total + ' 行。' + summary + '。']
  if (clippedMatch) {
    clipped()
    result[0] += '过长的匹配行已截短。'
  }
  const omitted = matches.count + warnings.count - groups.reduce((n, row) => n + row.count, 0)
  if (omitted) {
    clipped()
    result.push('另有 ' + omitted + ' 行未展示。可用 --find 缩小范围。')
  }
  if (!groups.length && total) result.push('可换关键词或用 --preview 检查其他线索。')
  const rows = new Map()
  for (const { number, text, count, last, frame } of groups) {
    if (frame && !rows.has(frame.number)) rows.set(frame.number, frame.text)
    const repeat = count > 1 ? '（共 ' + count + ' 次，末次第 ' + last + ' 行）' : ''
    rows.set(number, text + repeat)
  }
  for (const [i, line] of [...rows].sort(([a], [b]) => a - b)) result.push(i + ': ' + line)
  return result.join('\n')
}

// Retain the strongest cause, the latest group, all source frames and
// updated counts. A reused summary refers to numbered, previously shown
// evidence only. Literal searches and explicit ranges keep their contract.
export function changes(result, groups, identity, known) {
  if (groups.length < 3) return
  const first = Math.min(...groups.map(group => group.number))
  const last = Math.max(...groups.map(group => group.last))
  const strongest = Math.max(...groups.map(group => group.rank))
  const primary = groups.find(group => group.rank === strongest)
  const omitted = []
  for (const group of groups) {
    if (group.number === first || group.last === last || group === primary ||
        group.rank >= 4 || group.frame || group.text.startsWith('…') || group.text.endsWith('…')) continue
    if (known(['diagnostic', identity, group.number], group)) omitted.push(group.number)
  }
  if (!omitted.length) return
  omitted.sort((a, b) => a - b)
  const visible = result.split('\n').filter(row => !omitted.includes(Number(row.split(':', 1)[0])))
  visible.push('最近已显示且未变的组（首行 ' + omitted.join('、') + '）已省略。加 --refresh 查看全部。')
  return visible.join('\n')
}
