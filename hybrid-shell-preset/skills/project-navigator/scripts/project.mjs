import { parseArgs } from 'node:util'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { lstatSync, readFileSync } from 'node:fs'
import { catalog, checked, declarationCandidates, kind, overview } from './catalog.mjs'
import { contextView, digest, history, sessionID, repeatNotice } from './privacy.mjs'
import { fingerprint, focusedRead, readFile, readModule, searchFile, searchLimit, trace } from './source.mjs'

const help = [
  'node project.mjs map [--in 目录]',
  'node project.mjs trace 入口文件 [函数名] [--depth 深度] [--limit 每组数量]',
  'node project.mjs files 路径片段 [--in 目录] [--limit 数量]',
  'node project.mjs find 关键词 [--in 目录或文件 | --file 文件名] [--limit 数量] [--context 邻近行数]',
  'node project.mjs read 文件 [行号 [结束行 | --column 列号] | --find 关键词]（也支持 文件:行号 或 文件:行号:列号）',
  '列号从 1 开始，按脱敏后的 UTF-16 计数。提纲或截短预览不更新读取记录。',
  'node project.mjs check 文件 [文件…]',
  '在 DSH 修改已知文件，直接使用内置 read 和 edit。本脚本的 check 只核对导航记录。',
  '受限会话用内置 glob 和 grep 跨文件定位。已知路径可用 find 词 --in 文件。',
  '同一会话中重复结果会缩短。加 --refresh 可重新显示。无会话标识时可指定 --session 任务编号。',
  '输出上限可用 --budget 指定（800 至 24000 个字符）。',
].join('\n')

function number(value, min, max) {
  const n = Number(value)
  if (!/^(?:0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error('数字超出范围，应为 ' + min + ' 到 ' + max + ' 之间的整数。')
  }
  return n
}

const weight = { '源码': 25, '测试': 12, '配置': 8, '其他': 3, '文档': 0 }
function pathScore(name, needle) {
  const label = basename(name).toLowerCase()
  const exact = label === needle || label.replace(/\.[^.]+$/, '') === needle
  return weight[kind(name)] + (exact ? 45 : label.includes(needle) ? 25 : 0) +
    (/(^|\/)(?:src|lib|app)\//i.test(name) ? 8 : 0) - Math.min(8, name.split('/').length)
}

function compare(a, b) {
  return b.score - a.score || a.name.localeCompare(b.name)
}

function paths(files, needle, limit) {
  const matches = files.filter(f => f.toLowerCase().includes(needle))
    .map(name => ({ name, score: pathScore(name, needle) })).sort(compare)
  if (matches.length === 1) return [matches[0].name]
  return ['匹配路径 ' + matches.length + ' 个，列出前 ' + Math.min(matches.length, limit) + ' 个。',
    ...matches.slice(0, limit).map(({ name }) => name)]
}

function literal(text) {
  return !!text?.trim() && text.length <= 200 && !/[\x00-\x1f\x7f]/.test(text)
}

// Paths are never broadened on a miss. An unqualified basename, by
// contrast, must be unique in the eligible project inventory.
function byFilename(name, limit) {
  if (!literal(name) || name === '.' || name === '..') throw new Error(help)
  if (/[\\/]/.test(name) || isAbsolute(name)) {
    const single = checked(name)
    return { single, files: [single.name] }
  }
  const { files, partial } = catalog('.')
  const matches = files.filter(p => basename(p).toLowerCase() === name.toLowerCase()).sort()
  if (partial || matches.length !== 1) {
    const reason = partial ? '目录扫描不完整' : matches.length ? '存在同名文件' : '未找到该文件'
    const more = matches.length > limit ? ['另有 ' + (matches.length - limit) + ' 个候选。'] : []
    return { choices: [reason + '，未读取内容。请核对路径后用 --in 指定文件。', ...matches.slice(0, limit), ...more] }
  }
  const single = checked(matches[0])
  return { single, files: [single.name] }
}

function unambiguous(item) {
  return item.count === 1 && !item.repeated &&
    item.best[0].rows.every(row => !row.hit || !row.text.includes('【已隐藏】'))
}

// Explicit read only. These are the actual, contiguous masked source lines
// and the whole-file fingerprint computed from the same open descriptor.
function readMatch(file, term, radius, options) {
  const hit = searchFile(file, term.toLowerCase(), radius, options.budget)
  if (!hit.count) throw new Error('未命中，未更新编辑依据。请核对关键词。')
  const { at, column, rows } = hit.best[0]
  const ambiguous = hit.count > 1 || hit.repeated
  if (ambiguous || rows.some(row => row.hit && row.text.includes('【已隐藏】'))) {
    const reason = ambiguous ? '有多处命中' : '命中行含脱敏值'
    const places = hit.best.flatMap(m => [m.column, ...m.extra].map(c => m.at + ':' + c)).slice(0, 3).join('、')
    throw new Error(reason + '，未更新编辑依据。候选行:列 ' + places + '，请按位置 read 核对。')
  }
  return { body: focusedRead(file, rows, at, column, options), version: hit.version }
}

function evidence(item, radius) {
  const rows = new Map()
  for (const match of item.best) {
    for (const row of match.rows) if (Math.abs(row.number - match.at) <= radius) rows.set(row.number, row)
  }
  const { at, role, column } = item.best[0]
  const location = item.name + ':' + at + (rows.get(at).clipped ? ':' + column : '')
  const output = ['', item.type + ' · ' + role + '  ' + location + '  （命中 ' + item.count + ' 行）']
  let last
  for (const [n, row] of [...rows].sort(([a], [b]) => a - b)) {
    if (last && n > last + 1) output.push('  …')
    const col = row.hit && row.clipped ? ':' + row.column : ''
    const more = row.clipped && row.extra?.length ? '  另见本行第 ' + row.extra.join('、') + ' 列。' : ''
    output.push((row.hit ? '> ' : '  ') + n + col + ': ' + row.text + more)
    last = n
  }
  if (item.copies.length) output.push('  内容相同  ' + item.copies.slice(0, 2).join('，') +
    (item.copies.length > 2 ? ' 等 ' + item.copies.length + ' 份' : ''))
  return output
}

function find({ files, folder, single, partial }, needle, limit, radius, budget, versions, blocks) {
  const queue = files.map(name => ({ name, type: kind(name), score: pathScore(name, needle) })).sort(compare)
  const byteLimit = 24 * 1024 * 1024
  let estimated = 0
  // A declaration pre-scan helps only if we cannot examine every candidate.
  if (queue.length > 128 || (queue.length > 12 && queue.some(item => {
    try {
      item.file = checked(item.name)
      estimated += item.file.stat.size
    } catch { return true }
    return estimated > byteLimit
  }))) {
    const declarations = declarationCandidates(folder, needle)
    queue.sort((a, b) => Number(declarations.has(b.name)) - Number(declarations.has(a.name)))
  }
  // Keep some places for test evidence even when an identifier is very common.
  const firstTest = queue.findIndex(x => x.type === '测试')
  if (firstTest > 4) queue.splice(4, 0, ...queue.splice(firstTest, 1))
  let bytes = 0, scanned = 0, hits = 0
  const distinct = new Map()
  for (const candidate of queue.slice(0, 128)) {
    try {
      const file = single ?? candidate.file ?? checked(candidate.name)
      if (!single && (file.stat.size > searchLimit || bytes + file.stat.size > byteLimit)) continue
      bytes += file.stat.size
      const { count, best, digest, repeated } = searchFile(file, needle, radius)
      versions.push([candidate.name, digest])
      scanned++
      if (!count) continue
      hits++
      const previous = distinct.get(digest)
      if (previous) previous.copies.push(candidate.name)
      else distinct.set(digest, { ...candidate, score: candidate.score + best[0].rank * 2, count, best, repeated, copies: [] })
    } catch (e) {
      if (single || !(e instanceof Error) || (!e.code && e.name !== 'Error')) throw e
    }
  }
  const ranked = [...distinct.values()].sort(compare)
  const selected = ranked.slice(0, limit)
  const test = ranked.find(x => x.type === '测试')
  if (limit >= 3 && test && !selected.includes(test)) selected[selected.length - 1] = test

  const output = ['复核 ' + scanned + ' 个文件，脱敏后命中 ' + hits + ' 个文件。> 为匹配行，按内容去重。']
  const omitted = queue.length - scanned
  const longHint = '长行截短，可用 read 文件:行:列 补读。列号按脱敏后 UTF-16 从 1 计。'
  if (!partial && !omitted && hits === 1 && unambiguous(selected[0])) {
    const item = selected[0]
    const { at, column, role, rows } = item.best[0]
    const clipped = rows.some(r => r.clipped)
    const title = item.type + ' · ' + role + '  ' + item.name + ':' + at +
      (rows.some(r => r.hit && r.clipped) ? ':' + column : '')
    const lines = rows.map(r => (r.hit ? '> ' : '  ') + r.number + ': ' + r.text)
    const block = [title, ...lines, ...(clipped ? [longHint] : [])]
    if (block.join('\n').length + 1 <= budget) {
      blocks.push({ name: item.name, start: 0, block, clipped })
      return block
    }
  }
  if (omitted) output.push('另有 ' + omitted + ' 个候选未能检查或超出扫描上限，可用 --in 缩小范围。')
  if (!selected.length && !single) output.push('可用 files 查文件名。超过 2 MiB 的文件请用 --in 指定文件路径。')
  const clipped = selected.some(item => item.best.some(hit => hit.rows.some(row => row.clipped)))
  if (clipped) output.push(longHint)
  const allowance = Math.floor((budget - 180) / Math.max(selected.length, 1))
  for (const item of selected) {
    let block = evidence(item, radius)
    for (let r = radius - 1; r >= 0 && block.join('\n').length > allowance; r--) {
      block = evidence(item, r)
    }
    if (block.join('\n').length > allowance) block = evidence({ ...item, best: item.best.slice(0, 1) }, 0)
    blocks.push({ name: item.name, hash: item.digest, start: output.length, block, clipped })
    output.push(...block)
  }
  return output
}

// Record only complete aligned groups. A shifted/expanded read can only omit
// lines whose file version AND displayed (redacted) text have been verified.
function overlapping(body, first, last, focus, version, known) {
  const count = last - first + 1
  if (count < 8 || body.length !== count + 1) return
  const width = count <= 256 ? 8 : count <= 1024 ? 32 : 128
  const hidden = new Set()
  let blocks = 0, unseen = false
  for (let n = first + (width - (first - 1) % width) % width; n + width - 1 <= last; n += width) {
    if (++blocks > 32) break
    const begin = n - first + 1
    const rows = body.slice(begin, begin + width)
    if (!known(['lines', body[0], n, width], [version, rows])) {
      unseen = true
      continue
    }
    for (let i = n; i < n + width; i++) {
      if (i < first + 2 || i > last - 2 || (focus && Math.abs(i - focus) <= 1)) continue
      hidden.add(i)
    }
  }
  // Narrowing in on a previously shown function signals a need for detail.
  if (!unseen || !hidden.size) return
  const lines = [body[0]]
  for (let n = first; n <= last; n++) {
    if (!hidden.has(n)) {
      lines.push(body[n - first + 1])
      continue
    }
    const begin = n
    while (hidden.has(n + 1)) n++
    lines.push('… ' + begin + '–' + n + ' 行已显示，版本未变。')
  }
  lines.push('加 --refresh 可查看完整范围。')
  return lines.join('\n')
}

function searchChanges(body, blocks, request, known) {
  if (blocks.length < 2) return
  const result = body.slice(0, blocks[0].start)
  let reduced = 0
  for (const { name, hash, block } of blocks) {
    // Preserve all actual match lines, locations and identical-file aliases.
    const short = block.filter((line, i) => i < 2 || line.startsWith('> ') || line.startsWith('  内容相同'))
    if (short.length < block.length && known(['hit', request, name], [hash, block])) {
      reduced++
      result.push(...short)
    } else result.push(...block)
  }
  if (!reduced) return
  result.splice(1, 0, reduced + ' 份内容未变，只列定位和命中行。加 --refresh 恢复上下文。')
  return result.join('\n')
}

function conflict(store, path, required) {
  try {
    const observed = store.observed(path)
    if (!observed) return required ? '本会话还没有读取这个文件的完整片段。预览不建立记录。' : ''
    const age = Date.now() - observed.time
    if (age < 0 || age >= 86400000) return '读取记录已过期。'
    if (fingerprint(checked(path)) !== observed.hash) return '文件已被修改或替换，或读取记录来自旧版。'
    return ''
  } catch {
    return '文件已消失、路径改变或无法安全核对。'
  }
}

// Optional native PreToolUse path. A clean check returns no decision so the
// host still applies all of its own permissions and approval rules.
function beforePatch() {
  const deny = reason => JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: reason + ' 未执行补丁。请核对目标，使用 project-navigator 的 read 文件 --refresh 重新读取并保留已有改动。',
  } })
  let data
  try {
    data = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''))
  } catch { return deny('检查输入无法解析。') }
  if (data?.hook_event_name !== 'PreToolUse' || data.tool_name !== 'apply_patch') return ''
  const patch = data.tool_input?.command
  if (typeof patch !== 'string' || !data.session_id) return deny('缺少补丁内容或会话标识。')
  const cwd = process.cwd()
  let store
  try { store = history(data.session_id) } catch { /* creation checks remain independent */ }
  const destinations = new Set()
  let index = 0
  for (const line of patch.split(/\r?\n/)) {
    const m = line.match(/^\*\*\* (Update File|Delete File|Add File|Move to): (.+)$/)
    if (!m) continue
    const label = '第 ' + (++index) + ' 个目标'
    const target = resolve(cwd, m[2].trim())
    const rel = relative(cwd, target)
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue
    if (m[1] === 'Add File' || m[1] === 'Move to') {
      const key = process.platform === 'win32' ? target.toLowerCase() : target
      if (destinations.has(key)) return deny(label + '与补丁中的另一个写入目标重复。')
      destinations.add(key)
      try {
        if (lstatSync(target, { throwIfNoEntry: false })) return deny(label + '已存在，不能直接新建或移入。')
      } catch { return deny(label + '无法检查。') }
    } else if (store) {
      const reason = conflict(store, target, false)
      if (reason) return deny(label + '需要重查。' + reason)
    }
  }
  if (!store) return JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', additionalContext: '临时记录不可用，本次只检查新建及移动目标。请核对文件最新内容。',
  } })
  return ''
}

function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      in: { type: 'string' }, file: { type: 'string' }, find: { type: 'string' },
      limit: { type: 'string' }, context: { type: 'string' }, column: { type: 'string' },
      budget: { type: 'string' }, help: { type: 'boolean' },
      session: { type: 'string' }, refresh: { type: 'boolean' }, depth: { type: 'string' },
    },
  })
  if (values.help) return help
  const [action] = positionals
  // Accept copied diagnostic locations. Only split a numeric suffix on read,
  // never in a query, and let checked() enforce the original path policy.
  if (action === 'read' && positionals.length === 2 && values.find === undefined) {
    const ref = positionals[1].match(/^(.+?)(?::([1-9]\d*)(?::([1-9]\d*))?|#L([1-9]\d*)(?:-L([1-9]\d*))?)$/)
    let literalName = false
    if (ref?.[4]) {
      try { checked(positionals[1]); literalName = true }
      catch (e) { if (e.code !== 'ENOENT') throw e }
    }
    if (ref && !literalName) {
      if (ref[3]) {
        if (values.column !== undefined) throw new Error('请只指定一次列号。')
        values.column = ref[3]
      }
      positionals.splice(1, 1, ref[1], ref[2] ?? ref[4], ...(ref[5] ? [ref[5]] : []))
    }
  }
  const [, arg, from, to] = positionals
  if (action === 'hook' && positionals.length === 1) return beforePatch()
  const session = values.session ?? sessionID()
  if (values.session !== undefined && !/^[a-zA-Z0-9_.-]{1,120}$/.test(session)) throw new Error(help)
  let store
  try { store = history(session) } catch { /* an unavailable temp directory must not prevent reads */ }
  if (action === 'check') {
    if (!arg || Object.keys(values).some(key => key !== 'session')) throw new Error(help)
    if (!store) throw new Error('无法核对，缺少会话标识或临时目录。先用同一 --session 读取。')
    for (const [i, path] of positionals.slice(1).entries()) {
      const reason = conflict(store, path, true)
      if (reason) throw new Error('第 ' + (i + 1) + ' 个目标未通过核对。' + reason + ' 请重新读取并核对要保留的改动。')
    }
    const result = '核对通过，' + (positionals.length - 1) + ' 个文件仍与本会话读取的版本相同。'
    return process.env.DSH_SHELL === '1' ? result + '仅核对导航记录，编辑须有 DSH 内置 read 记录。' : result
  }
  const budget = number(values.budget ?? '6000', 800, 24000)
  const scope = values.in ?? '.'
  const locating = values.find !== undefined
  const width = number(values.context ?? (action === 'read' && !locating ? '5' : '2'), 0, 12)
  const limit = number(values.limit ?? (action === 'files' ? '15' : '6'), 1, 30)
  const versions = []
  const request = [action, ...positionals.slice(1), scope, width, limit, budget]
  if (action === 'read' && values.budget !== undefined) request.push('explicit-budget')
  if (locating) request.push('find', values.find)
  if (values.column !== undefined) request.push('column', values.column)
  if (values.file !== undefined) request.push('file', values.file)
  let body, shorten, changed = false, message = '', complete = true
  if ((locating && (action !== 'read' || positionals.length !== 2 || !literal(values.find))) ||
      (values.column !== undefined && (action !== 'read' || from === undefined || to !== undefined)) ||
      (values.file !== undefined && (action !== 'find' || values.in !== undefined)) ||
      (values.context !== undefined && action !== 'find' &&
      !(action === 'read' && (locating || from !== undefined) && to === undefined)) ||
      (values.limit !== undefined && !['find', 'files', 'trace'].includes(action)) ||
      (values.in !== undefined && ['read', 'trace'].includes(action)) ||
      (values.depth !== undefined && action !== 'trace')) throw new Error(help)
  if (action === 'trace' && arg && positionals.length <= 3) {
    const depth = number(values.depth ?? '5', 1, 12)
    request.push(depth)
    const result = trace(arg, from, { depth, limit, versions, read: readModule, budget })
    body = result.rows
    complete = result.complete
  } else if (action === 'read' && arg && positionals.length <= 4) {
    const at = from === undefined ? undefined : number(from, 1, 100000000)
    const column = values.column === undefined ? undefined : number(values.column, 1, 100000000)
    const first = at && (to === undefined ? Math.max(1, at - width) : at)
    const last = at && (to === undefined ? at + width : number(to, at, 100000000))
    const file = checked(arg)
    const tracking = store && file.stat.size <= 32 * 1024 * 1024
    let version, old
    if (tracking) {
      request[1] = file.name
      try {
        old = store.observed(file.absolute)
        if (old && !values.refresh && store.seen(request, [old.hash]) &&
          fingerprint(file) === old.hash) return repeatNotice
      } catch { /* a missing or corrupt record is not evidence of a repeat */ }
    } else if (session) message = '本次无法记录完整文件版本。'
    const options = { first, last, focus: to === undefined || first === last ? at : undefined, column,
      budget, explicitBudget: values.budget !== undefined, clipped: () => { complete = false },
      observe: tracking ? hash => { version = hash } : undefined }
    if (locating) {
      const match = readMatch(file, values.find, width, options)
      body = match.body
      if (tracking) version = match.version
    } else {
      body = readFile(file, options)
    }
    changed = !!version && !!old && old.hash !== version
    // The descriptor fingerprint covers the whole file even for a preview.
    // Commit it only when the requested material fits in the final display.
    if (changed) body.unshift('文件或读取记录有变化，请保留其他改动。')
    if (!complete || body.join('\n').length + 1 > budget) {
      complete = false
      body.unshift('仅供预览，未更新读取记录。')
    } else if (version) {
      versions.push(version)
      if (first && !changed) shorten = known => overlapping(body, first, last, to ? null : at, version, known)
      try { store.observe(file.absolute, version) }
      catch { message = '无法记录版本，编辑前必须重新核对。' }
    }
  } else if (action === 'map' && positionals.length === 1 ||
    ['files', 'find'].includes(action) && positionals.length === 2 && literal(arg)) {
    const index = values.file !== undefined ? byFilename(values.file, limit)
      : catalog(scope, action === 'find' ? arg : undefined)
    if (index.choices) {
      const out = index.choices.join('\n')
      if (out.length + 1 <= budget) return out
      return out.slice(0, out.lastIndexOf('\n', budget - 40)) + '\n… 候选路径已截短。'
    }
    if (action === 'map') body = overview(index)
    if (action === 'files') body = paths(index.files, arg.replaceAll('\\', '/').toLowerCase(), limit)
    if (action === 'find') {
      const blocks = []
      body = find(index, arg.toLowerCase(), limit, width, budget, versions, blocks)
      complete = !blocks.some(block => block.clipped)
      shorten = known => searchChanges(body, blocks, request, known)
    } else versions.push(digest(index.files.sort()))
    complete = complete && !index.partial && (action !== 'find' || versions.length === index.files.length)
    if (index.partial) body.unshift('部分路径无法检索，以下为可读部分。')
  } else throw new Error(help)
  if (message) body.unshift(message)
  const text = body.join('\n')
  if (store && !message && complete && text.length + 1 <= budget) {
    if (action !== 'read') versions.push(digest(text))
    return contextView(store, request, versions, text, values.refresh || changed, shorten)
  }
  if (text.length + 1 <= budget) return text
  const prefix = text.slice(0, budget - 60)
  return prefix.slice(0, prefix.lastIndexOf('\n') > 0 ? prefix.lastIndexOf('\n') : prefix.length) +
    '\n… 已达输出上限，请缩小范围。'
}

try {
  const result = run()
  if (result) console.log(result)
} catch (e) {
  if (e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') console.error('仅支持 UTF-8 或带 BOM 的 UTF-16 文本。')
  else if (e.code?.startsWith('ERR_PARSE_ARGS')) console.error(help)
  else if (e.code) console.error('无法读取所选路径（' + e.code + '）。')
  else console.error(e.message)
  process.exitCode = 1
}
