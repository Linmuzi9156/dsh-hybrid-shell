import { compactLogPreview } from './log-preview.js'
import { search } from './native/diagnostics.mjs'

export const inject = ['agentPresets', 'tools']

function defaultLogRead(exec, result) {
  const args = exec.arguments
  const value = result.value
  return exec.name === 'read' && exec.parent === undefined && !result.isError &&
    typeof args?.file_path === 'string' && /\.log(?:\.\d+)?$/i.test(args.file_path) &&
    !Object.hasOwn(args, 'offset') && !Object.hasOwn(args, 'limit') &&
    typeof value?.path === 'string' && /\.log(?:\.\d+)?$/i.test(value.path) &&
    value.offset === 1 && Array.isArray(value.lines) && value.totalLines >= value.lines.length &&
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
function preview(text, lines) {
  if (typeof text !== 'string' || lines.length < 2) return text
  const page = text.split('\n')
  if (page.length !== lines.length + 6 || page[2] !== '<content>' ||
      page.at(-1) !== '</content>' || page.at(-3) !== '' ||
      !/^\((?:Output capped\. Showing lines|Showing lines|End of file - total) /.test(page.at(-2)) ||
      !lines.every(({ number, text }, i) => number === i + 1 && page[i + 3] === number + ': ' + text)) return text
  const report = search(lines.map(line => line.text))
  if (!/（共 \d+ 次，末次第 \d+ 行）$|^另有 \d+ 行未展示。/m.test(report)) return progressPage(text)
  const body = report.replace('可用 --find 缩小范围。', '可用 grep 缩小范围。')
  return [...page.slice(0, 3), '（本页错误与警告摘要，按行核对请用 read 的 offset 和 limit。）',
    body, ...page.slice(-3)].join('\n')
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
    const text = preview(block.text, result.value.lines)
    return text === block.text ? decision : { ...decision, content: [{ ...block, text }] }
  })
}
