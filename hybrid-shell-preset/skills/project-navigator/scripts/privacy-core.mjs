import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

// Both standalone skills share this implementation. A DSH shell can inherit
// the parent's Codex environment. Do not conflate those two sessions.
export function sessionID() {
  if (!process.env.DSH_HYBRID_BIN) return process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID
}

export const repeatNotice = '本会话 5 分钟内已有相同结果，已省略重复内容。需要再次查看请加 --refresh。'

const normalized = path => process.platform === 'win32' ? path.toLowerCase() : path
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const day = 24 * 60 * 60 * 1000

// Keep only keyed hashes and times. Independent atomic records avoid a
// shared read/modify/write race when two navigation commands run together.
export function history(session) {
  if (!session) return
  const root = realpathSync(process.cwd())
  const parent = realpathSync(tmpdir())
  const dir = join(parent, 'dsh-nav-4-' + digest(homedir()).slice(0, 16))
  const rel = relative(root, dir)
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    throw new Error('临时目录位于项目内，未保存记录。')
  }
  const validate = () => {
    const info = lstatSync(dir)
    if (!info.isDirectory() || realpathSync(dir) !== dir ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('记录目录不可用。')
    }
  }
  const key = (type, value) => join(dir, digest([session, type, value]) + '.stamp')
  const version = path => key('file', normalized(resolve(root, path)))
  const view = args => key('view', [normalized(root), args])
  function previous(path) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return
    validate()
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile() || stat.size > 120 || stat.nlink !== 1) throw new Error('无效的版本记录。')
    const value = readFileSync(path, 'utf8')
    if (!/^\d{13} [a-f0-9]{64}$/.test(value)) throw new Error('损坏的版本记录。')
    return { time: Number(value.slice(0, 13)), hash: value.slice(14) }
  }
  let ready = false
  function save(path, hash, time = Date.now()) {
    if (!ready) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      validate()
      // Collect stale stamps occasionally. Never traverse links or other directories.
      if (Math.random() < 0.03) {
        for (const name of readdirSync(dir)) {
          if (!/^[a-f0-9]{64}\.stamp$/.test(name)) continue
          const stale = join(dir, name)
          try {
            const item = lstatSync(stale)
            if (item.isFile() && item.size === 78 && item.nlink === 1 && Date.now() - item.mtimeMs > day) {
              const saved = previous(stale)
              if (saved && Date.now() - saved.time > day) unlinkSync(stale)
            }
          } catch { /* a second process may have removed it */ }
        }
      }
      ready = true
    }
    const temp = join(dir, randomUUID() + '.pending')
    writeFileSync(temp, time + ' ' + hash, { flag: 'wx', mode: 0o600 })
    try {
      renameSync(temp, path)
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
    }
  }
  function recent(args, result) {
    const prior = previous(view(args))
    const age = prior && Date.now() - prior.time
    if (prior?.hash === digest(result) && age >= 0 && age < 300000) return prior.time
  }
  return {
    observed: path => previous(version(path)),
    observe: (path, hash) => save(version(path), hash),
    seen: (args, result) => recent(args, result) !== undefined,
    recent,
    remember: (args, result, time) => save(view(args), digest(result), time),
  }
}

// Only call this on successful, complete, already masked results. Never cache
// text. Reusing a section must not renew the five-minute life of its evidence.
export function contextView(store, request, signature, full, refresh, shorten) {
  if (!store || full.length < 160) return full
  try {
    if (!refresh && store.seen(request, signature)) return repeatNotice
    const writes = []
    let oldest = Date.now()
    function known(id, evidence) {
      const key = ['part-v5', ...id]
      const when = !refresh && store.recent(key, evidence)
      if (when) {
        oldest = Math.min(oldest, when)
        return true
      }
      writes.push([key, evidence])
      return false
    }
    const brief = shorten?.(known)
    const useful = brief && brief.length + 80 < full.length
    for (const [key, evidence] of writes) store.remember(key, evidence)
    store.remember(request, signature, useful ? oldest : undefined)
    return useful ? brief : full
  } catch {
    // The temporary area is optional. Missing or unreadable evidence
    // always falls back to the original, privacy-filtered display.
    return full
  }
}

const mask = '【已隐藏】'
const beginKey = /-----BEGIN (?:[A-Z0-9-]{1,32} ){0,4}PRIVATE KEY-----/i
const endKey = /-----END (?:[A-Z0-9-]{1,32} ){0,4}PRIVATE KEY-----/i

// Only parse named fields and known credential formats. Do not suppress
// filenames, hashes or arbitrary long identifiers just because they are long.
const names = [
  /auth(?:orization)?|cookie|session(?:[_-]?id)?|signature|jwt/,
  /api[_-]?key|access[_-]?key(?:[_-]?id)?|secret[_-]?key|private[_-]?key/,
  /client[_-]?secret|secret|(?:access|refresh|auth|api|id|bearer)?[_-]?token/,
  /password|passwd|pwd/,
].map(pattern => pattern.source).join('|')
const key = '\\b(?:[a-z][\\w.-]{0,63}[._-])?(?:' + names + ')\\b'
// Each input is one physical line. Exported logs can also use non-breaking
// and full-width spaces around the field separator or authentication scheme.
const field = new RegExp([
  '(?:' + key + '|' + /密码|口令|密钥|令牌|[?&](?:key|sig)|\bkey(?=\s*=)/.source +
    ')' + /\\?["'\x60]?\s*[=:：]\s*/.source,
  /--(?:password|passwd|token|api-key|secret|client-secret)\s+/.source,
  /\bBearer\s+|^\s*Bearer(?=\\\s*$|$)/.source,
].join('|'), 'gi')
const credentials = /\b([a-z][a-z0-9+.-]{0,32}:\/\/)[^\s/?#]+@/gi
const standalone = /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{12,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/gi
const scheme = /(?:Bearer|Basic|Token)(?:\s+|(?=\\\s*$|$))/iy
const continuation = /\\\s*$/y
const wordEnd = /[\s,;&"'}\]\x60]/g
// Passwords can contain spaces. Stop only at a separator or the next label.
const passwordEnd = /[;；]|[,&， \t](?=[\w.-]{1,64}[:=]|--[a-z])/gi

function quoteEnd(line, start, quote) {
  for (let i = start; i < line.length; i++) {
    if (line[i] === '\\') i++
    else if (line[i] === quote) return i
  }
  return -1
}

// A header, its optional scheme and its value may occupy separate rows.
// Keep only the next expected part, never the previous row's contents.
function payload(line, offset, allowScheme) {
  scheme.lastIndex = offset
  const start = allowScheme && scheme.test(line) ? scheme.lastIndex : offset
  continuation.lastIndex = start
  const more = start === line.length || continuation.test(line)
  return { start, pending: more && (allowScheme && start === offset ? 'scheme' : 'value') }
}

// A single state machine is used from the beginning of the file, even when
// the requested range begins inside a private key or a wrapped field.
export function* protectedLines(source) {
  let inKey = false
  let openQuote = ''
  let pending = false

  for (const original of source) {
    const line = stripVTControlCharacters(original).replace(/[\u200b-\u200f\ufeff]/g, '')
    if (inKey || beginKey.test(line)) {
      inKey = !endKey.test(line)
      pending = false
      yield mask
      continue
    }

    let out = '', cursor = 0
    if (openQuote) {
      const at = quoteEnd(line, 0, openQuote)
      if (at < 0) {
        yield mask
        continue
      }
      out = mask + openQuote
      cursor = at + 1
      openQuote = ''
    }
    if (pending) {
      if (!line.trim()) {
        yield ''
        continue
      }
      const value = line.trimStart()
      const next = payload(value, 0, pending === 'scheme')
      pending = next.pending
      const quote = value[next.start]
      if (quote && /["'\x60]/.test(quote) && quoteEnd(value, next.start + 1, quote) < 0) openQuote = quote
      yield mask
      continue
    }

    field.lastIndex = cursor
    for (let match; (match = field.exec(line)); ) {
      // Preserve support for schemes following any recognised field.
      // A standalone scheme marker has already consumed the scheme.
      const next = payload(line, field.lastIndex, !/^\s*Bearer\s*$/i.test(match[0]))
      const { start } = next
      if (next.pending) {
        pending = next.pending
        out += line.slice(cursor, field.lastIndex)
        if (start > field.lastIndex) out += mask
        cursor = start
        break
      }
      const quote = line[start]
      out += line.slice(cursor, start)
      if (quote === '\\' && /["']/.test(line[start + 1])) {
        // Nested JSON can contain several levels of quote escapes. Avoid
        // guessing a closing delimiter and exposing part of a value.
        out += mask
        cursor = line.length
        break
      } else if (quote === '"' || quote === "'" || quote === '\x60') {
        const at = quoteEnd(line, start + 1, quote)
        out += quote + mask
        if (at < 0) {
          openQuote = quote
          cursor = line.length
          break
        }
        out += quote
        cursor = at + 1
      } else if (/cookie/i.test(match[0]) || (start === field.lastIndex && /authorization/i.test(match[0]))) {
        // Cookie lists and composite auth headers can contain spaces and commas.
        out += mask
        cursor = line.length
        break
      } else {
        const end = /password|passwd|pwd|密码|口令/i.test(match[0]) ? passwordEnd : wordEnd
        end.lastIndex = start
        cursor = end.exec(line)?.index ?? line.length
        out += mask
      }
      field.lastIndex = cursor
    }
    const safe = (out + line.slice(cursor)).replace(credentials, '$1' + mask + '@').replace(standalone, mask)
    // Preserve formatting on unaffected range reads. Never reinsert control
    // sequences into a line that had to be masked.
    yield safe === line && original.replace(/\x1b\[[0-9;:]*m/g, '') === line ? original : safe
  }
}
