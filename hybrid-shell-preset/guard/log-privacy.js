import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'
// The host filter uses the local, reviewed pure masker, with no session state.
import { protectedLines } from './native/privacy.mjs'

export const inject = ['agentPresets', 'tools', 'fs', 'workingDirectory']
const hidden = '【已隐藏】'
// Keep ordinary course notes and source files unchanged. A JSON Lines file
// can be a dataset, so retain all requested rows (no extra log summary).
const isLog = path => typeof path === 'string' &&
  /\.(?:log(?:\.\d+)?(?:\.txt)?|(?:jsonl|ndjson)(?:\.\d+)?)$/i.test(path)
const cut = /\.\.\. \(line truncated to \d+ chars\)$/

// Keep one instance of the shared state machine across async stream chunks.
// It yields one protected line per input. Abort if that contract ever changes.
function lineFilter() {
  let current
  function* input() {
    while (current !== undefined) {
      const line = current
      current = undefined
      yield line
    }
  }
  const iterator = protectedLines(input())
  return line => {
    // A transport can wrap after an auth scheme or a continuation slash.
    // Present these as a pending field to the shared detector. Keep the
    // spelling of unaffected lines (including paths ending in a backslash).
    const plain = stripVTControlCharacters(line).replace(/[\u200b-\u200f\ufeff]/g, '')
    const normalized = plain.replace(/([=：:][ \t]*)\\[ \t]*$/, '$1')
      .replace(/([=：:][ \t]*(?:Bearer|Basic|Token)|^\s*Bearer)$/i, '$1 ')
    current = normalized === plain ? line : normalized
    const item = iterator.next()
    if (item.done || current !== undefined || typeof item.value !== 'string') throw new Error('line filter')
    return normalized !== plain && item.value === normalized ? plain : item.value
  }
}

// Scan only up to the last requested line. Never expose additional data from
// this pass. Use DSH's own local file service, without any write / observed
// event. DSH counts LF and CRLF. Unknown encodings, unavailable versions and
// mismatched fragments get a placeholder rather than unverified text.
async function verified(ctx, exec, path, rows, budget, observed) {
  const { signal } = exec
  if (exec.host !== undefined || exec.environment !== undefined ||
      exec.parent?.host !== undefined || exec.parent?.environment !== undefined ||
      --budget.files < 0 || budget.bytes <= 0) return
  const cwd = await ctx.workingDirectory.ensure(exec.agent, signal)
  const target = observed?.target ?? await ctx.fs.resolve(path, { cwd, signal })
  const info = await ctx.fs.stat(target, signal)
  if (info?.type !== 'file' || info.version == null) return
  if (observed) {
    if (ctx.fs.processPath(target) !== path || !isDeepStrictEqual(observed.version, info.version)) return
  } else {
    const root = await ctx.fs.resolve(cwd, { cwd, signal })
    if (!ctx.fs.contains(root, target)) return
  }

  const filter = lineFilter()
  const safe = []
  let number = 0, rest = ''
  function consume(line) {
    if (line.length > 1024 * 1024 || /[\0\r]/.test(line)) throw new Error('unsupported line')
    const text = filter(line)
    const row = rows[safe.length]
    if (++number !== row.number) return
    // A shortened raw prefix might end inside a URL or a quoted field.
    // Never replace it with a longer line obtained from the second pass.
    if (row.truncated) {
      if (!line.startsWith(row.text.replace(cut, ''))) throw new Error('changed prefix')
      safe.push(hidden + row.text.match(cut)[0])
    } else {
      if (row.text !== line) throw new Error('changed line')
      safe.push(text)
    }
  }
  for await (const chunk of await ctx.fs.streamText(target, signal)) {
    signal?.throwIfAborted()
    budget.bytes -= Buffer.byteLength(chunk)
    if (budget.bytes < 0) return
    const data = rest + chunk
    let start = 0, end
    while ((end = data.indexOf('\n', start)) >= 0) {
      consume(data.slice(start, end).replace(/\r$/, ''))
      if (safe.length === rows.length) break
      start = end + 1
    }
    if (safe.length === rows.length) break
    rest = data.slice(start)
    if (rest.length > 1024 * 1024) return
  }
  if (safe.length < rows.length && rest) consume(rest.replace(/\r$/, ''))
  if (safe.length !== rows.length) return
  const after = await ctx.fs.stat(target, signal)
  if (isDeepStrictEqual(info.version, after?.version)) return safe
}

async function protect(ctx, exec, path, rows, budget, observation) {
  try {
    if (exec.name === 'read') {
      if (rows.every((row, i) => row.number === i + 1 && !row.truncated && !/[\0\r]/.test(row.text))) {
        const filter = lineFilter()
        return rows.map(row => filter(row.text))
      }
      if (!observation) return
    }
    return await verified(ctx, exec, path, rows, budget, observation)
  } catch {
    // A failed secondary check must never disclose a raw fragment or a path.
    exec.signal?.throwIfAborted()
  }
}

async function maskedValue(ctx, exec, value, observation) {
  const budget = { files: 64, bytes: 32 * 1024 * 1024 }
  if (exec.name === 'read') {
    if (!isLog(value.path) && !isLog(exec.arguments?.file_path)) return value
    const rows = value.lines.map(({ number, text }) => ({ number, text, truncated: cut.test(text) }))
    const safe = await protect(ctx, exec, value.path, rows, budget, observation)
    return { ...value, lines: value.lines.map((row, i) => ({ ...row, text: safe?.[i] ?? hidden })) }
  }

  // grep returns complete matches here. Its own preview, spill file and UI
  // are produced later, so none of them needs to reconstruct a clipped field.
  const byFile = new Map()
  for (const [i, match] of value.matches.entries()) {
    if (!isLog(match.path)) continue
    if (!byFile.has(match.path)) byFile.set(match.path, [])
    byFile.get(match.path).push({ i, number: match.lineNumber, text: match.line })
  }
  if (!byFile.size) return value
  const matches = value.matches.slice()
  for (const [path, rows] of byFile) {
    const safe = await protect(ctx, exec, path, rows, budget)
    rows.forEach(({ i }, j) => { matches[i] = { ...matches[i], line: safe?.[j] ?? hidden } })
  }
  return { ...value, matches, ...(value.incomplete !== undefined && { incomplete: '' }) }
}

export function apply(ctx) {
  const observed = new WeakMap()
  ctx.on('fs/observed', (target, observation, exec) => {
    if (exec?.name === 'read' && observation.kind === 'present') {
      observed.set(exec, { target, version: observation.version })
    }
  })
  ctx.on('tools/execute', async (exec, next) => {
    if (!['read', 'grep'].includes(exec.name) || !exec.agent?.ctx) return next()
    let preset
    try { preset = ctx.agentPresets.composedPreset(exec.agent.ctx) } catch { return next() }
    if (preset !== 'hybrid') return next()
    const result = await next()
    const observation = observed.get(exec)
    observed.delete(exec)
    if (result.isError || exec.signal?.aborted) return result
    const value = await maskedValue(ctx, exec, result.value, observation)
    // A new value makes DSH re-validate and re-render the content and metadata.
    return value === result.value ? result : { ...result, value }
  })
}
