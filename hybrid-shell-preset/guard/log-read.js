import { compactLogPreview, logWindow, progressEnd } from './log-preview.js'
import { diagnosticKey, search } from './native/diagnostics.mjs'

export const inject = ['agentPresets', 'tools']

const logPath = path => typeof path === 'string' && !/[\0\r\n\u2028\u2029]/.test(path) &&
  /\.log(?:\.\d+)?$/i.test(path)
const explicitLog = path => logPath(path) && !/[!*?{}\[\]]/.test(path)
const recovery = /^\n\n\((?:Full grep result stored at: [^\r\n]+|The complete result could not be saved; narrow pattern, path, or include to see more\.)\)$/

// Only use text DSH actually chose to display. Match each visible row
// against the masked value, never fill in clipped lines from that value.
function searchPage(matches, text) {
  const header = /^Found ([1-9]\d*)(?: of ([1-9]\d*))? matches\n\n([^\r\n]+)\n/.exec(text)
  if (!header) return
  const [, kept, total, path] = header
  const count = Number(kept)
  if (!logPath(path) || count > 250 || Number(total ?? kept) !== matches.length ||
      (total && count >= matches.length) || !matches.every(row => row?.path === path)) return
  const lines = text.slice(header[0].length).split('\n')
  if (lines.length < count) return
  const footer = lines.length === count ? '' : '\n' + lines.slice(count).join('\n')
  if (total ? !recovery.test(footer) : footer !== '') return
  const rows = lines.slice(0, count)
  let previous = 0
  for (const [i, shown] of rows.entries()) {
    const { lineNumber, line } = matches[i]
    if (!Number.isSafeInteger(lineNumber) || lineNumber <= previous ||
        typeof line !== 'string' || /[\0\r\n\u2028\u2029]|\(line truncated(?: to \d+ chars)?\)$/.test(line) ||
        shown !== 'Line ' + lineNumber + ': ' + line) return
    previous = lineNumber
  }
  return { header: header[0], rows, footer }
}

function foldedHits(rows, matches) {
  const groups = new Map()
  // Keep visible stack traces attached to their original error. Identical
  // titles alone cannot distinguish crashes originating in different files.
  const stack = rows.some(row => /^Line \d+: \s*(?:at\s+.*:\d+|File ".*", line \d+)/.test(row))
  const keys = rows.map((_, i) => {
    if (stack) return
    const { line, lineNumber } = matches[i]
    const key = diagnosticKey(line)
    if (!key) return
    const group = groups.get(key) ?? { first: i, count: 0 }
    group.count++
    group.last = lineNumber
    groups.set(key, group)
    return group
  })
  const numbered = rows.map(s => s.slice('Line '.length))
  const shown = []
  let progress = false
  for (let i = 0; i < rows.length; i++) {
    const group = keys[i]
    if (group?.count >= 3) {
      if (group.first === i) shown.push(rows[i] + '（本页共 ' + group.count + ' 次，末次第 ' + group.last + ' 行）')
      continue
    }
    const end = progressEnd(numbered, i)
    if (end - i >= 10) {
      progress = true
      shown.push(rows[i], rows[i + 1], '（省略连续进度行 ' + matches[i + 2].lineNumber +
        '-' + matches[end - 3].lineNumber + '）', rows[end - 2], rows[end - 1])
    } else shown.push(...rows.slice(i, end))
    i = end - 1
  }
  return { shown, progress }
}

// Called by the local Hybrid tool adapter at finalization, after native
// spill handling. No extra read, no cross-call cache and no change to meta.
export function logSearchContent(exec, result, content) {
  const args = exec?.arguments
  const matches = result.value?.matches
  if (!args || exec.parent !== undefined || exec.host !== undefined || exec.environment !== undefined ||
      args.host !== undefined || args.environment !== undefined || result.isError || exec.signal?.aborted ||
      !Array.isArray(matches) || result.value.incomplete !== undefined ||
      !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
      typeof content[0].text !== 'string') return content
  const { text } = content[0]
  if (!matches.length) {
    if (text !== 'No matches found' || !(explicitLog(args.path) || explicitLog(args.include))) return content
    return [...content, { type: 'text', text: '若仍需排查，用默认 read 查看日志预览，避免反复换正则。' }]
  }
  if (matches.length < 3 || !logPath(matches[0]?.path)) return content
  const page = searchPage(matches, text)
  if (!page) return content
  const { shown, progress } = foldedHits(page.rows, matches)
  if (shown.length === page.rows.length && !page.footer) return content
  const hint = progress || page.footer
    ? '\n若仍需排查，用默认 read 查看日志预览，避免重复搜索。'
    : '\n按本页可见内容合并，核对用 read 指定行。'
  return [{ ...content[0], text: page.header + shown.join('\n') + hint + page.footer }]
}

function defaultLogRead(exec, result) {
  const args = exec.arguments
  const value = result.value
  return exec.name === 'read' && exec.parent === undefined && !result.isError &&
    exec.host === undefined && exec.environment === undefined && args?.host === undefined && args?.environment === undefined &&
    typeof args?.file_path === 'string' && /\.log(?:\.\d+)?$/i.test(args.file_path) &&
    !Object.hasOwn(args, 'offset') && !Object.hasOwn(args, 'limit') &&
    typeof value?.path === 'string' && /\.log(?:\.\d+)?$/i.test(value.path) &&
    value.offset === 1 && Array.isArray(value.lines) && Number.isSafeInteger(value.totalLines) &&
    value.totalLines >= value.lines.length &&
    result.content?.length === 1 && result.content[0]?.type === 'text'
}

// Keep the progress formatter intact. Native file lines are numbered.
// Only unnumbered omission markers introduced by that formatter qualify.
function progressPage(text) {
  const short = compactLogPreview(text)
  if (short === text) return text
  let first = true
  return short.replace(/\n\(Preview omitted progress lines (\d+-\d+)\. Use read with offset and limit for the original lines\.\)(?=\n)/g,
    (_, range) => {
      const hint = first ? ' Use read with offset and limit only if these progress lines matter.' : ''
      first = false
      return `\n(Preview omitted progress lines ${range}.${hint})`
    })
}

// Only summarize repeated or overflowing diagnostic groups. The shared
// formatter reports positions relative to the start of this native window.
// Keep DSH's own envelope and continuation marker for later range reads.
function preview(text, { path, lines, totalLines }) {
  if (typeof text !== 'string' || lines.length < 2) return text
  const page = text.split('\n')
  const window = logWindow(page, totalLines)
  if (!window || page[0] !== '<path>' + path + '</path>' || window.lines.length !== lines.length ||
      !lines.every((row, i) => row?.number === i + 1 && typeof row.text === 'string' &&
        window.lines[i] === row.number + ': ' + row.text)) return text
  const report = search(lines.map(line => line.text))
  if (!/（共 \d+ 次，末次第 \d+ 行）$|^另有 \d+ 行未展示。/m.test(report)) return progressPage(text)
  const body = report.replace('可用 --find 缩小范围。', '可用 grep 缩小范围。')
  const end = window.end && !lines.some(row => /\(line truncated(?: to \d+ chars)?\)$/.test(row.text))
  const scope = end ? '已读至文件末尾，按可见内容统计' : '仅统计本页可见内容'
  return [...page.slice(0, 3), '（' + scope + '。补读用 offset 和 limit。）', body, ...page.slice(-3)].join('\n')
}

// Privacy filtering runs at dispatch. Summarize only the already filtered
// presentation. DSH can reuse it in later requests without changing history.
export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'content') ||
        Object.hasOwn(decision, 'value') || exec.signal?.aborted ||
        !exec.agent?.ctx || !defaultLogRead(exec, result)) return decision

    try {
      if (ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'hybrid') return decision
    } catch {
      return decision
    }
    const block = result.content[0]
    const text = preview(block.text, result.value)
    return text === block.text ? decision : { ...decision, content: [{ ...block, text }] }
  })
}
