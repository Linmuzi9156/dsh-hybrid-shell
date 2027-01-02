import { compactLogPreview, logWindow, progressEnd } from './log-preview.js'
import { diagnosticMatch, diagnosticReport } from './native/diagnostics.mjs'

export const inject = ['agentPresets', 'tools']

const logPath = path => typeof path === 'string' && !/[\0\r\n\u2028\u2029]/.test(path) &&
  /\.log(?:\.\d+)?$/i.test(path)
const explicitLog = path => logPath(path) && !/[!*?{}\[\]]/.test(path)
// A conditional choice for the model, never an assertion about the user's
// goal. Loading the skill returns instructions, not another measurement.
const answerHint = '证据足够就回答，跳过技能，点名除外。'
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
    const clue = diagnosticMatch(line)
    if (!clue) return
    const group = groups.get(clue.message) ?? { first: i, count: 0, error: clue.error }
    group.count++
    group.last = lineNumber
    groups.set(clue.message, group)
    return group
  })
  const numbered = rows.map(s => s.slice('Line '.length))
  const shown = []
  let progress = false, countedError = false
  for (let i = 0; i < rows.length; i++) {
    const group = keys[i]
    if (group?.count >= 3) {
      if (group.error) countedError = true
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
  return { shown, progress, countedError, diagnosticsOnly: keys.every(Boolean) }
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
    return [...content, { type: 'text', text: '若仍缺线索，用默认 read，只传 file_path，避免反复换正则。' }]
  }
  if (matches.length < 3 || !logPath(matches[0]?.path)) return content
  const page = searchPage(matches, text)
  if (!page) return content
  const { shown, progress, countedError, diagnosticsOnly } = foldedHits(page.rows, matches)
  if (shown.length === page.rows.length && !page.footer) return content
  // All visible matches, not all lines of the source. A partial result must
  // never look like a whole-file count, even if its first group is large.
  const body = page.header + shown.join('\n')
  let hint = '\n按本页可见内容合并，合并项行号为首次。'
  if (page.footer) hint = '\n仅统计本页。若需查缺项，默认 read 只传 file_path。'
  else if (progress) hint = '\n若仍缺故障线索，默认 read 只传 file_path。'
  else if (diagnosticsOnly && countedError) {
    hint = '\n仅本次匹配，行号为首次。'
    if (isShorter(text, body + hint + answerHint)) hint += answerHint
    else if (!isShorter(text, body + hint)) return content
  }
  return [{ ...content[0], text: body + hint + page.footer }]
}

function firstLogRead(exec, result) {
  const args = exec.arguments
  const value = result.value
  return exec.name === 'read' && exec.parent === undefined && !result.isError &&
    exec.host === undefined && exec.environment === undefined && args?.host === undefined && args?.environment === undefined &&
    logPath(args?.file_path) && !Object.hasOwn(args, 'offset') && logPath(value?.path) &&
    value.offset === 1 && Array.isArray(value.lines) && Number.isSafeInteger(value.totalLines) &&
    value.totalLines >= value.lines.length &&
    Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === 'text'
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

// Check the displayed window against the already-filtered rows. A hint must
// not depend on hidden rows, a clipped source value or an unknown format.
function verifiedPage(text, { path, lines, totalLines }) {
  if (typeof text !== 'string' || lines.length < 2) return
  const page = text.split('\n')
  const window = logWindow(page, totalLines)
  if (!window || page[0] !== '<path>' + path + '</path>' || window.lines.length !== lines.length ||
      !lines.every((row, i) => row?.number === i + 1 && typeof row.text === 'string' &&
        window.lines[i] === row.number + ': ' + row.text)) return
  return { page, window }
}

// A run can cross neither a gap in source line numbers nor a change of
// message format. Keep its boundaries alongside the diagnostic groups.
function diagnosticRows(rows) {
  const shown = []
  for (let i = 0; i < rows.length;) {
    const end = progressEnd(rows, i)
    if (end - i >= 10) {
      const first = rows[i].split(':', 1)[0]
      const last = rows[end - 1].split(':', 1)[0]
      // Keep both clock readings across stalls and date changes. A plain
      // counter already has a verified step of one and a fixed denominator.
      if (!/^\d+: \[?INFO\b/i.test(rows[i])) shown.push(rows[i])
      shown.push('（连续进度 ' + first + '-' + last + '）', rows[end - 1])
    } else shown.push(...rows.slice(i, end))
    i = end
  }
  return shown
}

function isShorter(original, candidate) {
  return candidate.length < original.length && Buffer.byteLength(candidate) < Buffer.byteLength(original)
}

function preview(text, lines, { page, window }) {
  const report = diagnosticReport(lines.map(line => line.text))
  if (!report.repeated) {
    const progress = progressPage(text)
    return isShorter(text, progress) ? progress : text
  }
  const partial = !window.end || lines.some(row => /\(line truncated(?: to \d+ chars)?\)$/.test(row.text))
  const complete = '已到文件末尾。按可见内容合并，行号为首次。'
  const body = diagnosticRows(report.rows)
  let scope = complete
  if (partial) scope = '仅统计本页可见内容，合并项行号为首次。缺项按需补读。'
  else if (lines.some(row => row.text.trim() === '【已隐藏】')) {
    scope = '已读至文件末尾，部分内容未展示。按可见内容合并，行号为首次。'
  } else if (!report.errors) {
    scope += '零线索不代表成功。'
  } else if (report.countedError) {
    // The verified native footer already states the total. Keep the error
    // counts and put the hint after the evidence, outside numbered rows.
    const guided = [...page.slice(0, 3), report.summary + '。', ...body,
      '（' + complete + answerHint + '）', ...page.slice(-3)].join('\n')
    if (isShorter(text, guided)) return guided
  }
  const summary = [...page.slice(0, 3), '（' + scope + '）', report.header, ...body, ...page.slice(-3)].join('\n')
  // Include the envelope, counters and hints in both comparisons. A short
  // exact display is often cheaper than explaining two tiny warnings.
  return isShorter(text, summary) ? summary : text
}

// Privacy filtering runs at dispatch. Summarize only the already filtered
// presentation. DSH can reuse it in later requests without changing history.
export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'content') ||
        Object.hasOwn(decision, 'value') || exec.signal?.aborted ||
        !exec.agent?.ctx || !firstLogRead(exec, result)) return decision

    try {
      if (ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'hybrid') return decision
    } catch {
      return decision
    }
    const block = result.content[0]
    const verified = verifiedPage(block.text, result.value)
    if (!verified) return decision
    if (Object.hasOwn(exec.arguments, 'limit')) {
      // A bounded first sample can contain only progress. Keep every
      // requested row and the native continuation verbatim. Never widen it.
      const { limit } = exec.arguments
      const { page, window } = verified
      if (limit !== window.lines.length || limit < 10 || !page.at(-2).startsWith('(Showing lines ') ||
          progressEnd(window.lines, 0) !== limit) return decision
      return { ...decision, content: [block, { type: 'text',
        text: '本段仅有进度。排障用默认 read 只传 file_path。' }] }
    }
    const text = preview(block.text, result.value.lines, verified)
    return text === block.text ? decision : { ...decision, content: [{ ...block, text }] }
  })
}
